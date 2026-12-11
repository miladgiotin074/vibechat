import type { BigInteger } from 'big-integer';
import { Api, TelegramClient } from 'teleproto';
import { sql } from '../../lib/db.js';
import { uuidv7 } from '../../lib/ids.js';
import { enqueueInviteDrive } from '../../lib/queue.js';
import { redis } from '../../lib/redis.js';
import { createClient, loadMutualUsers, rpcCode, telegramCredentials } from './telegram.js';

const STALE_AFTER = sql`interval '3 minutes'`;
/**
 * How long one step may take before this account's turn is over. Not the waiting between batches,
 * which is deliberate — this is «connected but nothing is happening»: a login that hangs, a contact
 * list that never arrives, an invite that sits there. Three minutes and the next account goes.
 */
const STEP_LIMIT_MS = 3 * 60_000;

/** Thrown when a step runs past STEP_LIMIT_MS. */
class Stuck extends Error {
  constructor(readonly step: string) {
    super(`STUCK_${step}`);
  }
}

/** Runs one Telegram step with the turn's own time limit. */
async function step<T>(name: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Stuck(name)), STEP_LIMIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** Exact last-seen older than this is not «recently». A week or more is never invited. */
const RECENT_SECONDS = 3 * 24 * 60 * 60;

const STOP = new Set([
  'CHAT_ADMIN_REQUIRED',
  'CHAT_ADMIN_INVITE_REQUIRED',
  'CHANNEL_PRIVATE',
  'CHAT_WRITE_FORBIDDEN',
  'PEER_FLOOD',
  'INVITE_HASH_EXPIRED',
  'INVITE_HASH_INVALID',
  'INVITE_REQUEST_SENT',
  'CHANNELS_TOO_MUCH',
  'TARGET_NOT_GROUP',
  'CHANNEL_INVALID',
  'AUTH_KEY_UNREGISTERED',
]);

const SKIP = new Set([
  'USER_PRIVACY_RESTRICTED',
  'USER_NOT_MUTUAL_CONTACT',
  'USER_CHANNELS_TOO_MUCH',
  'USER_KICKED',
  'USER_BOT',
  'INPUT_USER_DEACTIVATED',
  'USER_DEACTIVATED',
  'USER_BLOCKED',
  'USER_ID_INVALID',
  'USER_BANNED_IN_CHANNEL',
  'CHAT_MEMBER_ADD_FAILED',
  'USER_ALREADY_PARTICIPANT',
  'USER_ALREADY_INVITED',
]);

const FA: Record<string, string> = {
  CHAT_ADMIN_REQUIRED: 'این اکانت در گروه ادمین نیست یا اجازهٔ افزودن عضو ندارد',
  CHAT_ADMIN_INVITE_REQUIRED: 'این اکانت اجازهٔ دعوت به گروه را ندارد',
  CHANNEL_PRIVATE: 'این اکانت به گروه دسترسی ندارد',
  CHAT_WRITE_FORBIDDEN: 'اکانت عضو گروه شد، ولی تلگرام هنوز اجازهٔ افزودن عضو نمی‌دهد',
  PEER_FLOOD: 'تلگرام دعوت از این اکانت را موقتاً محدود کرده است',
  INVITE_HASH_EXPIRED: 'لینک دعوت منقضی شده است',
  INVITE_HASH_INVALID: 'لینک دعوت معتبر نیست',
  INVITE_REQUEST_SENT: 'گروه تأیید عضویت می‌خواهد و این اکانت هنوز عضو نشده',
  CHANNELS_TOO_MUCH: 'این اکانت به سقف عضویت در کانال‌ها رسیده است',
  TARGET_NOT_GROUP: 'مقصد گروه یا کانال نیست',
  CHANNEL_INVALID: 'گروه پیدا نشد',
  AUTH_KEY_UNREGISTERED: 'نشست تلگرام دیگر معتبر نیست',
};

type Outcome = 'invited' | 'skipped' | 'failed';
type Row = { tgId: string; outcome: Outcome; detail?: string };
type Halt = { kind: 'flood'; seconds: number } | { kind: 'stop'; code: string };
type Target = { kind: 'channel'; channel: Api.InputChannel } | { kind: 'chat'; chatId: BigInteger };

/** Online now, last seen within 3 days, or Telegram's own «recently». Not «within a week» or older. */
export function isRecentlyOnline(user: Api.User, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const status = user.status;
  if (status instanceof Api.UserStatusOnline || status instanceof Api.UserStatusRecently) return true;
  if (status instanceof Api.UserStatusOffline) {
    const wasOnline = Number(status.wasOnline);
    return Number.isFinite(wasOnline) && wasOnline > 0 && nowSec - wasOnline <= RECENT_SECONDS;
  }
  return false;
}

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

function isSessionDead(error: unknown) {
  return /AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(rpcCode(error) ?? '');
}

function explainRpc(code: string) {
  const key = code.split(':')[0]?.trim() || code;
  return (FA[key] ?? key).slice(0, 500);
}

function joinFailure(code: string) {
  const key = code.split(':')[0]?.trim() || code;
  if (key === 'CHAT_WRITE_FORBIDDEN') return 'تلگرام اجازهٔ عضو شدن این اکانت در گروه را نداد';
  return explainRpc(code);
}

function haltOf(error: unknown): Halt | null {
  const wait = floodWaitSeconds(error);
  if (wait != null) return { kind: 'flood', seconds: wait };
  if (isSessionDead(error)) return { kind: 'stop', code: 'AUTH_KEY_UNREGISTERED' };
  const code = (rpcCode(error) ?? '').trim();
  const key = code.replace(/\(.*\)/, '').trim();
  if (STOP.has(key) || STOP.has(code)) return { kind: 'stop', code: key || code };
  return null;
}

function inviteHash(target: string): string | null {
  const match = target.trim().match(/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i);
  return match?.[1] ?? null;
}

function normalizeRef(target: string) {
  const t = target.trim();
  if (/^https?:\/\//i.test(t) || t.includes('t.me/') || t.includes('telegram.me/')) {
    return t.replace(/^https?:\/\/(www\.)?/i, '').replace(/^(?:telegram\.me|t\.me)\//i, 't.me/');
  }
  return t.startsWith('@') ? t.slice(1) : t;
}

function toTarget(entity: unknown): Target {
  if (entity instanceof Api.Channel) {
    if (entity.accessHash == null) throw new Error('CHANNEL_INVALID');
    return { kind: 'channel', channel: new Api.InputChannel({ channelId: entity.id, accessHash: entity.accessHash }) };
  }
  if (entity instanceof Api.Chat) return { kind: 'chat', chatId: entity.id };
  throw new Error('TARGET_NOT_GROUP');
}

async function joinByHash(client: TelegramClient, hash: string) {
  try {
    await client.invoke(new Api.messages.ImportChatInvite({ hash }));
  } catch (error) {
    const code = rpcCode(error) ?? '';
    if (!code.includes('USER_ALREADY_PARTICIPANT')) throw error;
  }
}

async function joinChannel(client: TelegramClient, channel: Api.InputChannel) {
  try {
    await client.invoke(new Api.channels.JoinChannel({ channel }));
  } catch (error) {
    const code = rpcCode(error) ?? '';
    if (!code.includes('USER_ALREADY_PARTICIPANT')) throw error;
  }
}

/** Join first. A public username can be resolved without the account being a member, and inviting then fails. */
async function ensureMember(client: TelegramClient, raw: string): Promise<Target> {
  const ref = normalizeRef(raw);
  const hash = inviteHash(raw);
  if (hash) await joinByHash(client, hash);

  let entity = await client.getEntity(ref);
  if ((entity instanceof Api.ChannelForbidden || entity instanceof Api.ChatForbidden) && hash) {
    entity = await client.getEntity(ref);
  }
  if (entity instanceof Api.Channel) {
    if (entity.accessHash == null) throw new Error('CHANNEL_INVALID');
    await joinChannel(client, new Api.InputChannel({ channelId: entity.id, accessHash: entity.accessHash }));
    await sleep(1500);
    entity = await client.getEntity(ref);
  }
  if (entity instanceof Api.ChannelForbidden || entity instanceof Api.ChatForbidden) throw new Error('CHANNEL_PRIVATE');
  return toTarget(entity);
}

async function stillRunning(runId: string, token: string) {
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM tg_group_order_runs
    WHERE id = ${runId} AND claim = ${token} AND status = 'running'`;
  return !!row;
}

/**
 * The pause between batches. It wakes up often, so «اکانت بعدی» ends the turn without sitting
 * through the wait, and it keeps the heartbeat warm — otherwise a long pause looks like a dead
 * worker and the run is handed to somebody else while it is still working.
 */
async function sleepWhileRunning(ms: number, runId: string, token: string) {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(left, 2_000);
    await sleep(slice);
    left -= slice;
    if (!(await touch(runId, token))) return false;
  }
  return true;
}

function limitWait(halt: Halt): number | null {
  if (halt.kind === 'flood') return halt.seconds;
  if (halt.kind === 'stop' && halt.code === 'PEER_FLOOD') return 30 * 60;
  return null;
}

/**
 * The account is out of the group it was adding people to. For the invite that follows someone's
 * login this is the whole point — join, add whoever can be added, leave — and for an account that
 * has just been limited there is no reason to stay either.
 */
async function leaveTarget(client: TelegramClient, target: Target) {
  try {
    if (target.kind === 'channel') {
      await step('leave', client.invoke(new Api.channels.LeaveChannel({ channel: target.channel })));
    } else {
      await step(
        'leave',
        client.invoke(new Api.messages.DeleteChatUser({ chatId: target.chatId, userId: new Api.InputUserSelf() })),
      );
    }
  } catch {
    /* Leaving is tidiness, not the job: a failure here must not lose the invites just recorded. */
  }
}

/**
 * Telegram has told this account to wait. The turn ends here and the account comes back after the
 * wait — the driver picks it up then, because it only ever takes whatever is due now.
 */
async function leaveForLimit(runId: string, token: string, seconds: number) {
  const wait = Math.min(Math.max(seconds, 5), 3600);
  const notBefore = new Date(Date.now() + (wait + 1) * 1000);
  const note = `محدودیت تلگرام (${wait} ثانیه). نوبت به اکانت بعدی رسید`;
  await sql`
    UPDATE tg_group_order_runs
    SET status = 'queued', claim = null, heartbeat = now(), not_before = ${notBefore}, error = ${note}
    WHERE id = ${runId} AND claim = ${token}`;
  await enqueueInviteDrive((wait + 1) * 1000);
}

async function inviteOne(client: TelegramClient, target: Target, tgId: string, input: Api.InputUser): Promise<{ row?: Row; halt?: Halt }> {
  try {
    if (target.kind === 'chat') {
      await client.invoke(new Api.messages.AddChatUser({ chatId: target.chatId, userId: input, fwdLimit: 0 }));
      return { row: { tgId, outcome: 'invited' } };
    }
    const result = await client.invoke(new Api.channels.InviteToChannel({ channel: target.channel, users: [input] }));
    const missing = result instanceof Api.messages.InvitedUsers ? (result.missingInvitees ?? []) : [];
    if (missing.some((m) => m.userId.toString() === tgId)) return { row: { tgId, outcome: 'skipped', detail: 'MISSING' } };
    return { row: { tgId, outcome: 'invited' } };
  } catch (error) {
    const halt = haltOf(error);
    if (halt) return { halt };
    const code = (rpcCode(error) ?? 'UNKNOWN').slice(0, 200);
    const key = code.replace(/\(.*\)/, '').trim();
    return { row: { tgId, outcome: SKIP.has(key) ? 'skipped' : 'failed', detail: code } };
  }
}

async function inviteUsers(
  client: TelegramClient,
  target: Target,
  users: Api.User[],
): Promise<{ rows: Row[]; halt?: Halt; left: Api.User[] }> {
  const rows: Row[] = [];
  const left: Api.User[] = [];
  const ready: { user: Api.User; tgId: string; input: Api.InputUser }[] = [];
  for (const user of users) {
    const tgId = user.id.toString();
    if (user.accessHash == null) {
      rows.push({ tgId, outcome: 'failed', detail: 'NO_ACCESS_HASH' });
      continue;
    }
    ready.push({ user, tgId, input: new Api.InputUser({ userId: user.id, accessHash: user.accessHash }) });
  }
  if (!ready.length) return { rows, left };

  const oneByOne = async (list: typeof ready) => {
    for (let i = 0; i < list.length; i++) {
      const one = list[i]!;
      const step = await inviteOne(client, target, one.tgId, one.input);
      if (step.halt) {
        left.push(...list.slice(i).map((item) => item.user));
        return step.halt;
      }
      if (step.row) rows.push(step.row);
    }
    return undefined;
  };

  if (target.kind === 'chat' || ready.length === 1) {
    const halt = await oneByOne(ready);
    return { rows, halt, left };
  }

  try {
    const result = await client.invoke(
      new Api.channels.InviteToChannel({ channel: target.channel, users: ready.map((r) => r.input) }),
    );
    const missing = new Set(
      (result instanceof Api.messages.InvitedUsers ? (result.missingInvitees ?? []) : []).map((m) => m.userId.toString()),
    );
    for (const one of ready) {
      rows.push(missing.has(one.tgId) ? { tgId: one.tgId, outcome: 'skipped', detail: 'MISSING' } : { tgId: one.tgId, outcome: 'invited' });
    }
    return { rows, left };
  } catch (error) {
    const halt = haltOf(error);
    if (halt) {
      left.push(...ready.map((item) => item.user));
      return { rows, halt, left };
    }
    const fallback = await oneByOne(ready);
    return { rows, halt: fallback, left };
  }
}

async function recordInvites(orderId: string, userId: string, rows: Row[]) {
  if (!rows.length) return;
  await sql`
    INSERT INTO tg_group_order_invites ${sql(
      rows.map((r) => ({
        order_id: orderId,
        user_id: userId,
        tg_id: r.tgId,
        outcome: r.outcome,
        detail: r.detail ?? null,
      })),
      'order_id',
      'user_id',
      'tg_id',
      'outcome',
      'detail',
    )}
    ON CONFLICT (order_id, user_id, tg_id) DO NOTHING`;
}

async function touch(runId: string, token: string, mutualTotal?: number) {
  const [row] = await sql<{ id: string }[]>`
    UPDATE tg_group_order_runs r
    SET heartbeat = now(),
        mutual_total = coalesce(${mutualTotal ?? null}, r.mutual_total),
        invited = (SELECT count(*)::int FROM tg_group_order_invites i WHERE i.order_id = r.order_id AND i.user_id = r.user_id AND i.outcome = 'invited'),
        skipped = (SELECT count(*)::int FROM tg_group_order_invites i WHERE i.order_id = r.order_id AND i.user_id = r.user_id AND i.outcome = 'skipped'),
        failed = (SELECT count(*)::int FROM tg_group_order_invites i WHERE i.order_id = r.order_id AND i.user_id = r.user_id AND i.outcome = 'failed')
    WHERE r.id = ${runId} AND r.claim = ${token}
    RETURNING r.id`;
  return !!row;
}

async function settle(runId: string, token: string, status: 'done' | 'failed' | 'skipped', error: string | null) {
  await sql`
    UPDATE tg_group_order_runs
    SET status = ${status}, error = ${error}, finished_at = now(), claim = null, heartbeat = now()
    WHERE id = ${runId} AND claim = ${token}`;
}

async function saveSession(client: TelegramClient, userId: string, previous: string) {
  try {
    const saved = String(client.session.save() ?? '');
    if (saved && saved !== previous) {
      await sql`UPDATE users SET telegram_mtproto_session = ${saved} WHERE id = ${userId}`;
    }
  } catch {
    /* Session string is an optimization; the run result is already stored. */
  }
}

/**
 * One turn at a time, across the whole app.
 *
 * Twenty accounts used to log in and invite at once, which was impossible to watch, hard on
 * Telegram and — when something went wrong — hard to even describe. Now a single driver holds the
 * floor: it takes the account whose turn it is, stays with it until it finishes, is limited, or goes
 * three minutes without managing anything, and then moves on. The lock is in Redis, so a second
 * worker (or a second server) never starts a parallel turn, and nothing here depends on a browser
 * being open: the panel queues accounts, the worker drives them.
 */
const DRIVE_LOCK = 'tginv:drive';
const DRIVE_LOCK_TTL_S = 240;

/** Whose turn is next: anything due now, with the after-login invites going first. */
async function nextDueRun(): Promise<string | null> {
  const [row] = await sql<{ id: string }[]>`
    SELECT r.id FROM tg_group_order_runs r
    JOIN tg_group_orders o ON o.id = r.order_id
    WHERE o.status = 'active'
      AND r.status = 'queued'
      AND (r.not_before IS NULL OR r.not_before <= now())
    ORDER BY o.auto_on_login DESC, r.created_at
    LIMIT 1`;
  return row?.id ?? null;
}

/** When the soonest account that is waiting out a Telegram limit becomes due. */
async function nextWaitMs(): Promise<number | null> {
  const [row] = await sql<{ ms: number }[]>`
    SELECT ceil(extract(epoch FROM min(r.not_before) - now()) * 1000)::int AS ms
    FROM tg_group_order_runs r
    JOIN tg_group_orders o ON o.id = r.order_id
    WHERE o.status = 'active' AND r.status = 'queued' AND r.not_before > now()`;
  return row?.ms && row.ms > 0 ? row.ms : null;
}

/**
 * The driver. Called from the worker's own queue, which has a concurrency of one; the Redis lock is
 * the guard for everything else (a second worker instance, a leftover job, a manual call).
 */
export async function driveGroupInvites(log?: { info(o: Record<string, unknown>, m: string): void }): Promise<number> {
  const mine = await redis.set(DRIVE_LOCK, 'held', 'EX', DRIVE_LOCK_TTL_S, 'NX');
  if (mine !== 'OK') return 0;
  let turns = 0;
  try {
    for (;;) {
      await redis.set(DRIVE_LOCK, 'held', 'EX', DRIVE_LOCK_TTL_S);
      const runId = await nextDueRun();
      if (!runId) break;
      turns += 1;
      await runOneAccount(runId, uuidv7());
      // a breath between accounts, so two logins never land in the same second
      await sleep(1_000);
    }
  } finally {
    await redis.del(DRIVE_LOCK).catch(() => undefined);
  }
  // somebody is waiting out a limit: come back for them
  const wait = await nextWaitMs();
  if (wait) await enqueueInviteDrive(Math.min(wait + 1_000, 3_600_000));
  if (turns && log) log.info({ turns }, 'group invite turns');
  return turns;
}

/** One account, start to finish. Nothing else runs while this does. */
async function runOneAccount(runId: string, token: string): Promise<void> {
  try {
    const [run] = await sql<{ id: string; order_id: string; user_id: string }[]>`
      UPDATE tg_group_order_runs
      SET status = 'running', claim = ${token}, heartbeat = now(),
          started_at = coalesce(started_at, now()), error = null
      WHERE id = ${runId}
        AND (
          (status = 'queued' AND (not_before IS NULL OR not_before <= now()))
          OR (status = 'running' AND (heartbeat IS NULL OR heartbeat < now() - ${STALE_AFTER}))
        )
      RETURNING id, order_id, user_id`;
    if (!run) return;

    const [order] = await sql<{ group_target: string; status: string; leave_after: boolean }[]>`
      SELECT group_target, status, leave_after FROM tg_group_orders WHERE id = ${run.order_id}`;
    if (!order || order.status !== 'active') {
      await sql`
        UPDATE tg_group_order_runs
        SET status = 'queued', claim = null, error = ${order ? 'سفارش متوقف است' : 'سفارش پیدا نشد'}
        WHERE id = ${runId} AND claim = ${token}`;
      return;
    }

    const [user] = await sql<{ telegram_mtproto_session: string | null }[]>`
      SELECT telegram_mtproto_session FROM users
      WHERE id = ${run.user_id} AND deleted_at IS NULL AND status NOT IN ('deleted', 'banned')`;
    const session = user?.telegram_mtproto_session?.trim() ?? '';
    if (!session) {
      await settle(runId, token, 'skipped', 'نشست تلگرام ندارد');
      return;
    }
    const creds = telegramCredentials();
    if (!creds) {
      await settle(runId, token, 'failed', 'TELEGRAM_API_ID و TELEGRAM_API_HASH روی سرور تنظیم نشده');
      return;
    }

    const client = createClient(session, creds.apiId, creds.apiHash, 'fa');
    /** Set once the account is in the group, so the turn can take it out again at the end. */
    let joined: Target | null = null;
    let leave = false;
    try {
      await step('connect', client.connect());
      try {
        const me = await step('me', client.getMe());
        const book = await step('contacts', loadMutualUsers(client));
        if (!(await touch(runId, token, book.mutualUsers.length))) return;

        const done = await sql<{ tg_id: string }[]>`
          SELECT tg_id::text AS tg_id FROM tg_group_order_invites
          WHERE order_id = ${run.order_id} AND user_id = ${run.user_id}`;
        const seen = new Set(done.map((row) => row.tg_id));
        const meId = me.id.toString();
        const stale: Row[] = [];
        // mutual contacts only, and only the ones who have been online lately: anybody else is
        // either a wasted invite or an account that will not accept one
        const pending = book.mutualUsers.filter((u) => {
          const id = u.id.toString();
          if (id === meId || seen.has(id)) return false;
          if (!isRecentlyOnline(u)) {
            stale.push({ tgId: id, outcome: 'skipped', detail: 'LAST_SEEN' });
            return false;
          }
          return true;
        });
        if (stale.length) await recordInvites(run.order_id, run.user_id, stale);
        if (!(await touch(runId, token))) return;

        let target: Target;
        try {
          target = await step('join', ensureMember(client, order.group_target));
          joined = target;
          leave = order.leave_after;
        } catch (error) {
          const halt = haltOf(error);
          if (halt && limitWait(halt) != null) {
            await leaveForLimit(runId, token, limitWait(halt)!);
            return;
          }
          const code = halt?.kind === 'stop' ? halt.code : (rpcCode(error) ?? (error instanceof Error ? error.message : 'UNKNOWN'));
          await settle(runId, token, 'failed', joinFailure(code));
          return;
        }

        if (!pending.length) {
          await settle(runId, token, 'done', null);
          return;
        }

        while (pending.length) {
          const [live] = await sql<{ status: string; delay_ms: number; batch_size: number }[]>`
            SELECT status, delay_ms, batch_size FROM tg_group_orders WHERE id = ${run.order_id}`;
          if (!live || live.status !== 'active') {
            await sql`
              UPDATE tg_group_order_runs
              SET status = 'queued', claim = null, heartbeat = now(), error = 'سفارش متوقف است'
              WHERE id = ${runId} AND claim = ${token}`;
            return;
          }
          // the admin's own numbers: how many per invite, and how long between batches
          const batchSize = Math.min(Math.max(live.batch_size, 1), 50);
          const delayMs = Math.min(Math.max(live.delay_ms, 500), 120_000);
          const batch = await step('invite', inviteUsers(client, target, pending.splice(0, batchSize)));
          await recordInvites(run.order_id, run.user_id, batch.rows);
          if (!(await touch(runId, token))) return;
          if (batch.halt && limitWait(batch.halt) != null) {
            await leaveForLimit(runId, token, limitWait(batch.halt)!);
            return;
          }
          if (batch.halt?.kind === 'stop') {
            await settle(runId, token, 'failed', explainRpc(batch.halt.code));
            return;
          }
          if (!pending.length) {
            await settle(runId, token, 'done', null);
            return;
          }
          if (!(await sleepWhileRunning(delayMs, runId, token))) return;
        }
      } catch (error) {
        // Three minutes with nothing to show: the turn is over, and the account keeps whatever it
        // managed. It goes back in the queue, behind everybody else.
        if (error instanceof Stuck) {
          await sql`
            UPDATE tg_group_order_runs
            SET status = 'queued', claim = null, heartbeat = now(),
                not_before = now() + interval '10 minutes',
                error = ${`۳ دقیقه کاری پیش نرفت (${error.step}). نوبت به اکانت بعدی رسید`}
            WHERE id = ${runId} AND claim = ${token}`;
          return;
        }
        const halt = haltOf(error);
        if (halt && limitWait(halt) != null) {
          await leaveForLimit(runId, token, limitWait(halt)!);
          return;
        }
        if (halt?.kind === 'stop') {
          await settle(runId, token, 'failed', explainRpc(halt.code));
          return;
        }
        throw error;
      }
    } finally {
      // Out of the group: the order asked for it, and the account's turn is over either way —
      // it finished, it was limited, or it got stuck.
      if (leave && joined) await leaveTarget(client, joined).catch(() => undefined);
      await saveSession(client, run.user_id, session);
      try {
        await client.disconnect();
      } catch {
        /* Dead socket. */
      }
    }
  } catch (error) {
    const code = rpcCode(error) ?? (error instanceof Error ? error.message : 'UNKNOWN');
    await sql`
      UPDATE tg_group_order_runs
      SET status = 'failed', error = ${explainRpc(code)}, finished_at = now(), claim = null
      WHERE id = ${runId} AND claim = ${token} AND status = 'running'`;
  }
}

const withSession = sql`
  telegram_mtproto_session IS NOT NULL
  AND length(trim(telegram_mtproto_session)) > 0
  AND deleted_at IS NULL
  AND status NOT IN ('deleted', 'banned')`;

/**
 * One invite after the user's first Telegram login creates a session.
 * Anyone who already has a session is left alone, and a finished run is never queued again.
 */
export async function scheduleAutoInviteForUser(userId: string) {
  const [order] = await sql<{ id: string }[]>`
    SELECT id FROM tg_group_orders WHERE auto_on_login AND status = 'active' LIMIT 1`;
  if (!order) return;
  const [user] = await sql<{ ok: number }[]>`SELECT 1 AS ok FROM users WHERE id = ${userId} AND ${withSession}`;
  if (!user) return;

  const id = uuidv7();
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO tg_group_order_runs (id, order_id, user_id, status)
    VALUES (${id}, ${order.id}, ${userId}, 'queued')
    ON CONFLICT (order_id, user_id) DO NOTHING
    RETURNING id`;
  if (row) await enqueueInviteDrive();
}

export async function scheduleOrderRunsForUser(userId: string) {
  const orders = await sql<{ id: string }[]>`
    SELECT id FROM tg_group_orders WHERE status = 'active' AND NOT auto_on_login`;
  const ids: string[] = [];
  for (const order of orders) {
    const id = uuidv7();
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO tg_group_order_runs (id, order_id, user_id, status)
      VALUES (${id}, ${order.id}, ${userId}, 'queued')
      ON CONFLICT (order_id, user_id) DO UPDATE
        SET status = 'queued', error = NULL, finished_at = NULL, claim = NULL, not_before = NULL, heartbeat = now()
        WHERE tg_group_order_runs.status IN ('failed', 'skipped')
      RETURNING id`;
    if (row) ids.push(row.id);
  }
  if (ids.length) await enqueueInviteDrive();
}

/** New sessions, plus failed/skipped runs. Finished runs stay finished so people are not invited again. */
export async function enqueueRunsForOrder(orderId: string) {
  const [order] = await sql<{ auto_on_login: boolean }[]>`
    SELECT auto_on_login FROM tg_group_orders WHERE id = ${orderId}`;
  if (order?.auto_on_login) return 0;

  await sql`
    UPDATE tg_group_order_runs
    SET status = 'queued', claim = null, not_before = null, heartbeat = now()
    WHERE order_id = ${orderId}
      AND status = 'running'
      AND (heartbeat IS NULL OR heartbeat < now() - ${STALE_AFTER})`;

  const users = await sql<{ id: string }[]>`SELECT id FROM users WHERE ${withSession}`;
  for (let i = 0; i < users.length; i += 400) {
    const chunk = users.slice(i, i + 400).map((user) => ({
      id: uuidv7(),
      order_id: orderId,
      user_id: user.id,
      status: 'queued',
    }));
    await sql`
      INSERT INTO tg_group_order_runs ${sql(chunk, 'id', 'order_id', 'user_id', 'status')}
      ON CONFLICT (order_id, user_id) DO UPDATE
        SET status = 'queued', error = NULL, finished_at = NULL, claim = NULL, not_before = NULL, heartbeat = now()
        WHERE tg_group_order_runs.status IN ('failed', 'skipped')`;
  }

  const queued = await sql<{ id: string }[]>`
    SELECT id FROM tg_group_order_runs
    WHERE order_id = ${orderId} AND status = 'queued'
      AND (not_before IS NULL OR not_before <= now())`;
  if (queued.length) await enqueueInviteDrive();
  return queued.length;
}

export async function retryGroupInviteRun(runId: string) {
  const [run] = await sql<{ id: string; order_id: string; user_id: string; status: string }[]>`
    SELECT id, order_id, user_id, status FROM tg_group_order_runs WHERE id = ${runId}`;
  if (!run || run.status === 'running') return false;
  await sql`
    DELETE FROM tg_group_order_invites
    WHERE order_id = ${run.order_id} AND user_id = ${run.user_id} AND outcome = 'failed'`;
  const [row] = await sql<{ id: string }[]>`
    UPDATE tg_group_order_runs
    SET status = 'queued', error = NULL, finished_at = NULL, claim = NULL, not_before = NULL, heartbeat = now()
    WHERE id = ${runId} AND status <> 'running'
    RETURNING id`;
  if (!row) return false;
  await enqueueInviteDrive();
  return true;
}

const PASSED_NOTE = 'به درخواست شما این اکانت رها شد تا نوبت به اکانت بعدی برسد';

/** Drop the account that is logged in now. Its invites stay saved. The next queued account is started. */
export async function passToNextAccount(orderId: string) {
  const passed = await sql<{ id: string }[]>`
    UPDATE tg_group_order_runs
    SET status = 'passed', error = ${PASSED_NOTE}, claim = null, finished_at = now(), heartbeat = now()
    WHERE order_id = ${orderId} AND status = 'running'
    RETURNING id`;
  const [next] = await sql<{ id: string }[]>`
    SELECT id FROM tg_group_order_runs
    WHERE order_id = ${orderId} AND status = 'queued'
      AND (not_before IS NULL OR not_before <= now())
    ORDER BY created_at
    LIMIT 1`;
  // the driver is already looping: dropping the running account is enough for the next turn to start
  if (next) await enqueueInviteDrive();
  return { passed: passed.length, nextId: next?.id ?? null };
}

/** A crashed slice leaves the run «running». After three quiet minutes, queue it again. */
export async function requeueStaleInviteRuns() {
  const rows = await sql<{ id: string }[]>`
    UPDATE tg_group_order_runs r
    SET status = 'queued', claim = null, not_before = null, heartbeat = now()
    FROM tg_group_orders o
    WHERE r.order_id = o.id
      AND o.status = 'active'
      AND r.status = 'running'
      AND (r.heartbeat IS NULL OR r.heartbeat < now() - ${STALE_AFTER})
    RETURNING r.id`;
  // Always ask for a driver, not only when something was requeued: this ticker is also the safety
  // net for a driver that died between picking up an account and finishing it.
  await enqueueInviteDrive();
  return rows.length;
}
