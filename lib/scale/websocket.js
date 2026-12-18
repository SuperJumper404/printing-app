const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");

const ORIGINS = new Set([
  "https://app.smarteat.fr",
  "https://caisse.smarteat.fr",
  "https://staging.smarteat.fr",
]);

function allowedOrigin(origin) {
  return ORIGINS.has(origin) || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(origin);
}

function hmac(key, text) {
  return crypto.createHmac("sha256", key).update(text).digest("hex");
}

function send(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 8192) return socket.terminate();
  socket.send(JSON.stringify(value));
}

function reject(socket) {
  send(socket, { event: "scale.error", message: "Appairage refusé. Vérifiez la clé dans SmartPrint." });
  socket.close(4403);
}

function attachScaleServer({ server, getKey, getStatus, onSubscribe }) {
  const sockets = new WebSocketServer({
    server, path: "/ws", maxPayload: 512, perMessageDeflate: false,
    verifyClient: ({ req }) => req.url === "/ws" && allowedOrigin(req.headers.origin)
      && sockets.clients.size < 16 && Boolean(getKey()),
  });
  const sessions = new Map();
  sockets.on("connection", (socket) => {
    const nonce = crypto.randomBytes(32).toString("hex");
    const deadline = setTimeout(() => reject(socket), 5000);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(deadline);
      sessions.delete(socket);
    });
    socket.on("pong", () => {
      const session = sessions.get(socket);
      if (session) session.alive = true;
    });
    socket.on("message", (payload, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      clearTimeout(deadline);
      if (binary) return reject(socket);
      const previous = sessions.get(socket);
      let data;
      try { data = JSON.parse(payload.toString("utf8")); } catch { return reject(socket); }
      const key = getKey();
      if (!key || data?.action !== (previous ? "scale.reweigh" : "scale.subscribe") || data.scaleId !== "balance-1" ||
          typeof data.clientNonce !== "string" || !/^[0-9a-f]{32}$/.test(data.clientNonce) ||
          typeof data.proof !== "string" || !/^[0-9a-f]{64}$/.test(data.proof)) return reject(socket);
      // Bind each subsequent request and its response to a unique turn on this socket.
      const turn = previous ? previous.turn + 1 : 0;
      const context = nonce + ":" + data.clientNonce + (turn ? ":" + turn : "");
      if (!crypto.timingSafeEqual(Buffer.from(data.proof), Buffer.from(hmac(key, context)))) return reject(socket);
      const session = { context, turn, seq: 0, alive: true, capture: data.capture === true };
      sessions.set(socket, session);
      // Starting a measurement publishes its own status. Never reuse an earlier weight.
      const started = onSubscribe?.(session);
      if (started === undefined) send(socket, getStatus());
      if (started === false) send(socket, {
        event: "scale.status", connected: false,
        message: "Balance occupée ou indisponible. Relancez la pesée.",
      });
    });
    send(socket, { event: "scale.challenge", nonce, reweigh: true });
  });

  const heartbeat = setInterval(() => {
    for (const [socket, session] of sessions) {
      if (!session.alive) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        session.alive = false;
        socket.ping();
      }
    }
  }, 15000);
  heartbeat.unref();

  return {
    publish(value, target, requester) {
      for (const [socket, session] of sessions) {
        if (target !== undefined && session !== target) continue;
        if ((value.pending || value.moving) && session !== requester) {
          send(socket, { event: "scale.status", connected: false, message: "Autre pesée en cours. Relancez la pesée." });
        }
        else if (value.event !== "scale.weight") send(socket, value);
        else {
          const seq = ++session.seq;
          const fields = [session.context, seq, value.weightGrams, Number(value.stable)];
          const capture = target && session.capture;
          if (capture) fields.push("capture");
          send(socket, { ...value, seq, capture, signature: hmac(getKey(), fields.join(":")) });
        }
      }
    },
    revoke() {
      sessions.clear();
      for (const socket of sockets.clients) reject(socket);
    },
    stop() {
      clearInterval(heartbeat);
      sessions.clear();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    },
  };
}

module.exports = { attachScaleServer };
