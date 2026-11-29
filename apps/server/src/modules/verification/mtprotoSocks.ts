import net from 'node:net';
import { SocksTransport } from 'teleproto';
import { env } from '../../config.js';

const SOCKS_USER = 'mtproto';

function workerHosts() {
  return env.TELEGRAM_MTPROTO_CF_WORKER.split(',')
    .map((host) => host.trim().replace(/^https?:\/\//i, '').replace(/\/$/, ''))
    .filter(Boolean);
}

let nextHost = 0;
let bridge: 'off' | 'starting' | 'up' | 'shared' = 'off';

function workerUrl() {
  const hosts = workerHosts();
  const host = hosts[nextHost++ % hosts.length];
  if (!host) return null;
  const url = new URL(`wss://${host}/socks`);
  const token = env.TELEGRAM_MTPROTO_CF_WORKER_TOKEN.trim();
  if (token) url.searchParams.set('token', token);
  return url.toString();
}

function asBuffer(data: unknown) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data);
  return Buffer.alloc(0);
}

/** One local SOCKS5 accept becomes one WebSocket. The Worker is the SOCKS5 server. */
function bridgeSocket(socket: net.Socket) {
  socket.setNoDelay(true);
  const target = workerUrl();
  if (!target) {
    socket.destroy();
    return;
  }
  const ws = new WebSocket(target);
  ws.binaryType = 'arraybuffer';
  const pending: Buffer[] = [];
  let open = false;
  let closed = false;

  const shutdown = () => {
    if (closed) return;
    closed = true;
    socket.destroy();
    try {
      ws.close();
    } catch {
      /* closed */
    }
  };

  socket.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const copy = Buffer.from(buf);
    const view = new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength);
    if (open) ws.send(view);
    else pending.push(copy);
  });
  socket.on('close', shutdown);
  socket.on('error', shutdown);

  ws.addEventListener('open', () => {
    open = true;
    for (const chunk of pending) ws.send(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    pending.length = 0;
  });
  ws.addEventListener('message', (event) => {
    if (closed) return;
    const buf = asBuffer(event.data);
    if (buf.length) socket.write(buf);
  });
  ws.addEventListener('close', shutdown);
  ws.addEventListener('error', shutdown);
}

function ensureBridge() {
  if (bridge !== 'off' || !workerHosts().length) return;
  bridge = 'starting';
  const server = net.createServer(bridgeSocket);
  server.on('error', (error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      bridge = 'shared';
      return;
    }
    console.error('mtproto socks bridge failed:', error.message);
    bridge = 'off';
  });
  server.on('listening', () => {
    bridge = 'up';
  });
  server.listen(env.TELEGRAM_MTPROTO_SOCKS_PORT, '127.0.0.1');
}

if (workerHosts().length) ensureBridge();

/** SOCKS5 for every MTProto client. Unset when no Worker hostname is configured. Bot API is untouched. */
export function mtprotoSocksTransport(): SocksTransport | undefined {
  if (!workerHosts().length) return undefined;
  ensureBridge();
  const token = env.TELEGRAM_MTPROTO_CF_WORKER_TOKEN.trim();
  return new SocksTransport({
    host: '127.0.0.1',
    port: env.TELEGRAM_MTPROTO_SOCKS_PORT,
    version: 5,
    timeout: 20,
    ...(token ? { username: SOCKS_USER, password: token } : {}),
  });
}
