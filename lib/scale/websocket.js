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

function attachScaleServer({ server, getKey, getStatus }) {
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
      if (binary || sessions.has(socket)) return reject(socket);
      let data;
      try { data = JSON.parse(payload.toString("utf8")); } catch { return reject(socket); }
      const key = getKey();
      if (!key || data?.action !== "scale.subscribe" || data.scaleId !== "balance-1" ||
          typeof data.clientNonce !== "string" || !/^[0-9a-f]{32}$/.test(data.clientNonce) ||
          typeof data.proof !== "string" || !/^[0-9a-f]{64}$/.test(data.proof)) return reject(socket);
      const context = nonce + ":" + data.clientNonce;
      if (!crypto.timingSafeEqual(Buffer.from(data.proof), Buffer.from(hmac(key, context)))) return reject(socket);
      sessions.set(socket, { context, seq: 0, alive: true });
      // Only status is sent on subscription. Never reuse a previous weighing.
      send(socket, getStatus());
    });
    send(socket, { event: "scale.challenge", nonce });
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
    publish(value) {
      for (const [socket, session] of sessions) {
        if (value.event !== "scale.weight") send(socket, value);
        else {
          const seq = ++session.seq;
          const fields = [session.context, seq, value.weightGrams, Number(value.stable)];
          send(socket, { ...value, seq, signature: hmac(getKey(), fields.join(":")) });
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
