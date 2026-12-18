const { createDialog06 } = require("./dialog06");
const MAX_GRAMS = 15000;
const IDLE_MS = 3000;
const CAPTURE_MS = 6000;

// Generic continuous ASCII output, not a claim about a specific scale model.
// A complete record must declare stability, gross/net and the unit explicitly.
function parseReading(line) {
  const match = /^(ST|US),(?:GS|NT), *\+? *(\d{1,6})(?:\.(\d{1,3}))? *(kg|g) *$/.exec(line);
  if (!match) return null;
  const [, state, whole, fraction = "", unit] = match;
  if (unit === "g" && fraction) return null;
  const weightGrams = unit === "g" ? Number(whole)
    : Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  if (weightGrams > MAX_GRAMS) return null;
  return { weightGrams, stable: state === "ST" };
}

function createScaleReader({ SerialPort, publish }) {
  let port;
  let retry;
  let timeout;
  let dialog;
  let recipient;
  let raw = Buffer.alloc(0);
  let reading = null;
  let status = { event: "scale.status", connected: false, message: "Balance désactivée." };

  function invalidate(message, flags) {
    reading = null;
    if (status.message === message) return;
    status = { event: "scale.status", connected: false, message, ...flags };
    publish(status, undefined, recipient);
  }

  function disconnect() {
    dialog?.stop();
    dialog = null;
    recipient = undefined;
    clearTimeout(retry);
    clearTimeout(timeout);
    const previous = port;
    port = null;
    if (previous?.isOpen) previous.close(() => {});
  }

  function open(config) {
    raw = Buffer.alloc(0);
    invalidate("Ouverture du port série…");
    let current;
    function scheduleRetry() {
      disconnect();
      invalidate("Port indisponible ou débranché. Nouvelle tentative dans 3 s.");
      retry = setTimeout(() => open(config), IDLE_MS);
    }
    function failed() {
      if (port === current) scheduleRetry();
    }
    try {
      current = new SerialPort({
        path: config.path, baudRate: config.baudRate,
        dataBits: 8, parity: "none", stopBits: 1, autoOpen: false, lock: true,
      });
    } catch {
      return scheduleRetry();
    }
    port = current;
    current.on("error", failed);
    current.on("close", failed);
    timeout = setTimeout(failed, 5000);
    current.open((error) => {
      if (current !== port) {
        if (current.isOpen) current.close(() => {});
        return;
      }
      if (error) return failed();
      clearTimeout(timeout);
      invalidate(config.protocol === "dialog06"
        ? "Balance prête. Lancez une pesée."
        : "Port ouvert. En attente d’une trame de poids.");
      function accept(value) {
        status = { event: "scale.status", connected: true };
        reading = value;
        if (dialog) {
          timeout = setTimeout(() => invalidate("Pesée expirée. Relancez la pesée."), CAPTURE_MS);
        }
        publish({ event: "scale.weight", scaleId: "balance-1", connected: true, ...value }, recipient);
        recipient = undefined;
      }
      if (config.protocol === "dialog06") {
        dialog = createDialog06({ port: current, accept, invalidate, failed });
      }
      let line = "";
      let discard = false;
      const idle = () => {
        timeout = null;
        discard ||= line.length > 0;
        line = "";
        invalidate("Aucune mesure récente. Vérifiez le câble, le débit et le mode d’envoi de la balance.");
      };
      if (!dialog) timeout = setTimeout(idle, IDLE_MS);
      current.on("data", (chunk) => {
        if (port !== current) return;
        raw = Buffer.concat([raw, chunk.subarray(-128)]).subarray(-128);
        if (dialog) return dialog.receive(chunk);
        // latin1 preserves high bits. A corrupt byte must never turn into ASCII.
        for (const char of chunk.toString("latin1")) {
          if (char !== "\r" && char !== "\n") {
            if (!timeout) timeout = setTimeout(idle, IDLE_MS);
            if (line.length >= 64) {
              discard = true;
              invalidate("Trame trop longue. Vérifiez le format série.");
            }
            if (!discard) line += char;
            continue;
          }
          if (discard) {
            discard = false;
            line = "";
            continue;
          }
          if (!line) continue;
          const value = parseReading(line);
          line = "";
          if (!value) {
            invalidate("Trame inconnue ou poids hors plage (0 à 15 kg).");
            continue;
          }
          clearTimeout(timeout);
          timeout = setTimeout(idle, IDLE_MS);
          accept(value);
        }
      });
    });
  }

  function configure(config) {
    disconnect();
    raw = Buffer.alloc(0);
    if (config.enabled) open(config);
    else invalidate("Balance désactivée.");
  }

  return {
    configure,
    // Only explicit local tests or a freshly authenticated weighing can drive COM.
    // null targets the local diagnostic only. ASCII readings are still broadcast.
    measure(target = null) {
      if (!dialog || dialog.busy) return false;
      clearTimeout(timeout);
      recipient = target;
      invalidate("Lecture du poids en cours…", { pending: true });
      dialog.measure();
      return true;
    },
    status: () => status,
    diagnostic: () => ({
      ...status, reading, portOpen: Boolean(port?.isOpen),
      rawHex: raw.toString("hex").match(/../g)?.join(" ") || "",
      rawText: raw.toString("latin1").replace(/[^\x20-\x7e]/g, "."),
    }),
  };
}

module.exports = { createScaleReader, parseReading };
