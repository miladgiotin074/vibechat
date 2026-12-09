/**
 * Sweeps the stored MTProto sessions of verified accounts and takes the ones that can no longer log
 * in out of verification, so their owners verify with Telegram again. The run happens in the
 * background: the API keeps answering and the panel polls the progress below.
 */
import { sql } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import { invalidateUser } from '../auth/guard.js';
import { pushSessionBroken } from '../bot/push.js';
import { getSettings } from '../settings/settings.js';
import { banUser } from '../users/lifecycle.js';
import { probeTelegramSession } from './telegram.js';

/** Just enough of a logger, so both a pino logger and Fastify's request logger fit. */
export type AuditLog = {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
};

const STATE_KEY = 'tg:session-audit';
const LOCK_KEY = 'tg:session-audit:lock';
/** Renewed on every account. A dead process loses it, so the panel can start again. */
const LOCK_TTL_SECONDS = 180;
/** A live probe is capped at 20s, so no heartbeat for this long means the run is gone. */
const STALE_MS = 90_000;
/** Telegram is not in a hurry: pause between logins. */
const PROBE_PAUSE_MS = 300;

/**
 * The session can no longer log in, so nothing is proven any more: the account goes back to
 * unverified **and** into «verify again», which shuts the app until they do. Everything the
 * verification left behind (the session string, the phone, the 2FA password) is dropped — exactly
 * what un-verifying by hand does, plus the lock.
 */
async function sessionExpired(userId: string) {
  const [row] = await sql<{ breaks: number }[]>`
    UPDATE users
    SET verified = false, verified_at = null, verified_via_phone = false,
        verified_phone = null, telegram_mtproto_session = null,
        telegram_2fa_password_enc = null,
        reverify_required = true, session_breaks = session_breaks + 1,
        session_checked_at = now(), updated_at = now()
    WHERE id = ${userId}
    RETURNING session_breaks AS breaks`;
  await invalidateUser(userId);
  if (!row) return;

  // Tell them in the bot, because the app itself is now shut: once to explain, once to warn, and
  // once — if it comes to that — to say it has happened.
  const { verification } = await getSettings();
  const limit = verification.banAfterSessionBreaks;
  const banning = limit > 0 && row.breaks >= limit;
  const kind = banning ? 'banned' : limit > 1 && row.breaks === limit - 1 ? 'warning' : 'notice';
  // the message goes first: a blocked account is sent nothing
  await pushSessionBroken(userId, kind, row.breaks).catch(() => undefined);
  if (banning) {
    await banUser(userId, `خروج مکرر از نشست تأیید حساب (${row.breaks} بار) — شناسایی به‌عنوان اکانت جعلی`);
  }
}

/** Tried and it answered (or the network got in the way): remember when, so the sweep moves on. */
async function sessionChecked(userId: string) {
  await sql`UPDATE users SET session_checked_at = now() WHERE id = ${userId}`;
}

export type SessionAuditState = {
  running: boolean;
  total: number;
  checked: number;
  expired: number;
  unknown: number;
  startedAt: string | null;
  finishedAt: string | null;
  heartbeatAt: string | null;
};

const IDLE: SessionAuditState = {
  running: false,
  total: 0,
  checked: 0,
  expired: 0,
  unknown: 0,
  startedAt: null,
  finishedAt: null,
  heartbeatAt: null,
};

function stale(state: SessionAuditState) {
  if (!state.running) return false;
  const at = Date.parse(state.heartbeatAt ?? state.startedAt ?? '');
  return !Number.isFinite(at) || Date.now() - at > STALE_MS;
}

export async function sessionAuditState(): Promise<SessionAuditState> {
  const raw = await redis.get(STATE_KEY);
  if (!raw) return { ...IDLE };
  let state: SessionAuditState;
  try {
    state = { ...IDLE, ...(JSON.parse(raw) as Partial<SessionAuditState>) };
  } catch {
    return { ...IDLE };
  }
  if (!stale(state)) return state;
  const stopped = { ...state, running: false, finishedAt: state.finishedAt ?? new Date().toISOString() };
  await save(stopped);
  await redis.del(LOCK_KEY);
  return stopped;
}

async function save(state: SessionAuditState) {
  await redis.set(STATE_KEY, JSON.stringify(state), 'EX', 7 * 86400);
}

async function beat(state: SessionAuditState) {
  state.heartbeatAt = new Date().toISOString();
  await save(state);
  await redis.set(LOCK_KEY, '1', 'EX', LOCK_TTL_SECONDS);
}

/** Starts a sweep in the background and returns how many accounts are queued. Refused while one runs. */
export async function startSessionAudit(log?: AuditLog): Promise<{ started: boolean; total: number }> {
  const current = await sessionAuditState();
  if (current.running) return { started: false, total: current.total };
  const lock = await redis.set(LOCK_KEY, '1', 'EX', LOCK_TTL_SECONDS, 'NX');
  if (!lock) {
    const state = await sessionAuditState();
    return { started: false, total: state.total };
  }
  const rows = await sql<{ id: string; session: string }[]>`
    SELECT id, telegram_mtproto_session AS session FROM users
    WHERE verified
      AND telegram_mtproto_session IS NOT NULL
      AND length(trim(telegram_mtproto_session)) > 0
      AND deleted_at IS NULL
      AND status NOT IN ('deleted', 'banned')
    ORDER BY created_at`;
  const startedAt = new Date().toISOString();
  await save({ ...IDLE, running: true, total: rows.length, startedAt, heartbeatAt: startedAt });
  void sweep(rows, log).catch(async (error) => {
    log?.error({ err: error }, 'session audit failed');
    await redis.del(LOCK_KEY);
    await save({ ...(await sessionAuditState()), running: false, finishedAt: new Date().toISOString() });
  });
  return { started: true, total: rows.length };
}

/**
 * The rolling check, run from the worker every few minutes. It takes the sessions whose last look
 * is oldest and tries a handful of them, rather than everyone at once: probing a session is a real
 * Telegram login on that person's account, so doing it to everybody every few minutes would be both
 * slow and rude to Telegram.
 *
 * Accounts nobody has used for a fortnight are left alone — when one comes back it is the oldest
 * check there is, so it goes first on the next tick.
 */
export async function auditDueSessions(opts: { staleMinutes: number; limit?: number }, log?: AuditLog): Promise<{ checked: number; expired: number }> {
  if (opts.staleMinutes <= 0) return { checked: 0, expired: 0 };
  // never alongside a sweep an admin started by hand: one probe per session is plenty
  const lock = await redis.set(LOCK_KEY, 'tick', 'EX', 120, 'NX');
  if (!lock) return { checked: 0, expired: 0 };
  try {
    const rows = await sql<{ id: string; session: string }[]>`
      SELECT id, telegram_mtproto_session AS session FROM users
      WHERE verified
        AND telegram_mtproto_session IS NOT NULL
        AND length(trim(telegram_mtproto_session)) > 0
        AND deleted_at IS NULL
        AND status NOT IN ('deleted', 'banned')
        AND last_active_at > now() - interval '14 days'
        AND (session_checked_at IS NULL OR session_checked_at < now() - (${opts.staleMinutes} * interval '1 minute'))
      ORDER BY session_checked_at NULLS FIRST
      LIMIT ${opts.limit ?? 20}`;
    let expired = 0;
    for (const row of rows) {
      const probe = await probeTelegramSession(row.session).catch((error) => {
        log?.warn({ userId: row.id, err: error }, 'session probe failed');
        return 'unknown' as const;
      });
      if (probe === 'expired') {
        expired += 1;
        await sessionExpired(row.id);
      } else {
        await sessionChecked(row.id);
      }
      await redis.set(LOCK_KEY, 'tick', 'EX', 120);
      await new Promise((resolve) => setTimeout(resolve, PROBE_PAUSE_MS));
    }
    if (rows.length) log?.info({ checked: rows.length, expired }, 'session check');
    return { checked: rows.length, expired };
  } finally {
    const held = await redis.get(LOCK_KEY);
    if (held === 'tick') await redis.del(LOCK_KEY);
  }
}

async function sweep(rows: { id: string; session: string }[], log?: AuditLog) {
  const state = await sessionAuditState();
  state.running = true;
  for (const row of rows) {
    await beat(state);
    const probe = await probeTelegramSession(row.session).catch((error) => {
      log?.warn({ userId: row.id, err: error }, 'session probe failed');
      return 'unknown' as const;
    });
    state.checked += 1;
    if (probe === 'expired') {
      state.expired += 1;
      await sessionExpired(row.id);
    } else {
      if (probe === 'unknown') state.unknown += 1;
      await sessionChecked(row.id);
    }
    await save(state);
    await new Promise((resolve) => setTimeout(resolve, PROBE_PAUSE_MS));
  }
  state.running = false;
  state.finishedAt = new Date().toISOString();
  await save(state);
  await redis.del(LOCK_KEY);
  log?.info({ total: state.total, expired: state.expired, unknown: state.unknown }, 'session audit finished');
}
