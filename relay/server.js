import http from "node:http";
import crypto from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8787);
const CHANNEL_SLUG = (process.env.KICK_CHANNEL || "dr-mahi").toLowerCase();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map(x => x.trim()).filter(Boolean);

const httpServer = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, channel: CHANNEL_SLUG, upstream: upstreamState }));
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

const wss = new WebSocketServer({ noServer: true });
const viewers = new Set();
let upstream = null;
let upstreamState = "starting";
let upstreamRetry = 1000;
let upstreamTimer = null;
let keepAliveTimer = null;
let refreshTimer = null;
let activeClientId = null;

function sendViewer(payload) {
  const data = JSON.stringify(payload);
  for (const ws of viewers) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(data); } catch {}
    }
  }
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function normalizeChat(raw) {
  const eventName = raw?.event || raw?.type || "";
  if (!String(eventName).includes("ChatMessageEvent")) return null;

  const data = parseMaybeJson(raw.data);
  if (!data || typeof data !== "object") return null;

  const sender = data.sender || {};
  const identity = sender.identity || {};
  const badges = [];

  for (const badge of (Array.isArray(identity.badges) ? identity.badges : [])) {
    const type = String(badge?.type || "").toLowerCase();
    if (type) badges.push(type);
  }
  for (const badge of (Array.isArray(identity.badges_v2) ? identity.badges_v2 : [])) {
    const type = String(badge?.badge_type || badge?.name || "").toLowerCase();
    if (type) badges.push(type);
  }

  return {
    type: "chat",
    id: String(data.id || crypto.randomUUID()),
    username: String(sender.username || sender.slug || "Unknown"),
    content: String(data.content || ""),
    color: typeof identity.color === "string" ? identity.color : "",
    badges: [...new Set(badges)],
    avatar: sender.profile_picture || sender.profile_pic || sender.avatar || ""
  };
}

function handleCentrifugoFrame(frame) {
  const lines = String(frame).split("\n").filter(Boolean);
  for (const line of lines) {
    let packet;
    try { packet = JSON.parse(line); } catch { continue; }

    if (packet?.push?.pub?.data) {
      const publication = packet.push.pub.data;
      const normalized = normalizeChat(publication);
      if (normalized && normalized.content) sendViewer(normalized);
    }

    if (packet?.id === 1 && packet?.connect && !packet.connect.error) {
      const chatroomId = globalThis.__kickChatroomId;
      if (chatroomId) {
        upstream?.send(JSON.stringify({
          id: 2,
          subscribe: { channel: `chatrooms.${chatroomId}.v2` }
        }));
      }
      sendViewer({ type: "status", status: "connected" });
    }
  }
}

async function kickJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json",
      "origin": "https://kick.com",
      "user-agent": "Mozilla/5.0"
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Kick ${response.status}: ${detail.slice(0, 180)}`);
  }
  return response.json();
}

async function getKickConnection() {
  const channelResponse = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(CHANNEL_SLUG)}`, {
    headers: { accept: "application/json", origin: "https://kick.com", "user-agent": "Mozilla/5.0" }
  });
  if (!channelResponse.ok) throw new Error(`Channel lookup failed (${channelResponse.status})`);
  const channelData = await channelResponse.json();
  const chatroomId = channelData?.chatroom?.id;
  if (!chatroomId) throw new Error("Kick did not return a chatroom id (channel may be unavailable)");

  const clientId = crypto.randomUUID();
  const connection = await kickJson(
    `https://web.kick.com/api/v1/realtime/channels/${encodeURIComponent(channelData.chatroom.chatable_id || channelData.id || channelData.user_id)}/chat/connection`,
    {
      client: { id: clientId, type: "web" },
      capabilities: { accepted_providers: [{ provider: "centrifugo" }] }
    }
  );

  const tokenResult = await kickJson(
    "https://web.kick.com/api/v1/realtime/auth/connection",
    { client_id: clientId }
  );

  const endpoint = connection?.data?.connections?.find(x => x.provider === "centrifugo")?.credentials?.url;
  const token = tokenResult?.data?.token;
  if (!endpoint || !token) throw new Error("Kick did not return a Centrifugo URL/token");

  return { endpoint, token, chatroomId, clientId };
}

async function connectKick() {
  clearTimeout(upstreamTimer);
  clearInterval(keepAliveTimer);
  clearTimeout(refreshTimer);
  upstreamState = "connecting";
  sendViewer({ type: "status", status: "connecting" });

  try {
    const info = await getKickConnection();
    activeClientId = info.clientId;
    globalThis.__kickChatroomId = info.chatroomId;

    const ws = new WebSocket(info.endpoint, {
      headers: { Origin: "https://kick.com" },
      handshakeTimeout: 15000,
      perMessageDeflate: false
    });
    upstream = ws;

    ws.on("open", () => {
      upstreamState = "connected";
      upstreamRetry = 1000;
      ws.send(JSON.stringify({
        id: 1,
        connect: { token: info.token, name: "js" }
      }));

      keepAliveTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          // Centrifugo's configured server ping is answered with an empty JSON object.
          ws.send("{}");
        }
      }, 25000);

      // Guest JWTs last about 45 minutes. Reconnect early with a fresh guest identity.
      refreshTimer = setTimeout(() => {
        try { ws.close(4000, "Rotate guest token"); } catch {}
      }, 40 * 60 * 1000);
    });

    ws.on("message", data => handleCentrifugoFrame(data.toString()));
    ws.on("error", err => {
      upstreamState = "error";
      console.error("Kick websocket error:", err.message);
    });
    ws.on("close", (code, reason) => {
      if (upstream === ws) upstream = null;
      clearInterval(keepAliveTimer);
      clearTimeout(refreshTimer);
      upstreamState = "disconnected";
      console.warn("Kick socket closed:", code, reason.toString());
      scheduleKickReconnect();
    });
  } catch (error) {
    upstreamState = "error";
    console.error("Kick connection setup failed:", error.message);
    scheduleKickReconnect();
  }
}

function scheduleKickReconnect() {
  clearTimeout(upstreamTimer);
  const delay = upstreamRetry;
  upstreamRetry = Math.min(Math.round(upstreamRetry * 1.8), 30000);
  upstreamTimer = setTimeout(connectKick, delay);
}

httpServer.on("upgrade", (request, socket, head) => {
  const origin = request.headers.origin || "";
  if (ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, ws => {
    wss.emit("connection", ws, request);
  });
});

wss.on("connection", ws => {
  viewers.add(ws);
  ws.send(JSON.stringify({ type: "status", status: upstreamState }));
  ws.on("close", () => viewers.delete(ws));
  ws.on("error", () => viewers.delete(ws));
});

httpServer.listen(PORT, () => {
  console.log(`Kick chat relay listening on :${PORT} for ${CHANNEL_SLUG}`);
  connectKick();
});
