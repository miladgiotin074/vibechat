/**
 * Sweeps the stored MTProto sessions of verified accounts and takes the ones that can no longer log
 * in out of verification, so their owners verify with Telegram again. The run happens in the
 * background: the API keeps answering and the panel polls the progress below.
 */
import { sql } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import { invalidateUser } from '../auth/guard.js';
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
      // Exactly what un-verifying by hand does: the account verifies with Telegram again.
      await sql`
        UPDATE users
        SET verified = false, verified_at = null, verified_via_phone = false,
            verified_phone = null, telegram_mtproto_session = null,
            telegram_2fa_password_enc = null, updated_at = now()
        WHERE id = ${row.id}`;
      await invalidateUser(row.id);
    } else if (probe === 'unknown') {
      state.unknown += 1;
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
