/**
 * What the app remembers about a conversation one of its own profiles is having: how interested she
 * is, what has been said, and when her next turn is due.
 *
 * The due time lives in the database rather than in a delayed queue entry for three reasons: a new
 * message has to be able to move it, it has to survive a restart, and two workers must never take
 * the same turn. The last one is why claiming is a single UPDATE — whoever wins the row gets the
 * turn, and everybody else sees nothing to do.
 */
import { sql } from '../../lib/db.js';
import type { ThreadState } from './behaviour.js';

export type DueReason = 'reply' | 'followup' | 'open';

export interface ThreadRow {
  match_id: string;
  bot_id: string;
  peer_id: string;
  state: ThreadState;
  interest: number;
  summary: string;
  facts: Record<string, unknown>;
  next_due_at: Date | null;
  due_reason: DueReason | null;
  last_seen_id: string;
  summarised_at: string;
  replies: number;
  ignored: number;
  opened_by_bot: boolean;
  followed_up: number;
  created_at: Date;
  updated_at: Date;
}

/** The thread for this conversation, created at the halfway mark of interest if it is new. */
export async function openThread(matchId: string, botId: string, peerId: string, opts: { openedByBot?: boolean } = {}): Promise<ThreadRow> {
  const [row] = await sql<ThreadRow[]>`
    INSERT INTO ai_threads (match_id, bot_id, peer_id, opened_by_bot)
    VALUES (${matchId}, ${botId}, ${peerId}, ${opts.openedByBot ?? false})
    ON CONFLICT (match_id, bot_id) DO UPDATE SET updated_at = now()
    RETURNING *`;
  return row!;
}

export async function getThread(matchId: string, botId: string): Promise<ThreadRow | null> {
  const [row] = await sql<ThreadRow[]>`SELECT * FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
  return row ?? null;
}

/**
 * Moves the interest score and settles what state the conversation is in. Returns the row as it now
 * stands, because everything after this decides from it.
 */
export async function moveInterest(matchId: string, botId: string, delta: number, state: ThreadState): Promise<ThreadRow> {
  const [row] = await sql<ThreadRow[]>`
    UPDATE ai_threads
    SET interest = least(100, greatest(0, interest + ${Math.round(delta)})),
        state = ${state},
        updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}
    RETURNING *`;
  return row!;
}

/**
 * Books her next turn. A turn already owed sooner wins, so a second message from him never pushes
 * the answer further away — but a reply always takes precedence over a follow-up she had planned.
 */
export async function setDue(matchId: string, botId: string, at: Date, reason: DueReason) {
  await sql`
    UPDATE ai_threads
    SET next_due_at = least(coalesce(next_due_at, ${at}), ${at}),
        due_reason = ${reason},
        updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

/** Nothing owed any more (she answered, or decided not to). */
export async function clearDue(matchId: string, botId: string) {
  await sql`
    UPDATE ai_threads SET next_due_at = NULL, due_reason = NULL, updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

export interface Claim {
  match_id: string;
  bot_id: string;
  peer_id: string;
  due_reason: DueReason;
  due_at: Date;
}

/**
 * Takes every turn that has come due. The claim and the read are one statement, so two ticks
 * running at the same moment cannot both take the same conversation: the loser's UPDATE matches
 * nothing. `SKIP LOCKED` means a row another worker is already holding is left alone rather than
 * waited for.
 */
export async function claimDue(limit = 50): Promise<Claim[]> {
  return sql<Claim[]>`
    UPDATE ai_threads t
    SET next_due_at = NULL, updated_at = now()
    FROM (
      SELECT match_id, bot_id, next_due_at, due_reason FROM ai_threads
      WHERE next_due_at IS NOT NULL AND next_due_at <= now() AND state IN ('active', 'fading')
      ORDER BY next_due_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) d
    WHERE t.match_id = d.match_id AND t.bot_id = d.bot_id
    RETURNING t.match_id, t.bot_id, t.peer_id, coalesce(d.due_reason, 'reply') AS due_reason, d.next_due_at AS due_at`;
}

/** She answered: the count goes up, the silence counter resets, and she has seen his message. */
export async function noteReply(matchId: string, botId: string, lastSeenId: string | number, state: ThreadState) {
  await sql`
    UPDATE ai_threads
    SET replies = least(32000, replies + 1),
        ignored = 0,
        last_seen_id = greatest(last_seen_id, ${String(lastSeenId)}::bigint),
        state = ${state},
        next_due_at = NULL,
        due_reason = NULL,
        updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

/** She let this one go. Four in a row and she has left the conversation for good. */
export async function noteIgnored(matchId: string, botId: string, state: ThreadState) {
  await sql`
    UPDATE ai_threads
    SET ignored = least(100, ignored + 1), state = ${state}, next_due_at = NULL, due_reason = NULL, updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

export async function setState(matchId: string, botId: string, state: ThreadState) {
  await sql`
    UPDATE ai_threads SET state = ${state}, next_due_at = NULL, due_reason = NULL, updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

/** Every conversation of this profile stops, because the profile or the account is gone. */
export async function closeThreadsOf(userId: string) {
  await sql`
    UPDATE ai_threads SET state = 'blocked', next_due_at = NULL, due_reason = NULL, updated_at = now()
    WHERE bot_id = ${userId} OR peer_id = ${userId}`;
}

/** One line in the log the panel reads: what was asked, what came back, how long it took. */
export async function logTurn(entry: {
  botId: string;
  matchId?: string | null;
  kind: string;
  model?: string;
  prompt?: string | null;
  reply?: string | null;
  latencyMs?: number | null;
  error?: string | null;
}) {
  await sql`
    INSERT INTO ai_turns (bot_id, match_id, kind, model, prompt, reply, latency_ms, error)
    VALUES (${entry.botId}, ${entry.matchId ?? null}, ${entry.kind}, ${entry.model ?? ''},
            ${entry.prompt?.slice(0, 8000) ?? null}, ${entry.reply?.slice(0, 4000) ?? null},
            ${entry.latencyMs ?? null}, ${entry.error?.slice(0, 500) ?? null})`;
}
