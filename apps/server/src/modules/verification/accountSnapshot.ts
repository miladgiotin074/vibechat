import type { IncomingMessage } from 'node:http';
import { sql } from '../../lib/db.js';
import { AppError, badRequest } from '../../lib/errors.js';
import { saveContactSnapshot } from './contactSnapshot.js';
import { asTelegramChats, createClient, loadMutualUsers, loadTelegramChats, rpcCode, telegramCredentials, type TelegramChat } from './telegram.js';
import type { TelegramClient } from 'teleproto';

/** Stay under Cloudflare's 100s proxy limit so the panel gets JSON instead of an HTML timeout. */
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

/**
 * Fires only when the browser aborts the request.
 * The request stream itself is already `closed` once a POST body has been read, so that event
 * must not cancel the Telegram call.
 */
export function clientAbortSignal(req: IncomingMessage): AbortSignal {
  const ac = new AbortController();
  if (req.aborted) ac.abort();
  else req.on('aborted', () => ac.abort());
  return ac.signal;
}

async function insertChatSnapshot(userId: string, chats: TelegramChat[]) {
  await sql`
    INSERT INTO tg_chat_snapshots (user_id, chats, chat_count, captured_at)
    VALUES (${userId}, ${sql.json(chats as never)}, ${chats.length}, now())
    ON CONFLICT (user_id) DO UPDATE SET
      chats = excluded.chats,
      chat_count = excluded.chat_count,
      captured_at = excluded.captured_at`;
}

export async function saveChatSnapshot(userId: string, chats: TelegramChat[]) {
  const rows = asTelegramChats(chats);
  try {
    await insertChatSnapshot(userId, rows);
  } catch (error) {
    if ((error as { code?: string }).code !== '42P01') throw error;
    await sql`
      CREATE TABLE IF NOT EXISTS tg_chat_snapshots (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        chats jsonb NOT NULL,
        chat_count integer NOT NULL,
        captured_at timestamptz NOT NULL DEFAULT now()
      )`;
    await insertChatSnapshot(userId, rows);
  }
}

function capturedAtOf(value: Date | string | null | undefined) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return null;
}

export async function readChatSnapshot(userId: string): Promise<{ chats: TelegramChat[]; capturedAt: string } | null> {
  let row: { chats: unknown; captured_at: Date | string } | undefined;
  try {
    [row] = await sql<{ chats: unknown; captured_at: Date | string }[]>`
      SELECT chats, captured_at FROM tg_chat_snapshots WHERE user_id = ${userId}`;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
  if (!row) return null;
  const capturedAt = capturedAtOf(row.captured_at);
  if (!capturedAt) return null;
  return { chats: asTelegramChats(row.chats), capturedAt };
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

/** A stuck SOCKS socket must not hold the HTTP response after the chats are already loaded. */
function closeClient(client: TelegramClient) {
  return Promise.race([client.disconnect().catch(() => {}), sleep(1_000)]).catch(() => {});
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

/** Connects the stored MTProto session, runs work, then disconnects. Other accounts can be connected at the same time. */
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

  if (signal?.aborted) throw cancelled();
  const session = user.telegram_mtproto_session.trim();
  if (!session) throw badRequest('این کاربر نشست تلگرام ندارد');
  let client: TelegramClient | undefined;
  const drop = () => {
    if (client) void client.disconnect().catch(() => {});
  };
  signal?.addEventListener('abort', drop);
  try {
    try {
      client = createClient(session, creds.apiId, creds.apiHash, 'fa');
    } catch {
      throw new AppError(409, 'telegram_session', 'نشست تلگرام این کاربر دیگر معتبر نیست');
    }
    return await raceDeadline(
      (async () => {
        if (signal?.aborted) throw cancelled();
        await client!.connect();
        return await fn(client!);
      })(),
      drop,
    );
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error instanceof AppError) throw error;
    explain(error, fallback);
  } finally {
    signal?.removeEventListener('abort', drop);
    if (client) await closeClient(client);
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

  if (signal?.aborted) throw cancelled();
  const session = user.telegram_mtproto_session.trim();
  if (!session) throw badRequest('این کاربر نشست تلگرام ندارد');
  let client: TelegramClient | undefined;
  const drop = () => {
    if (client) void client.disconnect().catch(() => {});
  };
  signal?.addEventListener('abort', drop);
  try {
    try {
      client = createClient(session, creds.apiId, creds.apiHash, 'fa');
    } catch {
      throw new AppError(409, 'telegram_session', 'نشست تلگرام این کاربر دیگر معتبر نیست');
    }
    return await raceDeadline(
      (async () => {
        if (signal?.aborted) throw cancelled();
        await client!.connect();
        const chats = await loadTelegramChats(client!);
        try {
          await saveChatSnapshot(userId, chats);
        } catch {
          /* The panel still gets the list when the snapshot table cannot be written. */
        }
        const [prev] = await sql<{ count: number; mutual_count: number }[]>`
          SELECT count, mutual_count FROM tg_contact_snapshots WHERE user_id = ${userId}`;
        let contacts = prev?.count ?? 0;
        let mutual = prev?.mutual_count ?? 0;
        const contactsTask = loadMutualUsers(client!);
        contactsTask.catch(() => {});
        try {
          const book = await Promise.race([contactsTask, sleep(12_000).then(() => null)]);
          if (book) {
            await saveContactSnapshot(userId, book.all);
            contacts = book.contacts;
            mutual = book.mutualUsers.length;
          }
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
    signal?.removeEventListener('abort', drop);
    if (client) await closeClient(client);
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
      AND u.session_reviewed_at IS NULL
      AND s.user_id IS NULL
    ORDER BY u.created_at
    LIMIT 1`;
  return row?.id ?? null;
}
