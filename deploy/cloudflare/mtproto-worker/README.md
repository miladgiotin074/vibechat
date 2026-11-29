# SOCKS5 proxy for MTProto

Paste `src/worker.js` into a Worker you create in the Cloudflare dashboard. Deploy it. No variables and no secret.

Then run the usual installer. It asks for the Worker address (`name.account.workers.dev`) on every install and every update. Enter keeps the saved address.

```bash
curl -fsSL https://raw.githubusercontent.com/miladgiotin074/vibechat/main/deploy/install.sh | bash
```

VibeChat sets teleproto `SocksTransport` on every MTProto client (phone login, group invites, chat/contact refresh, broadcasts). The Bot API never uses this Worker.

The API listens on `127.0.0.1:18080` and forwards each SOCKS5 connection to `wss://<worker>/socks`. The Worker dials Telegram with a raw TCP socket. Only Telegram destinations are allowed (port 80, 443, or 5222).

A new MTProto connection uses a new Cloudflare edge IP. Flood waits tied to the Telegram account still apply. Outbound TCP needs a Workers plan that allows `cloudflare:sockets`.
