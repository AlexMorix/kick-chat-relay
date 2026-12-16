# Kick live chat overlay for dr-mahi

This package contains:
- `cloudflare-pages/index.html`: your original overlay HTML with a live chat panel added.
- `relay/server.js`: a small Node.js relay. It connects to Kick's unofficial public Centrifugo feed and broadcasts chat messages to your overlay.
- `render.yaml`: optional Render deployment blueprint.

## Important architecture note

Cloudflare Pages hosts the HTML. The realtime relay is a separate Node.js service because Kick's current unofficial feed requires a server-side WebSocket handshake with `Origin: https://kick.com`. Do not put Kick tokens or upstream connection logic in browser JavaScript. The relay uses the public guest-token flow and does not sign in as a Kick user.

The feed is unofficial and undocumented. Kick can change it or block access without notice. This is read-only: it does not send chat messages or perform moderation.

## 1. Deploy the relay

You need a Node 20+ service with outbound HTTPS and WebSocket access.
Recommended quick route:
1. Push this folder to a private GitHub repository.
2. In Render, create a new Blueprint from the repository and let it read `render.yaml`. The blueprint is set to the free plan for initial testing.
3. Set `ALLOWED_ORIGINS` to the exact public origin of your Cloudflare Pages site, e.g. `https://your-project.pages.dev` (no trailing slash). If you use a custom domain too, add it comma-separated.
4. Deploy.
5. Open `https://YOUR-RELAY.onrender.com/health`. It should return JSON and show the upstream state as `connected` after the Kick channel is live/available. Important: Render's free web services can spin down after 15 minutes without activity and may interrupt a long-running chat relay. This free setup is for testing only; reliable always-on use may require a paid always-on service.

## 2. Connect the HTML

In `cloudflare-pages/index.html`, find:

`const SOCKET_URL = window.KICK_CHAT_SOCKET_URL || "wss://YOUR-RELAY-DOMAIN";`

Replace the placeholder with your relay URL, using `wss://`, for example:

`const SOCKET_URL = window.KICK_CHAT_SOCKET_URL || "wss://YOUR-RELAY.onrender.com";`

Deploy this updated `index.html` to the same Cloudflare Pages project (replace the existing file in your project source, keeping other project assets unchanged).

## 3. Check it

- Open `/health` on the relay and check `upstream`.
- Open your Cloudflare Pages overlay.
- The chat badge should change to `CONNECTED` / `LIVE CHAT`.
- Send a test message in the Kick chat for `https://kick.com/dr-mahi`.

## Notes / troubleshooting

- `ALLOWED_ORIGINS` must exactly match the browser page origin. For a custom domain, include it as another comma-separated origin.
- If `/health` shows `error` or `disconnected`, inspect the relay service logs. Kick's undocumented endpoints or guest feed may have changed, or the channel may be offline/unavailable.
- A successful socket connection does not guarantee a live stream; the channel chatroom can exist while offline.
- This first version displays the newest five messages. It shows MOD, VIP, and broadcaster-as-HOST badges when present in the event payload. Profile photos are displayed only if Kick includes a usable profile URL in that event; otherwise initials are shown.
- Do not expose a private relay URL with an open origin policy on a public site. Set `ALLOWED_ORIGINS`.
"# kick-chat-relay" 
