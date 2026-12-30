import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

const MAX_CONNECTIONS = 200;
const MAX_ROOMS = 40;
const MAX_MESSAGE_BYTES = 4096;
const MAX_MESSAGES_PER_SEC = 40;
const ROOM_SIZE = 10;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const rooms = new Map();
let nextPlayerId = 1;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Max-Age": "86400",
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    ...extraHeaders,
  });
  res.end(data);
}

function safePublicPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent((urlPath || "/").split("?")[0]);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  if (decoded === "/") decoded = "/index.html";
  const resolved = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    return null;
  }
  return resolved;
}

function serveStatic(req, res) {
  const filePath = safePublicPath(req.url);
  if (!filePath) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  fs.stat(filePath, (err, stat) => {
    const target = !err && stat.isDirectory() ? path.join(filePath, "index.html") : filePath;
    fs.readFile(target, (readErr, data) => {
      if (readErr) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Content-Length": data.length,
        "Cache-Control": "no-cache",
      });
      res.end(data);
    });
  });
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/health") {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      sendJson(res, 200, { ok: true }, corsHeaders());
      return;
    }
    sendJson(res, 405, { ok: false, error: "method not allowed" }, corsHeaders());
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  serveStatic(req, res);
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_MESSAGE_BYTES,
});

function send(ws, obj) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function leaveRoom(client) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  client.roomId = null;
  client.team = null;
  if (!room) return;
  room.players.delete(client.id);
  if (room.players.size === 0) rooms.delete(room.id);
}

function assignTeam(room) {
  let a = 0;
  let b = 0;
  for (const p of room.players.values()) {
    if (p.team === 0) a += 1;
    else if (p.team === 1) b += 1;
  }
  return a <= b ? 0 : 1;
}

function allowMessage(client) {
  const now = Date.now();
  client.msgTimes = client.msgTimes.filter((t) => now - t < 1000);
  if (client.msgTimes.length >= MAX_MESSAGES_PER_SEC) return false;
  client.msgTimes.push(now);
  return true;
}

function handleJoin(client, msg) {
  if (client.roomId) {
    send(client.ws, { type: "error", error: "already joined" });
    return;
  }
  const roomId = typeof msg.room === "string" ? msg.room : "";
  if (!ROOM_ID_RE.test(roomId)) {
    send(client.ws, { type: "error", error: "invalid room" });
    client.ws.close(1008, "invalid room");
    return;
  }

  let room = rooms.get(roomId);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) {
      send(client.ws, { type: "error", error: "room limit" });
      client.ws.close(1013, "room limit");
      return;
    }
    room = { id: roomId, players: new Map() };
    rooms.set(roomId, room);
  }

  if (room.players.size >= ROOM_SIZE) {
    send(client.ws, { type: "error", error: "room full" });
    client.ws.close(1008, "room full");
    return;
  }

  const team = assignTeam(room);
  client.roomId = roomId;
  client.team = team;
  room.players.set(client.id, client);

  send(client.ws, {
    type: "joined",
    id: client.id,
    team,
    room: roomId,
    players: room.players.size,
  });
}

function handleTeam(client, msg) {
  if (client.roomId == null || client.team == null) {
    send(client.ws, { type: "error", error: "not joined" });
    return;
  }
  const room = rooms.get(client.roomId);
  if (!room) {
    send(client.ws, { type: "error", error: "no room" });
    return;
  }
  const payload = {
    type: "team",
    from: client.id,
    team: client.team,
    id: msg.id ?? null,
    t: msg.t ?? null,
    text: typeof msg.text === "string" ? msg.text.slice(0, 256) : "",
  };
  for (const peer of room.players.values()) {
    if (peer.team === client.team && peer.id !== client.id) {
      send(peer.ws, payload);
    }
  }
}

wss.on("connection", (ws) => {
  if (wss.clients.size > MAX_CONNECTIONS) {
    ws.close(1013, "connection limit");
    return;
  }

  const client = {
    id: nextPlayerId++,
    ws,
    roomId: null,
    team: null,
    msgTimes: [],
  };

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      send(ws, { type: "error", error: "text only" });
      return;
    }
    if (!allowMessage(client)) {
      send(ws, { type: "error", error: "rate limit" });
      return;
    }
    const text = typeof data === "string" ? data : data.toString("utf8");
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) {
      send(ws, { type: "error", error: "message too large" });
      ws.close(1009, "message too large");
      return;
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      send(ws, { type: "error", error: "invalid json" });
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      send(ws, { type: "error", error: "invalid message" });
      return;
    }

    if (msg.type === "join") {
      handleJoin(client, msg);
      return;
    }
    if (msg.type === "ping") {
      send(ws, { type: "pong", id: msg.id ?? null, t: msg.t ?? null });
      return;
    }
    if (msg.type === "pong") {
      return;
    }
    if (msg.type === "team") {
      handleTeam(client, msg);
      return;
    }
    send(ws, { type: "error", error: "unknown type" });
  });

  ws.on("close", () => leaveRoom(client));
  ws.on("error", () => leaveRoom(client));
});

server.listen(PORT, HOST, () => {
  console.log(`listening on http://${HOST}:${PORT}`);
});
