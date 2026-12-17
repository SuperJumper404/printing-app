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
  assert.deepEqual(new JsonFileStore({ dataDir }).get("scale"), { ...config, key: rotated });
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
