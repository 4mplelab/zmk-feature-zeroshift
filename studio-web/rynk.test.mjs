import assert from "node:assert/strict";
import test from "node:test";
import {CMD_GET, CMD_SET, cobsDecode, cobsEncode, openRynkUsb, rynkSession} from "./rynk.mjs";

test("COBS framing round-trips and matches the firmware's GetMadulaModule frame", () => {
  // Same bytes the firmware compat test decodes (rmk-keyboard-madula tests/rynk-compat).
  assert.deepEqual([...cobsEncode([0x01, 0x7D, 5])], [4, 1, 0x7D, 5, 0]);
  for (const data of [[], [0], [1, 0, 2, 0], Array.from({length: 600}, (_, i) => i % 5 ? i & 0xFF : 0)]) {
    const framed = cobsEncode(data);
    assert.equal(framed.at(-1), 0);
    assert.ok(!framed.subarray(0, -1).includes(0));
    assert.deepEqual([...cobsDecode(framed.subarray(0, -1))], data);
  }
  assert.throws(() => cobsDecode(Uint8Array.of(9, 1)));
});

// A keyboard that answers each request through `answer(cmd, seq, payload)`.
function fakeKeyboard(answer) {
  let inbound;
  const sent = [];
  const abortController = new AbortController();
  const readable = new ReadableStream({start(controller) { inbound = controller; }});
  const writable = new WritableStream({
    write(bytes) {
      const frame = cobsDecode(bytes.subarray(0, -1));
      const cmd = frame[0] | frame[1] << 8;
      sent.push([cmd, [...frame.subarray(3)]]);
      const reply = answer(cmd, frame[2], [...frame.subarray(3)]);
      if (reply) inbound.enqueue(cobsEncode([frame[0], frame[1], frame[2], ...reply]));
    },
  });
  return {transport: {readable, writable, abortController}, sent, abortController};
}

test("reads the saved and running module as one described slot", async () => {
  const {transport, sent} = fakeKeyboard(cmd => cmd === CMD_GET ? [0, 3, 1, 0b1111] : null);
  const session = rynkSession(transport);
  const profile = await session.profile();
  assert.equal(profile.single, true);
  assert.equal(profile.model, "Madula RMK");
  const [slot] = profile.slots;
  assert.equal(slot.saved, 3);
  assert.equal(slot.active, 1);
  assert.deepEqual(slot.modes.map(([id]) => id), [0, 1, 2, 3]);
  assert.deepEqual(sent, [[CMD_GET, []]]);
  await session.close();
});

test("saving expects the reset: a quiet link means saved, an error reply is surfaced", async () => {
  let reject = false;
  const {transport, sent, abortController} = fakeKeyboard((cmd) => {
    if (cmd === CMD_GET) return [0, 0, 0, 0b1111];
    if (cmd === CMD_SET && reject) return [1, 7]; // Err(Locked)
    if (cmd === CMD_SET) setTimeout(() => abortController.abort(new Error("gone")), 10);
    return null;
  });
  const session = rynkSession(transport);
  await session.profile();
  const saved = await session.profile("left", [2]);
  assert.equal(saved.resetting, true);
  assert.equal(saved.slots[0].saved, 2);
  assert.equal(session.resetting, true);
  assert.deepEqual(sent.at(-1), [CMD_SET, [2]]);

  reject = true;
  const second = fakeKeyboard(cmd => cmd === CMD_GET ? [0, 0, 0, 0b1111] : cmd === CMD_SET ? [1, 7] : null);
  const locked = rynkSession(second.transport);
  await locked.profile();
  await assert.rejects(locked.profile("left", [1]), /ロック/);
  assert.equal(locked.resetting, false);
  await assert.rejects(locked.profile("left", [9]), /未対応/);
  await locked.close();
});

test("right central relays the save and stays connected", async () => {
  const {transport, sent} = fakeKeyboard(cmd => cmd === CMD_GET ? [0, 1, 1, 0b1111] : cmd === CMD_SET ? [0, 1] : null);
  const session = rynkSession(transport);
  await session.profile();
  const saved = await session.profile("left", [3]);
  assert.equal(saved.relayed, true);
  assert.equal(saved.resetting, undefined);
  assert.equal(session.resetting, false);
  assert.deepEqual([saved.slots[0].saved, saved.slots[0].active], [3, 1]);
  assert.deepEqual(sent.at(-1), [CMD_SET, [3]]);
  // A peripheral that is not connected answers NotReady.
  const offline = fakeKeyboard(() => [1, 1]);
  const waiting = rynkSession(offline.transport);
  await assert.rejects(waiting.profile(), /Madula とつながっていません/);
  await waiting.close();
  await session.close();
});

test("firmware without the module commands is reported plainly", async () => {
  const {transport} = fakeKeyboard(() => [1, 6]); // Err(UnknownCmd)
  const session = rynkSession(transport);
  await assert.rejects(session.profile(), /対応したファームウェアではありません/);
  await session.close();
});

test("USB chooser asks for the Rynk vendor interface and claims it", async () => {
  const claimed = [];
  const alternate = {interfaceClass: 0xFF, interfaceSubclass: 0x52, interfaceProtocol: 0x52,
    endpoints: [{direction: "in", endpointNumber: 1, packetSize: 64}, {direction: "out", endpointNumber: 2}]};
  const device = {
    opened: false, configuration: null,
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async selectConfiguration() {
      this.configuration = {interfaces: [{interfaceNumber: 0, alternates: [{interfaceClass: 3, endpoints: []}]},
        {interfaceNumber: 4, alternates: [alternate]}]};
    },
    async claimInterface(n) { claimed.push(n); },
  };
  let filters;
  const transport = await openRynkUsb({async requestDevice(options) { filters = options.filters; return device; }});
  assert.deepEqual(filters, [{classCode: 0xFF, subclassCode: 0x52, protocolCode: 0x52}]);
  assert.deepEqual(claimed, [4]);
  transport.abortController.abort();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(device.opened, false);
});
