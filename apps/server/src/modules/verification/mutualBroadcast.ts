import { Api, TelegramClient } from 'teleproto';
import { sql } from '../../lib/db.js';
import { uuidv7 } from '../../lib/ids.js';
import { enqueueMutualBroadcast } from '../../lib/queue.js';
import { isRecentlyOnline } from './groupInvite.js';
import { createClient, loadMutualUsers, rpcCode, telegramCredentials } from './telegram.js';

const STALE_AFTER = sql`interval '3 minutes'`;
const DELAY_MS = 4_000;

const SKIP = new Set([
  'USER_PRIVACY_RESTRICTED',
  'USER_IS_BLOCKED',
  'YOU_BLOCKED_USER',
  'USER_BOT',
  'INPUT_USER_DEACTIVATED',
  'USER_DEACTIVATED',
  'USER_ID_INVALID',
  'PEER_ID_INVALID',
  'CHAT_WRITE_FORBIDDEN',
  'USER_NOT_MUTUAL_CONTACT',
]);

type Outcome = 'sent' | 'skipped' | 'failed';
type Halt = { kind: 'flood'; seconds: number } | { kind: 'stop'; code: string };

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function floodWaitSeconds(error: unknown): number | null {
  if (error && typeof error === 'object' && 'seconds' in error) {
    const seconds = (error as { seconds?: unknown }).seconds;
    if (typeof seconds === 'number' && seconds > 0) return Math.min(Math.ceil(seconds), 3600);
  }
  const code = rpcCode(error) ?? '';
  const match = /FLOOD_WAIT[_ ](\d+)/i.exec(code) ?? /wait of (\d+) seconds/i.exec(code);
  return match ? Math.min(parseInt(match[1]!, 10), 3600) : null;
}

function haltOf(error: unknown): Halt | null {
  const wait = floodWaitSeconds(error);
  if (wait != null) return { kind: 'flood', seconds: wait };
  const code = (rpcCode(error) ?? '').replace(/\(.*\)/, '').trim();
  if (/AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(code)) {
    return { kind: 'stop', code: 'AUTH_KEY_UNREGISTERED' };
  }
  if (code === 'PEER_FLOOD') return { kind: 'flood', seconds: 30 * 60 };
  return null;
}

/** Higher = fresher. Online first, then Telegram «recently», then exact last-seen. */
function lastSeenRank(user: Api.User): number {
  const status = user.status;
  if (status instanceof Api.UserStatusOnline) return Number.MAX_SAFE_INTEGER;
  if (status instanceof Api.UserStatusRecently) return Number.MAX_SAFE_INTEGER - 1;
  if (status instanceof Api.UserStatusOffline) {
    const was = Number(status.wasOnline);
    return Number.isFinite(was) && was > 0 ? was : 0;
  }
  return 0;
}

function byFreshest(a: Api.User, b: Api.User) {
  return lastSeenRank(b) - lastSeenRank(a);
}

function displayName(user: Api.User) {
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  return name || (user.username ? `@${user.username}` : user.id.toString());
}

async function live(id: string, token: string) {
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM tg_mutual_broadcasts WHERE id = ${id} AND claim = ${token} AND status = 'running'`;
  return !!row;
}

async function sleepWhileRunning(ms: number, id: string, token: string) {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(left, 2_000);
    await sleep(slice);
    left -= slice;
    if (!(await live(id, token))) return false;
  }
  return true;
}

async function touch(id: string, token: string, total?: number) {
  const [row] = await sql<{ id: string }[]>`
    UPDATE tg_mutual_broadcasts b
    SET heartbeat = now(),
        total = coalesce(${total ?? null}, b.total),
        sent = (SELECT count(*)::int FROM tg_mutual_broadcast_targets t WHERE t.broadcast_id = b.id AND t.outcome = 'sent'),
        skipped = (SELECT count(*)::int FROM tg_mutual_broadcast_targets t WHERE t.broadcast_id = b.id AND t.outcome = 'skipped'),
        failed = (SELECT count(*)::int FROM tg_mutual_broadcast_targets t WHERE t.broadcast_id = b.id AND t.outcome = 'failed')
    WHERE b.id = ${id} AND b.claim = ${token}
    RETURNING b.id`;
  return !!row;
}

async function settle(id: string, token: string, status: 'done' | 'failed', error: string | null) {
  await sql`
    UPDATE tg_mutual_broadcasts
    SET status = ${status}, error = ${error}, finished_at = now(), claim = null, heartbeat = now()
    WHERE id = ${id} AND claim = ${token}`;
}

async function record(id: string, rows: { tgId: string; name?: string; outcome: Outcome; detail?: string }[]) {
  if (!rows.length) return;
  await sql`
    INSERT INTO tg_mutual_broadcast_targets ${sql(
      rows.map((r) => ({
        broadcast_id: id,
        tg_id: r.tgId,
        name: r.name ?? null,
        outcome: r.outcome,
        detail: r.detail ?? null,
      })),
      'broadcast_id',
      'tg_id',
      'name',
      'outcome',
      'detail',
    )}
    ON CONFLICT (broadcast_id, tg_id) DO NOTHING`;
}

/** Old runs marked the flood victim as failed; clear those so resume can retry them. */
async function clearRetryableFailures(id: string) {
  await sql`
    DELETE FROM tg_mutual_broadcast_targets
    WHERE broadcast_id = ${id}
      AND outcome = 'failed'
      AND (
        detail = 'FLOOD'
        OR detail = 'PEER_FLOOD'
        OR detail LIKE 'FLOOD_WAIT%'
      )`;
}

async function pauseForLimit(id: string, token: string, seconds: number) {
  const wait = Math.min(Math.max(seconds, 5), 3600);
  const notBefore = new Date(Date.now() + (wait + 1) * 1000);
  const note = `محدودیت تلگرام (${wait} ثانیه). ارسال بعد از رفع محدودیت ادامه می‌یابد`;
  const [row] = await sql<{ id: string }[]>`
    UPDATE tg_mutual_broadcasts
    SET status = 'queued', claim = null, heartbeat = now(), not_before = ${notBefore}, error = ${note}
    WHERE id = ${id} AND claim = ${token}
    RETURNING id`;
  if (row) await enqueueMutualBroadcast(id, (wait + 1) * 1000);
}

async function saveSession(client: TelegramClient, userId: string, previous: string) {
  try {
    const saved = String(client.session.save() ?? '');
    if (saved && saved !== previous) {
      await sql`UPDATE users SET telegram_mtproto_session = ${saved} WHERE id = ${userId}`;
    }
  } catch {
    /* Session string is an optimization; delivery results are already stored. */
  }
}

export async function startMutualBroadcast(userId: string, body: string, createdBy: string, includeNonMutual = false) {
  const text = body.trim();
  const [busy] = await sql<{ id: string }[]>`
    SELECT id FROM tg_mutual_broadcasts WHERE user_id = ${userId} AND status IN ('queued', 'running') LIMIT 1`;
  if (busy) return { id: busy.id, already: true as const };
  const id = uuidv7();
  await sql`
    INSERT INTO tg_mutual_broadcasts (id, user_id, body, status, include_non_mutual, created_by)
    VALUES (${id}, ${userId}, ${text}, 'queued', ${includeNonMutual}, ${createdBy})`;
  await enqueueMutualBroadcast(id);
  return { id, already: false as const };
}

export async function stopMutualBroadcast(id: string, userId: string) {
  const [row] = await sql<{ id: string }[]>`
    UPDATE tg_mutual_broadcasts
    SET status = 'failed', error = 'به درخواست شما متوقف شد', claim = null, finished_at = now(), heartbeat = now()
    WHERE id = ${id} AND user_id = ${userId} AND status IN ('queued', 'running')
    RETURNING id`;
  return !!row;
}

export async function listMutualBroadcasts(userId: string) {
  return sql`
    SELECT id, body, status, include_non_mutual, sent, skipped, failed, total, error, created_at, started_at, finished_at
    FROM tg_mutual_broadcasts
    WHERE user_id = ${userId}
    ORDER BY created_at DESC
    LIMIT 20`;
}

export async function requeueStaleBroadcasts() {
  const rows = await sql<{ id: string }[]>`
    UPDATE tg_mutual_broadcasts
    SET status = 'queued', claim = null, not_before = null, heartbeat = now()
    WHERE status = 'running'
      AND (heartbeat IS NULL OR heartbeat < now() - ${STALE_AFTER})
    RETURNING id`;
  for (const row of rows) await enqueueMutualBroadcast(row.id);
  return rows.length;
}

export async function processMutualBroadcast(id: string): Promise<void> {
  const token = uuidv7();
  const claimed = await sql<{
    id: string;
    user_id: string;
    body: string;
    include_non_mutual: boolean;
  }[]>`
    UPDATE tg_mutual_broadcasts
    SET status = 'running', claim = ${token}, heartbeat = now(),
        started_at = coalesce(started_at, now()), not_before = null, error = null
    WHERE id = ${id}
      AND status = 'queued'
      AND (not_before IS NULL OR not_before <= now())
    RETURNING id, user_id, body, include_non_mutual`;
  const job = claimed[0];
  if (!job) return;

  await clearRetryableFailures(id);

  const [user] = await sql<{ telegram_mtproto_session: string | null }[]>`
    SELECT telegram_mtproto_session FROM users WHERE id = ${job.user_id}`;
  const session = user?.telegram_mtproto_session?.trim() ?? '';
  if (!session) {
    await settle(id, token, 'failed', 'این کاربر نشست تلگرام ندارد');
    return;
  }
  const creds = telegramCredentials();
  if (!creds) {
    await settle(id, token, 'failed', 'TELEGRAM_API_ID و TELEGRAM_API_HASH روی سرور تنظیم نشده');
    return;
  }

  const client = createClient(session, creds.apiId, creds.apiHash, 'fa');
  try {
    await client.connect();
    const me = await client.getMe();
    const book = await loadMutualUsers(client);
    const pool = job.include_non_mutual ? book.allUsers : book.mutualUsers;
    const mutualIds = new Set(book.mutualUsers.map((u) => u.id.toString()));
    if (!(await touch(id, token, pool.length))) return;

    const done = await sql<{ tg_id: string }[]>`
      SELECT tg_id::text AS tg_id FROM tg_mutual_broadcast_targets WHERE broadcast_id = ${id}`;
    const seen = new Set(done.map((row) => row.tg_id));
    const meId = me.id.toString();
    const stale: { tgId: string; name: string; outcome: Outcome; detail: string }[] = [];
    const recent: Api.User[] = [];
    for (const u of pool) {
      const tgId = u.id.toString();
      if (tgId === meId || seen.has(tgId) || u.bot || u.deleted) continue;
      if (!isRecentlyOnline(u)) {
        stale.push({ tgId, name: displayName(u), outcome: 'skipped', detail: 'LAST_SEEN' });
        continue;
      }
      recent.push(u);
    }
    // Recent mutuals first, then recent non-mutuals; freshest within each group.
    const pending = [
      ...recent.filter((u) => mutualIds.has(u.id.toString())).sort(byFreshest),
      ...recent.filter((u) => !mutualIds.has(u.id.toString())).sort(byFreshest),
    ];

    if (stale.length) {
      await record(id, stale);
      if (!(await touch(id, token))) return;
    }
    if (!pending.length) {
      await settle(id, token, 'done', null);
      return;
    }

    for (let i = 0; i < pending.length; i++) {
      const target = pending[i]!;
      const tgId = target.id.toString();
      const name = displayName(target);
      if (target.accessHash == null) {
        await record(id, [{ tgId, name, outcome: 'failed', detail: 'NO_ACCESS_HASH' }]);
        if (!(await touch(id, token))) return;
        continue;
      }
      const step = await sendOne(client, target, job.body);
      // Do not record flood victims — pause and retry them after the wait.
      if (step.halt?.kind === 'flood') {
        await pauseForLimit(id, token, step.halt.seconds);
        return;
      }
      await record(id, [{ tgId, name, outcome: step.outcome, detail: step.detail }]);
      if (!(await touch(id, token))) return;
      if (step.halt?.kind === 'stop') {
        await settle(id, token, 'failed', step.halt.code === 'AUTH_KEY_UNREGISTERED' ? 'نشست تلگرام دیگر معتبر نیست' : step.halt.code);
        return;
      }
      if (i < pending.length - 1 && !(await sleepWhileRunning(DELAY_MS, id, token))) return;
    }
    await settle(id, token, 'done', null);
  } catch (error) {
    const halt = haltOf(error);
    if (halt?.kind === 'flood') {
      await pauseForLimit(id, token, halt.seconds);
      return;
    }
    const code = halt?.kind === 'stop' ? halt.code : (rpcCode(error) ?? (error instanceof Error ? error.message : 'UNKNOWN'));
    await settle(id, token, 'failed', code === 'AUTH_KEY_UNREGISTERED' ? 'نشست تلگرام دیگر معتبر نیست' : String(code).slice(0, 500));
  } finally {
    await saveSession(client, job.user_id, session);
    try {
      await client.disconnect();
    } catch {
      /* Dead socket. */
    }
  }
}

async function sendOne(
  client: TelegramClient,
  user: Api.User,
  body: string,
): Promise<{ outcome: Outcome; detail?: string; halt?: Halt }> {
  try {
    const peer = new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash! });
    await client.sendMessage(peer, { message: body });
    return { outcome: 'sent' };
  } catch (error) {
    const halt = haltOf(error);
    if (halt) return { outcome: 'failed', detail: halt.kind === 'flood' ? 'FLOOD' : halt.code, halt };
    const code = (rpcCode(error) ?? 'UNKNOWN').slice(0, 200);
    const key = code.replace(/\(.*\)/, '').trim();
    return { outcome: SKIP.has(key) ? 'skipped' : 'failed', detail: code };
  }
}
