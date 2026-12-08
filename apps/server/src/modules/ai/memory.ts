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

export interface Candidate {
  match_id: string;
  bot_id: string;
  peer_id: string;
  interest: number;
  schedule: Record<string, number | number[]> | null;
}

/**
 * Conversations where she said the last word and he never came back: she may write once more.
 * `matches.last_sender_id` is what says who spoke last, so this is one index scan and no guessing.
 * Only a conversation she is still interested in, only one that has gone quiet for hours rather
 * than days, and only once ever — `followed_up` is set the moment one is booked.
 */
export async function dueFollowups(opts: { minInterest: number; afterHours: number; limit: number }): Promise<Candidate[]> {
  return sql<Candidate[]>`
    SELECT t.match_id, t.bot_id, t.peer_id, t.interest, b.schedule
    FROM ai_threads t
    JOIN matches m ON m.id = t.match_id AND m.status = 'active' AND m.last_sender_id = t.bot_id
    JOIN ai_bots b ON b.user_id = t.bot_id AND b.enabled
    JOIN users u ON u.id = t.bot_id AND u.status = 'active'
    WHERE t.state = 'active'
      AND t.next_due_at IS NULL
      AND t.followed_up = 0
      AND t.interest >= ${opts.minInterest}
      AND m.last_message_at < now() - (${opts.afterHours} * interval '1 hour')
      AND m.last_message_at > now() - interval '4 days'
    ORDER BY t.interest DESC
    LIMIT ${opts.limit}`;
}

/** Books the one follow-up this conversation gets, and spends it in the same statement. */
export async function bookFollowup(matchId: string, botId: string, at: Date): Promise<boolean> {
  const rows = await sql`
    UPDATE ai_threads
    SET next_due_at = ${at}, due_reason = 'followup', followed_up = followed_up + 1, updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId} AND followed_up = 0 AND next_due_at IS NULL
    RETURNING 1`;
  return rows.length > 0;
}

/**
 * People one profile could write to out of the blue. Everything that would make it unwelcome is
 * excluded: someone who already has a conversation with her, someone who passed over her card,
 * anyone either of them has blocked, another profile the app runs, and anyone who has heard from one
 * of these profiles in the last fortnight.
 */
export async function openerTargets(opts: { botId: string; gender: string | null; wants: string | null; limit: number; days: number }): Promise<{ id: string }[]> {
  return sql<{ id: string }[]>`
    SELECT u.id FROM users u
    WHERE u.status = 'active'
      AND NOT u.is_ai
      AND u.activated_at IS NOT NULL
      AND u.last_active_at > now() - interval '3 days'
      AND (${opts.wants}::text IS NULL OR ${opts.wants} = 'everyone' OR u.gender = ${opts.wants})
      AND (u.interested_in = 'everyone' OR u.interested_in IS NULL OR u.interested_in = ${opts.gender})
      AND NOT EXISTS (SELECT 1 FROM match_members mm WHERE mm.user_id = u.id AND mm.peer_id = ${opts.botId})
      AND NOT EXISTS (SELECT 1 FROM skips s WHERE s.user_id = u.id AND s.target_id = ${opts.botId})
      AND NOT EXISTS (
        SELECT 1 FROM blocks b
        WHERE (b.blocker_id = u.id AND b.blocked_id = ${opts.botId}) OR (b.blocker_id = ${opts.botId} AND b.blocked_id = u.id))
      AND NOT EXISTS (
        SELECT 1 FROM ai_openers o
        WHERE o.user_id = u.id AND (o.bot_id = ${opts.botId} OR o.created_at > now() - (${opts.days} * interval '1 day')))
    ORDER BY u.last_active_at DESC
    LIMIT ${opts.limit}`;
}

/**
 * Spends this person's one opener. The fortnight rule is part of the insert, so two profiles
 * sweeping at the same moment cannot both write to him.
 */
export async function claimOpener(userId: string, botId: string, days: number): Promise<boolean> {
  const rows = await sql`
    INSERT INTO ai_openers (user_id, bot_id)
    SELECT ${userId}, ${botId}
    WHERE NOT EXISTS (
      SELECT 1 FROM ai_openers o WHERE o.user_id = ${userId} AND o.created_at > now() - (${days} * interval '1 day'))
    ON CONFLICT (user_id, bot_id) DO NOTHING
    RETURNING 1`;
  return rows.length > 0;
}

/** Profiles that are switched on, with the hours and the model each of them uses. */
export async function liveBots(limit = 200): Promise<{ user_id: string; gender: string | null; interested_in: string | null; schedule: Record<string, unknown> }[]> {
  return sql`
    SELECT b.user_id, u.gender, u.interested_in, b.schedule
    FROM ai_bots b JOIN users u ON u.id = b.user_id
    WHERE b.enabled AND u.status = 'active' AND u.is_ai
    ORDER BY b.last_reply_at NULLS FIRST
    LIMIT ${limit}`;
}

/** The day's allowance was spent after all: give this conversation its chance back for tomorrow. */
export async function releaseFollowup(matchId: string, botId: string) {
  await sql`
    UPDATE ai_threads
    SET followed_up = greatest(0, followed_up - 1), next_due_at = NULL, due_reason = NULL, updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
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

/** What she will remember of this conversation once the last few messages have scrolled away. */
export async function saveSummary(matchId: string, botId: string, summary: string, facts: Record<string, string>, upToId: string | number) {
  await sql`
    UPDATE ai_threads
    SET summary = ${summary.slice(0, 4000)},
        facts = ${sql.json(facts as never)},
        summarised_at = greatest(summarised_at, ${String(upToId)}::bigint),
        updated_at = now()
    WHERE match_id = ${matchId} AND bot_id = ${botId}`;
}

/** Her conversations, for the panel: who, how it is going, and what is owed. */
export async function threadsOf(botId: string, limit = 50) {
  return sql`
    SELECT t.match_id, t.peer_id, t.state, t.interest, t.replies, t.ignored, t.followed_up, t.opened_by_bot,
           t.summary, t.next_due_at, t.due_reason, t.updated_at, u.name AS peer_name
    FROM ai_threads t LEFT JOIN users u ON u.id = t.peer_id
    WHERE t.bot_id = ${botId}
    ORDER BY t.updated_at DESC
    LIMIT ${limit}`;
}

/** The last requests this profile made, for the panel's log. */
export async function turnsOf(botId: string, limit = 40) {
  return sql`
    SELECT id, match_id, kind, model, prompt, reply, latency_ms, error, created_at
    FROM ai_turns WHERE bot_id = ${botId} ORDER BY id DESC LIMIT ${limit}`;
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
