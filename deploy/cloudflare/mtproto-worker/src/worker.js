/**
 * Paste this whole file into a Cloudflare dashboard Worker and press Deploy.
 * No variables and no secrets. Give the workers.dev address to the VibeChat installer.
 *
 * SOCKS5 (RFC 1928). VibeChat opens wss://<worker>/socks and speaks SOCKS5 on it.
 * This Worker dials the CONNECT target with raw TCP (not TLS). Only Telegram
 * destinations are allowed. The Bot API never comes here.
 */
import { connect } from 'cloudflare:sockets';

const TELEGRAM_PORTS = new Set([80, 443, 5222]);

function isTelegramIp(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.some((n) => n > 255)) return false;
  const [a, b, c] = parts;
  if (a === 149 && b === 154 && c >= 160 && c <= 175) return true;
  if (a === 91 && (b === 108 || b === 105)) return true;
  return false;
}

function allowedTarget(host, port) {
  if (!TELEGRAM_PORTS.has(port)) return false;
  const name = host.trim().toLowerCase();
  if (isTelegramIp(name)) return true;
  return name === 'web.telegram.org' || name.endsWith('.web.telegram.org') || name.endsWith('.telegram.org');
}

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array();
}

function socksStream(ws) {
  const chunks = [];
  let queued = 0;
  let closed = false;
  /** @type {{ n: number, resolve: (b: Uint8Array) => void, reject: (e: Error) => void }[]} */
  const waiters = [];
  /** @type {(chunk: Uint8Array) => void} */
  let onRelay = () => {};
  let relaying = false;

  const pump = () => {
    while (waiters.length && (queued >= waiters[0].n || closed)) {
      const waiter = waiters.shift();
      if (!waiter) break;
      if (closed && queued < waiter.n) {
        waiter.reject(new Error('socks closed'));
        continue;
      }
      const out = new Uint8Array(waiter.n);
      let filled = 0;
      while (filled < waiter.n) {
        const head = chunks[0];
        const take = Math.min(head.length, waiter.n - filled);
        out.set(head.subarray(0, take), filled);
        filled += take;
        if (take === head.length) chunks.shift();
        else chunks[0] = head.subarray(take);
        queued -= take;
      }
      waiter.resolve(out);
    }
  };

  ws.addEventListener('message', (event) => {
    const chunk = asBytes(event.data);
    if (!chunk.length) return;
    if (relaying) {
      onRelay(chunk);
      return;
    }
    chunks.push(chunk);
    queued += chunk.length;
    pump();
  });
  ws.addEventListener('close', () => {
    closed = true;
    pump();
  });
  ws.addEventListener('error', () => {
    closed = true;
    pump();
  });

  return {
    read(n) {
      if (n === 0) return Promise.resolve(new Uint8Array());
      return new Promise((resolve, reject) => {
        waiters.push({ n, resolve, reject });
        pump();
      });
    },
    drain() {
      const out = new Uint8Array(queued);
      let filled = 0;
      while (chunks.length) {
        const head = chunks.shift();
        if (!head) break;
        out.set(head, filled);
        filled += head.length;
      }
      queued = 0;
      return out;
    },
    startRelay(handler) {
      relaying = true;
      onRelay = handler;
    },
  };
}

function send(ws, bytes) {
  ws.send(bytes);
}

function connectReply(code) {
  return new Uint8Array([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

async function readConnect(stream) {
  const head = await stream.read(4);
  if (head[0] !== 0x05 || head[1] !== 0x01) throw new Error('connect only');
  let host = '';
  if (head[3] === 0x01) {
    host = [...(await stream.read(4))].join('.');
  } else if (head[3] === 0x03) {
    const len = (await stream.read(1))[0];
    host = new TextDecoder().decode(await stream.read(len));
  } else {
    throw new Error('address type');
  }
  const portBytes = await stream.read(2);
  return { host, port: (portBytes[0] << 8) | portBytes[1] };
}

async function handshake(ws, stream, token) {
  const ver = await stream.read(1);
  const nmethods = (await stream.read(1))[0];
  const methods = await stream.read(nmethods);
  if (ver[0] !== 0x05) throw new Error('not socks5');

  if (token) {
    if (![...methods].includes(0x02)) {
      send(ws, new Uint8Array([0x05, 0xff]));
      throw new Error('auth required');
    }
    send(ws, new Uint8Array([0x05, 0x02]));
    const authVer = (await stream.read(1))[0];
    const ulen = (await stream.read(1))[0];
    await stream.read(ulen);
    const plen = (await stream.read(1))[0];
    const pass = new TextDecoder().decode(await stream.read(plen));
    if (authVer !== 0x01 || pass !== token) {
      send(ws, new Uint8Array([0x01, 0x01]));
      throw new Error('bad auth');
    }
    send(ws, new Uint8Array([0x01, 0x00]));
  } else {
    send(ws, new Uint8Array([0x05, 0x00]));
  }

  return readConnect(stream);
}

function pipeTcp(socket, ws) {
  let chain = Promise.resolve();
  const writer = socket.writable.getWriter();
  const write = (chunk) => {
    const bytes = chunk instanceof Uint8Array ? chunk : asBytes(chunk);
    chain = chain.then(() => writer.write(bytes)).catch(() => close());
  };
  const close = () => {
    try { socket.close(); } catch { /* closed */ }
    try { ws.close(); } catch { /* closed */ }
  };
  return { write, close };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/socks') return new Response('Not found', { status: 404 });
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const token = env.AUTH_TOKEN || '';
    if (token && url.searchParams.get('token') !== token) return new Response('Forbidden', { status: 403 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.binaryType = 'arraybuffer';

    void (async () => {
      const stream = socksStream(server);
      let established = false;
      try {
        const { host, port } = await handshake(server, stream, token);
        if (!allowedTarget(host, port)) {
          send(server, connectReply(0x02));
          server.close();
          return;
        }
        const socket = connect({ hostname: host, port }, { secureTransport: 'off' });
        if (socket.opened) await socket.opened;
        const rest = stream.drain();
        const pipe = pipeTcp(socket, server);
        stream.startRelay((chunk) => pipe.write(chunk));
        send(server, connectReply(0x00));
        established = true;
        if (rest.length) pipe.write(rest);

        const reader = socket.readable.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) server.send(value.slice());
          }
        } finally {
          pipe.close();
        }
      } catch {
        if (!established) {
          try { send(server, connectReply(0x05)); } catch { /* closed */ }
        }
        try { server.close(); } catch { /* closed */ }
      }
    })();

    return new Response(null, { status: 101, webSocket: client });
  },
};
