const crypto = require("node:crypto");
const { normalizeWindowsComPort } = require("../printers/deviceModel");
const { createScaleReader } = require("./reader");
const { attachScaleServer } = require("./websocket");

const baudRates = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];

function invalid(message) {
  throw Object.assign(new Error(message), { code: "INVALID_CONFIGURATION", publicMessage: message });
}

function printerUses(printers, path) {
  return printers.some((printer) => Object.values(printer.transports || {}).some(
    (transport) => transport.enabled && normalizeWindowsComPort(transport.config?.portName) === path
  ));
}

function terminalUses(terminal, path) {
  return terminal?.enabled !== false && String(terminal?.transport).trim().toLowerCase() === "serial"
    && normalizeWindowsComPort(terminal.serial?.path) === path;
}

function createScaleService({ store, getPrinters, SerialPort = require("serialport").SerialPort }) {
  const saved = store.get("scale", {});
  let key = typeof saved?.key === "string" && /^[0-9a-f]{64}$/.test(saved.key) ? saved.key : null;
  let config = {
    enabled: false,
    path: normalizeWindowsComPort(saved?.path) || "",
    protocol: saved?.protocol === "dialog06" ? "dialog06" : "ascii",
    baudRate: baudRates.includes(saved?.baudRate) ? saved.baudRate : 9600,
  };
  let sockets;
  const reader = createScaleReader({ SerialPort, publish: (value, target) => sockets?.publish(value, target) });

  function conflict(path) {
    if (printerUses(getPrinters(), path)) return "imprimante";
    if ((store.get("terminals", []) || []).some((terminal) => terminalUses(terminal, path))) return "TPE";
    return "";
  }
  if (!saved?.path && saved?.protocol == null && !key) {
    config.path = "COM2";
    config.protocol = "dialog06";
  }
  if (key && saved.enabled === true && config.path && config.baudRate === saved.baudRate && !conflict(config.path)) {
    config.enabled = true;
  }

  function save(input) {
    const path = normalizeWindowsComPort(input?.path) || "";
    const protocol = input?.protocol ?? "ascii";
    if (!["ascii", "dialog06"].includes(protocol)) invalid("Protocole de balance inconnu.");
    if (typeof input?.enabled !== "boolean" || !baudRates.includes(input.baudRate)) invalid("Débit série invalide.");
    if (input.enabled) {
      if (!path) invalid("Sélectionnez le port COM de la balance.");
      const usedBy = conflict(path);
      if (usedBy) invalid(path + " est déjà utilisé (" + usedBy + ").");
    }
    const next = { path, baudRate: input.baudRate, enabled: input.enabled, protocol };
    const nextKey = key || crypto.randomBytes(32).toString("hex");
    store.set("scale", { ...next, key: nextKey });
    config = next;
    key = nextKey;
    reader.configure(config);
    if (!config.enabled) sockets?.revoke();
    return { ...config };
  }

  return {
    start(server) {
      sockets = attachScaleServer({
        server, getKey: () => config.enabled && key, getStatus: reader.status,
        onSubscribe: session => config.protocol === "dialog06" ? reader.measure(session) : undefined,
      });
      reader.configure(config);
    },
    stop() {
      sockets?.stop();
      sockets = null;
      reader.configure({ enabled: false });
    },
    assertPrinterPorts(printers) {
      if (config.enabled && printerUses(printers, config.path)) invalid(config.path + " est réservé à la balance.");
    },
    conflictsWithTerminal(terminal) {
      return config.enabled && terminalUses(terminal, config.path);
    },
    async control(action, payload) {
      switch (action) {
        case "scale:config": return { ...config, baudRates };
        case "scale:ports": {
          const ports = await SerialPort.list();
          return ports.flatMap(({ path, manufacturer }) => {
            const name = normalizeWindowsComPort(path);
            return name ? [{ path: name, manufacturer, usedBy: conflict(name) }] : [];
          });
        }
        case "scale:save": return save(payload);
        case "scale:diagnostic": return reader.diagnostic();
        case "scale:measure":
          if (!reader.measure()) invalid("Balance indisponible ou pesée déjà en cours.");
          return reader.diagnostic();
        case "scale:key":
        case "scale:rotate-key": {
          if (!config.enabled) invalid("Activez la balance avant l’appairage.");
          if (action === "scale:rotate-key") {
            const nextKey = crypto.randomBytes(32).toString("hex");
            store.set("scale", { ...config, key: nextKey });
            key = nextKey;
            sockets?.revoke();
          }
          return key;
        }
        default: invalid("Action de balance inconnue.");
      }
    },
  };
}

module.exports = { createScaleService };
