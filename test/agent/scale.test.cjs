const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const { WebSocket } = require("ws");
const { createAgentRuntime } = require("../../lib/agent/runtime");
const { createScaleReader, parseReading } = require("../../lib/scale/reader");
const { JsonFileStore } = require("../../lib/agent/store");
const { createScaleService } = require("../../lib/scale/service");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

class FakePort extends EventEmitter {
  writes = [];
  write(bytes, callback) {
    this.writes.push(bytes.toString("hex"));
    callback();
  }
  static list = async () => [{ path: "COM3" }, { path: "COM5" }, { path: "/dev/null" }];
  constructor(options) {
    super();
    this.options = options;
    FakePort.last = this;
  }
  open(callback) { this.isOpen = true; callback(); }
  close(callback) { this.isOpen = false; this.emit("close"); callback(); }
  receive(text) { this.emit("data", Buffer.from(text, "latin1")); }
}

const config = { enabled: true, path: "COM3", baudRate: 9600 };
const dpcr = { ...config, path: "COM2", protocol: "dialog06" };
// DPCR capture on COM2, 9600 8N1. Both price fields are zero.
const capture = Buffer.from("0230321b331b30303333361b3030303030301b30303030303003", "hex");

function openDialog(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const reader = createScaleReader({ SerialPort: FakePort, publish: e => events.push(e) });
  t.after(() => reader.configure({ enabled: false }));
  reader.configure(dpcr);
  return { reader, port: FakePort.last, events, tick: ms => t.mock.timers.tick(ms) };
}

test("DPCR stays silent at rest and requests exactly one split reading per weighing", t => {
  const { reader, port, tick, events } = openDialog(t);
  tick(60000);
  assert.deepEqual(port.writes, []);
  assert.equal(reader.measure(), true);
  assert.equal(reader.measure(), false);
  assert.deepEqual(port.writes, ["0405"]);
  port.receive(capture.subarray(0, 7));
  tick(500);
  assert.equal(port.writes.length, 1);
  assert.equal(reader.diagnostic().reading, null);
  port.receive(capture.subarray(7));
  assert.deepEqual(reader.diagnostic().reading, { weightGrams: 336, stable: true });
  tick(5000);
  assert.deepEqual(port.writes, ["0405"]);
  assert.equal(reader.diagnostic().reading.weightGrams, 336);
  tick(1000);
  assert.equal(reader.diagnostic().reading, null);
  reader.measure();
  assert.deepEqual(port.writes, ["0405", "0405"]);
  tick(1200);
  assert.equal(reader.diagnostic().reading, null);
  assert.equal(events.at(-1).connected, false);
  port.receive(capture);
  assert.equal(reader.diagnostic().reading, null);
  tick(5000);
  assert.equal(port.writes.length, 2);
  reader.measure();
  port.receive(capture);
  assert.equal(reader.diagnostic().reading.weightGrams, 336);
  port.emit("error", new Error("unplugged"));
  tick(3000);
  assert.equal(reader.diagnostic().reading, null);
  assert.deepEqual(FakePort.last.writes, []);
  const last = FakePort.last;
  reader.measure();
  reader.configure({ enabled: false });
  tick(4000);
  assert.equal(last.writes.length, 1);
  assert.equal(port.writes.length, 3);
});

test("NAK invalidates the reading and asks for status only once, even after a second NAK", t => {
  const { reader, port, tick } = openDialog(t);
  reader.measure();
  port.receive(capture);
  reader.measure();
  assert.equal(reader.diagnostic().reading, null);
  port.receive("\x15");
  assert.equal(reader.diagnostic().reading, null);
  assert.equal(port.writes.at(-1), "0402303803");
  port.receive("\x0209\x1b20\x03");
  assert.match(reader.status().message, /instable/i);
  assert.equal(reader.status().moving, true);
  tick(30000);
  assert.deepEqual(port.writes, ["0405", "0405", "0402303803"]);
  reader.measure();
  port.receive("\x15");
  port.receive("\x15");
  tick(30000);
  assert.equal(port.writes.length, 5);
  reader.measure();
  port.receive("\x0211\x1b2EF\x03");
  tick(30000);
  assert.equal(port.writes.length, 6);
  assert.match(reader.status().message, /contrôle/i);
  assert.equal(reader.diagnostic().reading, null);
});

test("DPCR refuses corrupt, out-of-range and non-kg frames, and never marks a sub-minimum load saleable", t => {
  const { reader, port, tick, events } = openDialog(t);
  const sample = capture.toString("latin1");
  for (const bad of [sample.replace("00336", "15001"), sample.replace("00336", "00\xb336"),
    sample.replace("\x1b3", "\x1b2"), sample + sample, "ST,GS,+ 500g\r", "x".repeat(4096)]) {
    reader.measure();
    port.receive(bad);
    tick(400);
  }
  assert.equal(events.filter(e => e.event === "scale.weight").length, 0);
  reader.measure();
  port.receive(sample.replace("00336", "00006"));
  assert.deepEqual(reader.diagnostic().reading, { weightGrams: 6, stable: false });
  tick(400);
  reader.measure();
  port.receive(sample.replace("00336", "00000"));
  assert.deepEqual(reader.diagnostic().reading, { weightGrams: 0, stable: true });
});

test("Dialog profile is opt-in on existing ports, survives restart and publishes signed grams to staging", { timeout: 8000 }, async t => {
  const data = {};
  const { control, runtime } = await setup(t, data);
  assert.deepEqual(await control("scale:config").then(({ baudRates, ...rest }) => rest), { ...dpcr, enabled: false });
  await assert.rejects(control("scale:save", { ...dpcr, protocol: "bad" }));
  await control("scale:save", config);
  assert.deepEqual(FakePort.last.writes, []);
  await control("scale:save", dpcr);
  const key = await control("scale:key");
  await runtime.stop();
  const loaded = await setup(t, data);
  assert.equal((await loaded.control("scale:config")).protocol, "dialog06");
  assert.deepEqual(FakePort.last.writes, []);
  await loaded.control("scale:diagnostic");
  assert.deepEqual(FakePort.last.writes, []);
  const { next, prefix } = await connect(loaded.url, key, "https://staging.smarteat.fr");
  assert.equal((await next()).event, "scale.status");
  assert.deepEqual(FakePort.last.writes, ["0405"]);
  FakePort.last.receive(capture);
  const message = await next();
  assert.equal(message.weightGrams, 336);
  assert.equal(message.signature, sign(key, prefix + ":1:336:1"));
});

test("a repeat request on the same socket needs fresh proof and cannot be replayed", async t => {
  const { control, url } = await setup(t);
  await control("scale:save", dpcr);
  const key = await control("scale:key");
  const { socket, prefix, next } = await connect(url, key);
  await next();
  FakePort.last.receive(capture);
  await next();
  const clientNonce = "ab".repeat(16);
  const context = prefix.split(":")[0] + ":" + clientNonce + ":1";
  const repeat = JSON.stringify({ action: "scale.reweigh", scaleId: "balance-1", clientNonce, proof: sign(key, context), capture: true });
  socket.send(repeat);
  assert.equal((await next()).pending, true);
  FakePort.last.receive(capture);
  assert.equal((await next()).signature, sign(key, context + ":1:336:1:capture"));
  socket.send(repeat);
  assert.equal((await next()).event, "scale.error");
  assert.deepEqual(FakePort.last.writes, ["0405", "0405"]);
});

test("local test is explicit, never runs from diagnostic polling and cannot price a customer's basket", async t => {
  const { control, url } = await setup(t);
  await control("scale:save", dpcr);
  const { next, socket } = await connect(url, await control("scale:key"));
  await next();
  const messages = [];
  socket.on("message", raw => messages.push(JSON.parse(raw)));
  FakePort.last.receive(capture);
  await next();
  for (let i = 0; i < 3; i++) await control("scale:diagnostic");
  assert.equal(FakePort.last.writes.length, 1);
  await control("scale:measure");
  assert.equal(FakePort.last.writes.length, 2);
  FakePort.last.receive(capture);
  assert.equal((await control("scale:diagnostic")).reading.weightGrams, 336);
  const closed = once(socket, "close");
  await control("scale:rotate-key");
  await closed;
  assert.equal(messages.filter(m => m.event === "scale.weight").length, 1);
});
const sign = (key, message) => crypto.createHmac("sha256", key).update(message).digest("hex");

test("reopening the service store restores the configured scale and rotated key without saving samples", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "smartprint-scale-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const create = () => createScaleService({
    store: new JsonFileStore({ dataDir }), getPrinters: () => [], SerialPort: FakePort,
  });
  const service = create();
  await service.control("scale:save", { ...config, key: "a".repeat(64) });
  FakePort.last.receive("ST,GS,+ 50g\r");
  assert.notEqual(await service.control("scale:key"), "a".repeat(64));
  const rotated = await service.control("scale:rotate-key");
  service.stop();
  const reloaded = create();
  assert.deepEqual(new JsonFileStore({ dataDir }).get("scale"), { ...config, protocol: "ascii", key: rotated });
  assert.equal((await reloaded.control("scale:config")).enabled, true);
  assert.equal(await reloaded.control("scale:key"), rotated);
  assert.equal((await reloaded.control("scale:diagnostic")).reading, null);
  reloaded.stop();
});

async function setup(t, data = {}) {
  const store = {
    get: (name, fallback) => structuredClone(data[name] ?? fallback),
    set: (name, value) => { data[name] = structuredClone(value); },
  };
  const runtime = createAgentRuntime({ store, scaleSerialPort: FakePort, controlToken: "test-token",
    publicHost: "127.0.0.1", publicPort: 0, controlPort: 0, allowInsecureControlForTests: true,
    discoveryIntervalMs: 0 });
  t.after(() => runtime.stop());
  const { publicPort } = await runtime.start();
  return { runtime, control: runtime.control, url: "ws://127.0.0.1:" + publicPort + "/ws" };
}

async function connect(url, key, origin = "https://caisse.smarteat.fr") {
  const socket = new WebSocket(url, { origin });
  const next = async () => JSON.parse((await once(socket, "message"))[0]);
  const { event, nonce } = await next();
  assert.equal(event, "scale.challenge");
  assert.match(nonce, /^[0-9a-f]{64}$/);
  const clientNonce = crypto.randomBytes(16).toString("hex");
  const prefix = nonce + ":" + clientNonce;
  const proof = sign(key, prefix);
  socket.send(JSON.stringify({ action: "scale.subscribe", scaleId: "balance-1", clientNonce, proof }));
  return { socket, prefix, next };
}

test("only explicit, complete, whole-gram records in range are readings", () => {
  assert.deepEqual(parseReading("ST,GS,+ 0.350kg"), { weightGrams: 350, stable: true });
  assert.deepEqual(parseReading("US,NT, 15.0 kg"), { weightGrams: 15000, stable: false });
  assert.deepEqual(parseReading("ST,NT,+00000g"), { weightGrams: 0, stable: true });
  for (const invalid of ["123", "ST,GS,-1g", "OL,GS,1g", "ST,GS,+15.001kg", "ST,GS,1.1g",
    "ST,NT,+1.0001kg", "ST,GS,+ 3", "ST,GS,4lb", "ST,GS,1kgX", "\xd3T,GS,1kg"]) {
    assert.equal(parseReading(invalid), null);
  }
});

test("bounded diagnostics, inactivity, unplug, reconnect and disable invalidate old data", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const reader = createScaleReader({ SerialPort: FakePort, publish: (e) => events.push(e) });
  reader.configure(config);
  const first = FakePort.last;
  assert.deepEqual(first.options, { path: "COM3", baudRate: 9600, dataBits: 8, parity: "none", stopBits: 1, autoOpen: false, lock: true });
  first.receive("x".repeat(4096) + "ST,GS,10g\r");
  assert.equal(reader.diagnostic().rawText.length, 128);
  assert.equal(reader.diagnostic().reading, null);
  first.receive("ST,NT,2");
  first.receive("50g\r\nUS,GS,0.2kg\n");
  assert.deepEqual(events.slice(-2).map((e) => e.weightGrams), [250, 200]);
  t.mock.timers.tick(3100);
  assert.equal(reader.diagnostic().reading, null);
  assert.equal(events.at(-1).connected, false);
  first.receive("ST,GS,+ 3");
  t.mock.timers.tick(3100);
  first.receive("50g\r");
  assert.equal(reader.diagnostic().reading, null);
  first.receive("ST,GS,+ 350g\r");
  first.emit("error", new Error("unplugged"));
  assert.equal(first.isOpen, false);
  assert.equal(events.at(-1).connected, false);
  t.mock.timers.tick(3100);
  assert.notEqual(first, FakePort.last);
  first.receive("ST,GS,1g\r");
  assert.equal(reader.diagnostic().reading, null);
  reader.configure({ enabled: false });
  assert.equal(FakePort.last.isOpen, false);
  assert.equal(reader.diagnostic().rawText, "");
});

test("actual WebSocket sends only fresh signed weights and revokes existing sessions", { timeout: 8000 }, async (t) => {
  const { runtime, control, url } = await setup(t);
  await assert.rejects(connect(url, "invalid"), /401/);
  await control("scale:save", config);
  const key = await control("scale:key");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(await control("scale:config")).includes(key), false);
  await assert.rejects(connect(url, key, "https://caisse.smarteat.fr.evil.test"), /401/);
  const bad = await connect(url, "wrong", "https://staging.smarteat.fr");
  const rejected = once(bad.socket, "close");
  assert.equal((await bad.next()).event, "scale.error");
  assert.equal((await rejected)[0], 4403);

  FakePort.last.receive("ST,GS,+ 1kg\r");
  const { next, socket, prefix } = await connect(url, key);
  assert.deepEqual(await next(), { event: "scale.status", connected: true });
  for (const [seq, state, weightGrams] of [[1, "ST", 350], [2, "US", 400]]) {
    FakePort.last.receive(state + ",GS,+ " + weightGrams + "g\r\n");
    const stable = state === "ST";
    assert.deepEqual(await next(), {
      event: "scale.weight", scaleId: "balance-1", connected: true, stable, weightGrams, seq,
      signature: sign(key, [prefix, seq, weightGrams, Number(stable)].join(":")),
    });
  }
  FakePort.last.receive("private-garbage\r");
  const invalid = await next();
  assert.equal(invalid.connected, false);
  assert.equal(JSON.stringify(invalid).includes("private-garbage"), false);
  assert.match((await control("scale:diagnostic")).rawText, /private-garbage/);
  const revoked = once(socket, "close");
  assert.notEqual(await control("scale:rotate-key"), key);
  assert.equal((await revoked)[0], 4403);
  const final = await connect(url, await control("scale:key"), "http://localhost:5173");
  assert.equal((await final.next()).event, "scale.status");
  const ended = once(final.socket, "close");
  await runtime.stop();
  await ended;
  assert.equal(FakePort.last.isOpen, false);
});

test("COM configuration rejects active TPE and printers in both directions", async (t) => {
  const printer = { portName: "COM3:", protocols: { usbSerial: true } };
  const terminal = { transport: "serial", serial: { path: "com5:" } };
  const { control } = await setup(t, { printers: [printer], terminals: [terminal] });
  assert.deepEqual((await control("scale:ports")).map((p) => p.usedBy), ["imprimante", "TPE"]);
  await assert.rejects(control("scale:save", config), /imprimante/);
  await assert.rejects(control("scale:save", { ...config, path: "COM5" }), /TPE/);
  await assert.rejects(control("scale:save", { ...config, path: "" }), /COM/);
  await control("save-printer-config", []);
  await control("scale:save", config);
  await assert.rejects(control("save-printer-config", [printer]), /balance/);
  const result = await control("terminals:save", { ...terminal, serial: { path: "COM3" } });
  assert.match(result.error.message, /balance/);
  await control("scale:save", { ...config, enabled: false });
  await assert.rejects(control("scale:key"), /Activez/);
  assert.equal(FakePort.last.isOpen, false);
});
