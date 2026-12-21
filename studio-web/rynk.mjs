// RMK keyboards speak Rynk instead of ZMK Studio. Madula RMK adds two
// commands outside the upstream Rynk table (rmk-keyboard-madula,
// vendor/rmk/src/madula_module.rs): read the saved and running input module,
// and save one. Saving resets the keyboard, so no reply follows on success.
// On the right-central build the module sits on the Madula peripheral: the
// right half relays the save, answers RELAYED and stays connected while the
// peripheral resets.

export const CMD_GET = 0x7D01;
export const CMD_SET = 0x7D02;
export const RELAYED = 1;
// Rynk transports (rmk-types protocol/rynk/mod.rs).
export const USB_CLASS = {classCode: 0xFF, subclassCode: 0x52, protocolCode: 0x52};
export const SERVICE = "10900067-537f-4f0a-9b55-929e271f61ab";
export const INPUT_CHAR = "80f9319b-0c74-43a5-9738-c59d6dda3db9";
export const OUTPUT_CHAR = "19802524-6f90-4346-93c2-63dbc509ab55";
const CHUNK = 244;
// RynkError variants in declaration order.
const ERRORS = ["要求の形式が不正です", "Madula とつながっていません。Madula の電源を入れ、左右がつながってから再読込してください", "保存に失敗しました", "本体の内部エラーです",
  "未対応の操作です", "値が不正です", "モジュール設定に対応したファームウェアではありません", "本体がロックされています", "本体が混み合っています"];
const MODULES = [[0, "オフ"], [1, "トラックボール（PMW3610）"], [2, "LPPS（ADS1220）"], [3, "トラックパッド（IQS9151）"]];

export function cobsEncode(data) {
  const out = [0];
  let code = 1, at = 0;
  for (const byte of data) {
    if (byte === 0) { out[at] = code; at = out.length; out.push(0); code = 1; continue; }
    out.push(byte);
    if (++code === 0xFF) { out[at] = code; at = out.length; out.push(0); code = 1; }
  }
  out[at] = code;
  out.push(0);
  return Uint8Array.from(out);
}

// `frame` is one COBS block sequence without its 0x00 delimiter.
export function cobsDecode(frame) {
  const out = [];
  for (let i = 0; i < frame.length;) {
    const code = frame[i++];
    if (!code || i + code - 1 > frame.length) throw new Error("本体からの応答を読み取れませんでした。");
    for (let k = 1; k < code; k++) out.push(frame[i++]);
    if (code !== 0xFF && i < frame.length) out.push(0);
  }
  return Uint8Array.from(out);
}

// Find the Rynk vendor interface and expose it as byte streams.
export async function openRynkUsb(usbApi) {
  const device = await usbApi.requestDevice({filters: [USB_CLASS]});
  await device.open();
  if (!device.configuration) await device.selectConfiguration(1);
  const matches = alt => alt.interfaceClass === USB_CLASS.classCode &&
    alt.interfaceSubclass === USB_CLASS.subclassCode && alt.interfaceProtocol === USB_CLASS.protocolCode;
  const iface = device.configuration.interfaces.find(i => i.alternates.some(matches));
  if (!iface) {
    await device.close();
    throw new Error("Rynk の USB 接続口が見つかりません。Rynk 版のファームウェアを書き込んでください。");
  }
  await device.claimInterface(iface.interfaceNumber);
  const alt = iface.alternates.find(matches);
  const input = alt.endpoints.find(e => e.direction === "in");
  const output = alt.endpoints.find(e => e.direction === "out");
  const abortController = new AbortController();
  const readable = new ReadableStream({
    async pull(controller) {
      for (;;) {
        const {status, data} = await device.transferIn(input.endpointNumber, input.packetSize ?? 64);
        if (status !== "ok") throw new Error(`USB read failed (${status})`);
        if (!data?.byteLength) continue;
        controller.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
        return;
      }
    },
  }, {highWaterMark: 0});
  const writable = new WritableStream({
    async write(bytes) {
      const {status} = await device.transferOut(output.endpointNumber, bytes);
      if (status !== "ok") throw new Error(`USB write failed (${status})`);
    },
  });
  abortController.signal.addEventListener("abort", () => { if (device.opened) void device.close().catch(() => {}); }, {once: true});
  return {readable, writable, abortController, device};
}

// GATT transport for a connected server that exposes the Rynk service.
export async function rynkGatt(server, abortController) {
  const service = await server.getPrimaryService(SERVICE);
  const input = await service.getCharacteristic(INPUT_CHAR);
  const output = await service.getCharacteristic(OUTPUT_CHAR);
  let stream;
  const receive = event => {
    const data = event.target.value;
    stream.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
  };
  const readable = new ReadableStream({start(controller) { stream = controller; }});
  input.addEventListener("characteristicvaluechanged", receive);
  abortController.signal.addEventListener("abort", () => input.removeEventListener("characteristicvaluechanged", receive), {once: true});
  await input.startNotifications();
  const writable = new WritableStream({
    async write(bytes) {
      for (let i = 0; i < bytes.length; i += CHUNK) await output.writeValueWithResponse(bytes.subarray(i, i + CHUNK));
    },
  });
  return {readable, writable, abortController, protocol: "rynk"};
}

export function rynkSession(transport) {
  const signal = transport.abortController.signal;
  const output = transport.writable.getWriter();
  const reader = transport.readable.getReader();
  const frames = [];
  const waiters = [];
  let pending = [];
  let ended;
  function finish(error) {
    ended ??= error ?? new Error("接続が切れました。");
    if (!signal.aborted) transport.abortController.abort(new Error("接続が切れました。本体に再接続してください。", {cause: error}));
    for (const waiter of waiters.splice(0)) waiter.reject(ended);
  }
  (async () => {
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        for (const byte of value) {
          if (byte) { pending.push(byte); continue; }
          if (pending.length) frames.push(cobsDecode(pending));
          pending = [];
        }
        while (frames.length && waiters.length) waiters.shift().resolve(frames.shift());
      }
    } catch (error) {
      return finish(error);
    }
    finish();
  })();
  signal.addEventListener("abort", () => finish(signal.reason), {once: true});

  function nextFrame(ms) {
    if (frames.length) return Promise.resolve(frames.shift());
    if (ended) return Promise.reject(ended);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: frame => { clearTimeout(timer); resolve(frame); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(Object.assign(new Error("通信がタイムアウトしました。本体に再接続してください。"), {timeout: true}));
      }, ms);
      waiters.push(waiter);
    });
  }

  let sequence = 0;
  async function send(cmd, payload = []) {
    sequence = (sequence + 1) & 0xFF;
    await output.write(cobsEncode([cmd & 0xFF, cmd >> 8, sequence, ...payload]));
    return sequence;
  }
  // Reply payload after the Ok tag; topics and stale replies are skipped.
  async function reply(cmd, seq, ms) {
    for (;;) {
      const frame = await nextFrame(ms);
      if (frame.length < 4 || (frame[1] & 0x80) || (frame[0] | frame[1] << 8) !== cmd || frame[2] !== seq) continue;
      if (frame[3] === 0) return frame.subarray(4);
      throw new Error(ERRORS[frame[4]] ?? "本体がエラーを返しました（" + frame[4] + "）。");
    }
  }

  let last;
  const session = {
    // One socket: the target bar and side wording do not apply.
    single: true,
    resetting: false,
    async profile(side, modes) {
      if (modes) {
        const [mode] = modes;
        if (modes.length !== 1 || !last?.slots[0].modes.some(([id]) => id === mode)) throw new Error("未対応のモジュールです。");
        session.resetting = true;
        try {
          const seq = await send(CMD_SET, [mode]);
          // Success resets the keyboard: the link drops or simply goes quiet.
          const answer = await reply(CMD_SET, seq, 1500);
          if (answer[0] === RELAYED) {
            session.resetting = false;
            last = {...last, relayed: true, slots: [{...last.slots[0], saved: mode}]};
            return last;
          }
        } catch (error) {
          if (!error.timeout && !signal.aborted) {
            session.resetting = false;
            throw error;
          }
        }
        last = {...last, resetting: true, slots: [{...last.slots[0], saved: mode}]};
        return last;
      }
      const data = await reply(CMD_GET, await send(CMD_GET), 3000);
      if (data.length < 3) throw new Error("本体からの応答を読み取れませんでした。");
      const [saved, active, supported] = data;
      const modesList = MODULES.filter(([id]) => supported & (1 << id) || id === saved || id === active);
      last = {model: "Madula RMK", side: "left", central: "left", single: true, relayed: false,
        slots: [{label: "入力モジュール", modes: modesList, saved, active}]};
      return last;
    },
    async close() {
      transport.abortController.abort();
      output.releaseLock();
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    },
  };
  return session;
}
