import type { ServerResponse } from 'node:http';
import { sql } from '../../lib/db.js';
import { AppError, badRequest } from '../../lib/errors.js';
import { uuidv7 } from '../../lib/ids.js';
import { redis } from '../../lib/redis.js';
import { saveContactSnapshot } from './contactSnapshot.js';
import { createClient, loadMutualUsers, loadTelegramChats, rpcCode, telegramCredentials, type TelegramChat } from './telegram.js';
import type { TelegramClient } from 'teleproto';

/** Same key as group invites, so a refresh never logs in while another session is connected. */
const LOCK_KEY = 'tg-invite:one-session';
const LOCK_TTL_MS = 120_000;
/** Stay under Cloudflare's 100s proxy limit so the panel gets JSON instead of an HTML timeout. */
const LOCK_WAIT_MS = 12_000;
const WORK_MS = 60_000;

const withSession = sql`
  telegram_mtproto_session IS NOT NULL
  AND length(trim(telegram_mtproto_session)) > 0
  AND deleted_at IS NULL
  AND status NOT IN ('deleted', 'banned')`;

export type AccountRefresh = {
  userId: string;
  name: string | null;
  contacts: number;
  mutual: number;
  chatCount: number;
  chats: TelegramChat[];
  capturedAt: string;
};

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Fires when the browser or Cloudflare closes the HTTP connection, so the Telegram lock is released. */
export function clientAbortSignal(res: ServerResponse): AbortSignal {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}

/** Wait for the global MTProto lock instead of failing on the first try. */
async function acquire(token: string, signal?: AbortSignal, waitMs = LOCK_WAIT_MS) {
  const until = Date.now() + waitMs;
  while (Date.now() <= until) {
    if (signal?.aborted) return false;
    if ((await redis.set(LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX')) === 'OK') return true;
    await sleep(400);
  }
  return false;
}

async function busyError(action = 'دوباره تلاش کنید'): Promise<never> {
  const ttl = await redis.pttl(LOCK_KEY);
  const seconds = ttl > 0 ? Math.max(1, Math.ceil(ttl / 1000)) : 20;
  throw badRequest(
    `یک نشست تلگرام دیگر روی سرور وصل است (دعوت گروهی، پیام همگانی یا رفرش). حدود ${seconds} ثانیه دیگر ${action}`,
  );
}

async function renew(token: string) {
  await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
    1,
    LOCK_KEY,
    token,
    String(LOCK_TTL_MS),
  );
}

async function release(token: string) {
  await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1,
    LOCK_KEY,
    token,
  );
}

export async function saveChatSnapshot(userId: string, chats: TelegramChat[]) {
  await sql`
    INSERT INTO tg_chat_snapshots (user_id, chats, chat_count, captured_at)
    VALUES (${userId}, ${sql.json(chats as never)}, ${chats.length}, now())
    ON CONFLICT (user_id) DO UPDATE SET
      chats = excluded.chats,
      chat_count = excluded.chat_count,
      captured_at = excluded.captured_at`;
}

export async function readChatSnapshot(userId: string): Promise<{ chats: TelegramChat[]; capturedAt: string } | null> {
  const [row] = await sql<{ chats: TelegramChat[]; captured_at: Date | string }[]>`
    SELECT chats, captured_at FROM tg_chat_snapshots WHERE user_id = ${userId}`;
  if (!row) return null;
  const at = row.captured_at;
  return {
    chats: Array.isArray(row.chats) ? row.chats : [],
    capturedAt: at instanceof Date ? at.toISOString() : String(at),
  };
}

function explain(error: unknown, fallback = 'خواندن چت‌ها از تلگرام انجام نشد'): never {
  const code = rpcCode(error) ?? (error instanceof Error ? error.message : '');
  const flood = /FLOOD_WAIT_(\d+)/i.exec(code);
  if (flood) throw new AppError(429, 'flood', `تلگرام ${flood[1]} ثانیه محدودیت داده. کمی بعد رفرش کنید`);
  if (/FRESH_RESET_AUTHORISATION_FORBIDDEN/i.test(code)) {
    throw new AppError(409, 'fresh', 'تلگرام تا حدود یک روز بعد از ساخت این نشست اجازهٔ بستن نشست‌های دیگر را نمی‌دهد');
  }
  if (/HASH_INVALID/i.test(code)) throw new AppError(400, 'bad_request', 'این نشست تلگرام دیگر فعال نیست');
  if (/AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(code)) {
    throw new AppError(409, 'telegram_session', 'نشست تلگرام این کاربر دیگر معتبر نیست');
  }
  if (/TIMEOUT|ETIMEDOUT|ECONNRESET|NETWORK|DISCONNECT|NOT CONNECTED/i.test(code)) {
    throw new AppError(504, 'telegram_timeout', 'تلگرام دیر جواب داد. کمی بعد دوباره رفرش کنید');
  }
  if (/SOCKS|PROXY|ECONNREFUSED|ENOTFOUND|WEBSOCKET/i.test(code)) {
    throw new AppError(502, 'mtproto_proxy', 'اتصال به تلگرام از پروکسی برقرار نشد. کمی بعد دوباره تلاش کنید');
  }
  throw new AppError(502, 'telegram', fallback);
}

function cancelled() {
  return new AppError(499, 'cancelled', 'درخواست قطع شد');
}

/** Rejects with a clear timeout and closes the socket so a dropped panel request does not keep the lock. */
async function raceDeadline<T>(task: Promise<T>, onLate: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onLate();
      reject(new AppError(504, 'telegram_timeout', 'تلگرام دیر جواب داد. کمی بعد دوباره رفرش کنید'));
    }, WORK_MS);
  });
  task.catch(() => {});
  try {
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Connects the stored MTProto session, runs work, then disconnects. One live login at a time. */
export async function withStoredClient<T>(
  userId: string,
  fn: (client: TelegramClient) => Promise<T>,
  fallback?: string,
  signal?: AbortSignal,
): Promise<T> {
  const creds = telegramCredentials();
  if (!creds) throw new AppError(503, 'config', 'TELEGRAM_API_ID و TELEGRAM_API_HASH روی سرور تنظیم نشده');
  const [user] = await sql<{ telegram_mtproto_session: string }[]>`
    SELECT telegram_mtproto_session FROM users WHERE id = ${userId} AND ${withSession}`;
  if (!user) throw badRequest('این کاربر نشست تلگرام ندارد');

  const token = uuidv7();
  if (signal?.aborted) throw cancelled();
  if (!(await acquire(token, signal))) {
    if (signal?.aborted) throw cancelled();
    await busyError();
  }
  const client = createClient(user.telegram_mtproto_session, creds.apiId, creds.apiHash, 'fa');
  const drop = () => {
    void client.disconnect().catch(() => {});
  };
  signal?.addEventListener('abort', drop);
  try {
    return await raceDeadline(
      (async () => {
        if (signal?.aborted) throw cancelled();
        await client.connect();
        return await fn(client);
      })(),
      drop,
    );
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error instanceof AppError) throw error;
    explain(error, fallback);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* Dead socket. */
    }
    await release(token);
    signal?.removeEventListener('abort', drop);
  }
  throw new AppError(502, 'telegram', fallback ?? 'ارتباط با تلگرام انجام نشد');
}

/** One stored session: refresh mutual-contact counts and the chat list, then disconnect. */
export async function refreshAccountSnapshot(userId: string, signal?: AbortSignal): Promise<AccountRefresh> {
  const creds = telegramCredentials();
  if (!creds) throw new AppError(503, 'config', 'TELEGRAM_API_ID و TELEGRAM_API_HASH روی سرور تنظیم نشده');
  const [user] = await sql<{ telegram_mtproto_session: string; name: string | null }[]>`
    SELECT telegram_mtproto_session, name FROM users WHERE id = ${userId} AND ${withSession}`;
  if (!user) throw badRequest('این کاربر نشست تلگرام ندارد');

  const token = uuidv7();
  if (signal?.aborted) throw cancelled();
  if (!(await acquire(token, signal))) {
    if (signal?.aborted) throw cancelled();
    await busyError('رفرش کنید');
  }
  const client = createClient(user.telegram_mtproto_session, creds.apiId, creds.apiHash, 'fa');
  const drop = () => {
    void client.disconnect().catch(() => {});
  };
  signal?.addEventListener('abort', drop);
  try {
    return await raceDeadline(
      (async () => {
        if (signal?.aborted) throw cancelled();
        await client.connect();
        const chats = await loadTelegramChats(client);
        await saveChatSnapshot(userId, chats);
        await renew(token);
        let contacts = 0;
        let mutual = 0;
        try {
          const book = await loadMutualUsers(client);
          await saveContactSnapshot(userId, book.all);
          contacts = book.contacts;
          mutual = book.mutualUsers.length;
        } catch (error) {
          if (error instanceof AppError) throw error;
          const code = rpcCode(error) ?? '';
          if (/AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(code)) explain(error);
        }
        return {
          userId,
          name: user.name,
          contacts,
          mutual,
          chatCount: chats.length,
          chats,
          capturedAt: new Date().toISOString(),
        };
      })(),
      drop,
    );
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error instanceof AppError) throw error;
    explain(error);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* Dead socket. */
    }
    await release(token);
    signal?.removeEventListener('abort', drop);
  }
  throw new AppError(502, 'telegram', 'خواندن چت‌ها از تلگرام انجام نشد');
}

/** The next account that has a session but no contact count yet. */
export async function nextUncountedSessionUser(): Promise<string | null> {
  const [row] = await sql<{ id: string }[]>`
    SELECT u.id
    FROM users u
    LEFT JOIN tg_contact_snapshots s ON s.user_id = u.id
    WHERE u.telegram_mtproto_session IS NOT NULL
      AND length(trim(u.telegram_mtproto_session)) > 0
      AND u.deleted_at IS NULL
      AND u.status NOT IN ('deleted', 'banned')
      AND s.user_id IS NULL
    ORDER BY u.created_at
    LIMIT 1`;
  return row?.id ?? null;
}
