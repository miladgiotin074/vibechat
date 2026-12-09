/**
 * One turn of a conversation, from «he wrote something» to «she answered».
 *
 * Two halves. When he writes, the only work done inside his request is cheap bookkeeping: score the
 * message, decide whether she answers it at all, and write down when her answer is due. Nothing
 * waits on the model there. Later — a minute, an hour, or tomorrow morning — the ticker finds the
 * turn due, claims it, and this file does the rest.
 */
import type { Logger } from 'pino';
import { sql } from '../../lib/db.js';
import { chat, hasLlmKey, LlmError } from '../../lib/llm.js';
import { enqueueAiTurn } from '../../lib/queue.js';
import { dayKey, redis } from '../../lib/redis.js';
import { notFound } from '../../lib/errors.js';
import { containsContactInfo } from '../../lib/text.js';
import { insertMessage } from '../chat/routes.js';
import { noteProfileView, openConversation } from '../chat/service.js';
import { getSettings } from '../settings/settings.js';
import {
  ASKS_FOR_CONTACT,
  clampInterest,
  nextNudgeAt,
  nextReplyAt,
  nextState,
  scoreMessage,
  shouldIgnore,
  type ThreadState,
} from './behaviour.js';
import { normalizeStyle, normalizeTraits, type Style } from './character.js';
import { countCall, withinBudget } from './budget.js';
import {
  bookFollowup,
  claimOpener,
  clearDue,
  dueFollowups,
  getThread,
  liveBots,
  openerTargets,
  saveSummary,
  logTurn,
  moveInterest,
  noteIgnored,
  noteReply,
  openThread,
  releaseFollowup,
  setDue,
  setState,
  type Claim,
} from './memory.js';
import { appearOnline, readUpTo, sleep, touchSeen, typeFor, typingTime } from './presence.js';
import { NUDGE_ASK, OPEN_ASK, replyTokens, retryNote, SUMMARY_ASK, systemPrompt } from './prompt.js';
import { asleepAt, nextWake, normalizeSchedule, type Schedule } from './schedule.js';
import { type AiBotRow } from './service.js';
import { ok, repair, splitMessages, unwrap, verify } from './validate.js';
import { voiceSamples } from './voice.js';

/** The hours this profile keeps: her own if she has them, otherwise spread around the settings. */
export async function scheduleFor(bot: { user_id: string; schedule?: Partial<Schedule> | null }): Promise<Schedule> {
  const { ai } = await getSettings();
  const schedule = normalizeSchedule(bot.user_id, bot.schedule ?? null, { wake: ai.wakeAt, sleep: ai.sleepAt });
  // nights switched off: a night of zero length, which asleepAt() reads as never asleep
  return ai.nightSleep ? schedule : { ...schedule, wake: 0, sleep: 0 };
}

/** The style she writes in, hers or derived from her seed. */
export function styleOf(bot: { seed: number; style?: Partial<Style> | null }): Style {
  return normalizeStyle(bot.seed, bot.style ?? null);
}

/** The recent turns of this conversation, oldest first, as the model expects them. */
async function history(matchId: string, botId: string, limit: number) {
  const rows = await sql<{ sender_id: string; kind: string; body: string | null }[]>`
    SELECT sender_id, kind, body FROM messages
    WHERE match_id = ${matchId} AND NOT ghost AND deleted_at IS NULL AND kind IN ('text', 'image')
    ORDER BY id DESC LIMIT ${limit}`;
  return rows
    .reverse()
    .map((m) => ({
      role: (m.sender_id === botId ? 'assistant' : 'user') as 'assistant' | 'user',
      content: m.kind === 'image' ? '[یک عکس فرستاد]' : (m.body ?? '').slice(0, 1000),
    }))
    .filter((m) => m.content);
}

const BOT_COLUMNS = sql`
  b.*, u.name, u.gender, u.birthdate::text AS birthdate, u.bio, u.marital_status, u.interested_in,
  u.status, u.discoverable, u.photo_count, u.last_active_at, u.created_at`;

/** The profile, if it is still live and still switched on. */
async function liveBot(botId: string): Promise<AiBotRow | null> {
  const [bot] = await sql<AiBotRow[]>`
    SELECT ${BOT_COLUMNS} FROM ai_bots b JOIN users u ON u.id = b.user_id
    WHERE b.user_id = ${botId} AND b.enabled AND u.status = 'active' AND u.is_ai`;
  return bot ?? null;
}

// ---- his side: he wrote something -------------------------------------------------------------

/**
 * The peer of this conversation is a profile the app runs, and someone has just written to it.
 * Called from the message path, so it must never throw into the sender's request and must not wait
 * on anything slow.
 */
export async function onPeerMessage(matchId: string, senderId: string, peerId: string, text: string) {
  const [bot] = await sql<{ user_id: string; schedule: Partial<Schedule>; traits: unknown }[]>`
    SELECT b.user_id, b.schedule, b.traits FROM ai_bots b JOIN users u ON u.id = b.user_id
    WHERE b.user_id = ${peerId} AND b.enabled AND u.status = 'active' AND u.is_ai`;
  if (!bot) return;
  const settings = await getSettings();
  if (!settings.ai.enabled || !hasLlmKey()) return;

  const thread = await openThread(matchId, peerId, senderId);
  if (thread.state === 'done' || thread.state === 'blocked') return; // she has left this conversation

  // How fast he answered her, and how long he had been quiet before this. The first decides whether
  // an answer in under a minute is believable; the second is what a week of silence costs him.
  const [hers] = await sql<{ at: Date }[]>`
    SELECT max(created_at) AS at FROM messages WHERE match_id = ${matchId} AND sender_id = ${peerId} AND NOT ghost`;
  const his = await sql<{ at: Date }[]>`
    SELECT created_at AS at FROM messages
    WHERE match_id = ${matchId} AND sender_id = ${senderId} AND NOT ghost ORDER BY id DESC LIMIT 2`;
  const peerGapMs = hers?.at ? Date.now() - new Date(hers.at).getTime() : null;
  const silentDays = his[1]?.at ? (Date.now() - new Date(his[1].at).getTime()) / 86_400_000 : 0;

  // a photo rather than words: a small plus, and nothing to read
  const delta = text.trim()
    ? scoreMessage(text, {
        silentDays,
        likes: normalizeTraits(bot.traits).likes,
        // the message arrives with any banned word already starred out (chat/routes.ts), which is
        // the app's own judgement of it and saves asking twice
        rude: /\*{3,}/.test(text),
        asksForContact: ASKS_FOR_CONTACT.test(text) || containsContactInfo(text),
      })
    : 3;
  const interest = clampInterest(thread.interest + delta);
  const state = nextState(interest, thread.ignored, thread.state);
  const updated = await moveInterest(matchId, peerId, delta, state);
  // that was the end of it: whatever she still owed this conversation, she no longer does
  if (state === 'done' || state === 'blocked') return void (await clearDue(matchId, peerId));

  // Not everything gets an answer — but her first word in a conversation always does, and she never
  // goes quiet twice running, which would read as having left.
  const firstMessage = updated.replies === 0;
  if (shouldIgnore({ interest, firstMessage, ignoredInARow: updated.ignored, fading: state === 'fading' })) {
    await noteIgnored(matchId, peerId, nextState(interest, updated.ignored + 1, state));
    return;
  }

  const due = nextReplyAt(await scheduleFor(bot), {
    interest,
    firstReply: firstMessage,
    fading: state === 'fading',
    peerGapMs,
  });
  await setDue(matchId, peerId, due.at, 'reply');
}

// ---- her side: the turn has come due ----------------------------------------------------------

/** How often one conversation may fail before it is left alone until he writes again. */
const FAIL_LIMIT = 3;

/**
 * A claimed turn. The claim already cleared `next_due_at`, so nothing else is holding this
 * conversation: whatever happens here either posts an answer or writes down when to try again.
 */
export async function runTurn(claim: Claim, log?: Logger) {
  const dueAt = new Date(claim.due_at).getTime();
  if (claim.due_reason === 'open') return openTurn(claim.bot_id, claim.peer_id, dueAt, log);
  if (claim.due_reason === 'followup') return followupTurn(claim.match_id, claim.bot_id, claim.peer_id, dueAt, log);
  return replyTurn(claim.match_id, claim.bot_id, claim.peer_id, dueAt, log);
}

/**
 * Ask the model and post the answer as her. Does nothing when he has meanwhile left the
 * conversation, blocked her, or has nothing outstanding.
 */
export async function replyTurn(matchId: string, botId: string, toId: string, dueAt = Date.now(), log?: Logger) {
  const bot = await liveBot(botId);
  if (!bot) return;
  const [m] = await sql<{ status: string }[]>`
    SELECT m.status FROM matches m
    JOIN match_members mm ON mm.match_id = m.id AND mm.user_id = ${botId} AND mm.peer_id = ${toId}
    WHERE m.id = ${matchId}`;
  if (!m || m.status !== 'active') return void (await setState(matchId, botId, 'blocked'));
  const [blocked] = await sql`
    SELECT 1 FROM blocks WHERE (blocker_id = ${toId} AND blocked_id = ${botId}) OR (blocker_id = ${botId} AND blocked_id = ${toId})`;
  if (blocked) return void (await setState(matchId, botId, 'blocked'));

  const settings = await getSettings();
  // What of his is still unanswered. Asking «did she speak last?» instead loses a message that
  // arrived while the previous answer was being written.
  const [waiting] = await sql<{ id: string }[]>`
    SELECT max(id)::text AS id FROM messages
    WHERE match_id = ${matchId} AND sender_id = ${toId} AND NOT ghost AND deleted_at IS NULL
      AND id > coalesce((SELECT max(id) FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId}), 0)`;
  if (!waiting?.id) return void (await clearDue(matchId, botId));

  // The hour moved under the booking (a restart, a changed setting, a failure an hour ago): she is
  // in bed now, so it waits for the morning instead of answering at 03:00.
  const schedule = await scheduleFor(bot);
  if (asleepAt(schedule)) {
    const wake = nextWake(schedule);
    await setDue(matchId, botId, new Date(wake.getTime() + (10 + Math.random() * 60) * 60_000), 'reply');
    return;
  }

  // Enough is enough: the backstop for a conversation that never ends. Losing interest (fading,
  // then done) is what usually stops one.
  if (settings.ai.maxMessages > 0) {
    const [sent] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM (SELECT 1 FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId} AND kind = 'text'
            LIMIT ${settings.ai.maxMessages + 1}) t`;
    if ((sent?.n ?? 0) >= settings.ai.maxMessages) return void (await setState(matchId, botId, 'done'));
  }

  const turns = await history(matchId, botId, settings.ai.historyMessages);
  if (!turns.length) return void (await clearDue(matchId, botId));
  const replies = turns.filter((x) => x.role === 'assistant').length;
  const [peer] = await sql<{ name: string | null; birthdate: string | null; gender: string | null; bio: string | null }[]>`
    SELECT name, birthdate::text AS birthdate, gender, bio FROM users WHERE id = ${toId}`;

  // She picks the phone up and opens the conversation: «آنلاین», «آخرین بازدید» moves, and what he
  // wrote turns read. All of it before the model is asked, because that is the order a person does
  // it in.
  if (settings.ai.presence) {
    await touchSeen(botId).catch(() => undefined);
    await appearOnline(botId, 150).catch(() => undefined);
    await readUpTo(matchId, botId, toId).catch(() => undefined);
  }
  // Then, the first time, she looks at who it is — which tells him «X looked at your profile»
  // exactly as a real visit would.
  if (replies === 0) await noteProfileView(botId, toId).catch(() => undefined);

  // The ceiling on what all this costs has been reached: she is quiet for a quarter of an hour
  // rather than failing, and the panel shows why.
  if (!(await withinBudget())) {
    await setDue(matchId, botId, new Date(Date.now() + 15 * 60_000), 'reply');
    return;
  }

  const thread = await getThread(matchId, botId);
  const style = styleOf(bot);
  const askedAt = Date.now();
  const kind = 'reply';
  try {
    const written = await compose({
      bot,
      style,
      turns,
      peer: peer ?? null,
      replies,
      mode: 'reply',
      memory: thread,
      temperature: settings.ai.temperature,
      model: bot.model || settings.ai.model,
    });
    if (written.dropped) return void (await drop(matchId, botId, kind, written, log));

    await post({
      matchId,
      botId,
      toId,
      parts: written.parts,
      style,
      dueAt,
      quote: await quoted(matchId, botId, toId),
      presence: settings.ai.presence,
      since: askedAt,
    });

    await noteReply(matchId, botId, waiting.id, nextState(thread?.interest ?? 50, 0, thread?.state ?? 'active'));
    await spoke(botId, matchId, kind, written, settings.ai.presence);
    await redis.del(`ai:fail:${matchId}:${botId}`);
    // every dozen answers she writes the conversation down, so she still knows it next week
    await summarise(bot, matchId, toId, (thread?.replies ?? 0) + 1, settings.ai.summaryEvery, log).catch(() => undefined);
  } catch (e) {
    await failed(matchId, botId, toId, kind, e, Date.now() - askedAt, log);
    throw e;
  }
}

/**
 * She said the last thing, hours ago, and he never came back. People do write again — once, and
 * casually. Twice, or «کجایی؟», is somebody with nothing else going on.
 */
export async function followupTurn(matchId: string, botId: string, toId: string, dueAt = Date.now(), log?: Logger) {
  const bot = await liveBot(botId);
  if (!bot) return;
  const settings = await getSettings();
  const [m] = await sql<{ status: string; last_sender_id: string | null }[]>`
    SELECT m.status, m.last_sender_id FROM matches m
    JOIN match_members mm ON mm.match_id = m.id AND mm.user_id = ${botId} AND mm.peer_id = ${toId}
    WHERE m.id = ${matchId}`;
  if (!m || m.status !== 'active') return void (await setState(matchId, botId, 'blocked'));
  // he answered in the meantime, so there is nothing to come back to
  if (m.last_sender_id !== botId) return void (await clearDue(matchId, botId));
  const [blocked] = await sql`
    SELECT 1 FROM blocks WHERE (blocker_id = ${toId} AND blocked_id = ${botId}) OR (blocker_id = ${botId} AND blocked_id = ${toId})`;
  if (blocked) return void (await setState(matchId, botId, 'blocked'));

  const schedule = await scheduleFor(bot);
  if (asleepAt(schedule)) {
    await setDue(matchId, botId, new Date(nextWake(schedule).getTime() + (10 + Math.random() * 60) * 60_000), 'followup');
    return;
  }
  if (!(await withinBudget())) {
    await setDue(matchId, botId, new Date(Date.now() + 30 * 60_000), 'followup');
    return;
  }
  // the day's allowance for this profile, so a quiet evening does not turn into twenty messages
  if (!(await spend(`aifu:${botId}`, settings.ai.followupsPerDay))) return void (await releaseFollowup(matchId, botId));

  const turns = await history(matchId, botId, settings.ai.historyMessages);
  if (!turns.length) return void (await clearDue(matchId, botId));
  const [peer] = await sql<{ name: string | null; birthdate: string | null; gender: string | null; bio: string | null }[]>`
    SELECT name, birthdate::text AS birthdate, gender, bio FROM users WHERE id = ${toId}`;

  if (settings.ai.presence) {
    await touchSeen(botId).catch(() => undefined);
    await appearOnline(botId, 120).catch(() => undefined);
  }

  const style = styleOf(bot);
  const askedAt = Date.now();
  const kind = 'followup';
  try {
    const written = await compose({
      bot,
      style,
      turns,
      peer: peer ?? null,
      replies: turns.filter((x) => x.role === 'assistant').length,
      mode: 'followup',
      memory: await getThread(matchId, botId),
      ask: NUDGE_ASK,
      temperature: settings.ai.temperature,
      model: bot.model || settings.ai.model,
    });
    if (written.dropped) return void (await drop(matchId, botId, kind, written, log));

    // one message, never two: coming back twice in a row is the needy version of this
    await post({
      matchId,
      botId,
      toId,
      parts: written.parts.slice(0, 1),
      style,
      dueAt,
      quote: null,
      presence: settings.ai.presence,
      since: askedAt,
    });
    await clearDue(matchId, botId);
    await spoke(botId, matchId, kind, written, settings.ai.presence);
  } catch (e) {
    await failed(matchId, botId, toId, kind, e, Date.now() - askedAt, log);
    throw e;
  }
}

/**
 * Every so often: the conversations she said the last word in, hours ago, and might come back to
 * once. Interest is the filter — someone she was actually talking to, not someone who sent «سلام»
 * and vanished — and the day's allowance is per profile, so one quiet evening cannot turn into a
 * round of messages to everybody.
 */
export async function sweepFollowups(log?: Logger): Promise<number> {
  const { ai } = await getSettings();
  if (!ai.enabled || !hasLlmKey() || ai.followupsPerDay <= 0) return 0;
  const candidates = await dueFollowups({ minInterest: 60, afterHours: 8, limit: 100 });
  const mine = new Map<string, number>();
  let booked = 0;
  for (const c of candidates) {
    const spent = Number((await redis.get(`aifu:${c.bot_id}:${dayKey()}`)) ?? 0);
    if (spent + (mine.get(c.bot_id) ?? 0) >= ai.followupsPerDay) continue;
    const schedule = await scheduleFor({ user_id: c.bot_id, schedule: c.schedule as Partial<Schedule> });
    if (!(await bookFollowup(c.match_id, c.bot_id, nextNudgeAt(schedule)))) continue;
    mine.set(c.bot_id, (mine.get(c.bot_id) ?? 0) + 1);
    booked++;
  }
  if (booked) log?.info({ booked }, 'ai follow-ups booked');
  return booked;
}

/**
 * The first word to someone she has never spoken to: her card was in his deck and she wrote instead
 * of waiting. The conversation is created here, by this message, so nobody is ever shown an empty
 * chat waiting for her.
 *
 * Off unless an admin turns it on (`openersPerDay`), because it is the one thing in here that
 * reaches someone who did not ask for it.
 */
export async function openTurn(botId: string, toId: string, dueAt = Date.now(), log?: Logger) {
  const bot = await liveBot(botId);
  if (!bot) return;
  const settings = await getSettings();
  if (settings.ai.openersPerDay <= 0) return;

  const [him] = await sql<{ name: string | null; birthdate: string | null; gender: string | null; bio: string | null; status: string; is_ai: boolean }[]>`
    SELECT name, birthdate::text AS birthdate, gender, bio, status, is_ai FROM users WHERE id = ${toId}`;
  if (!him || him.status !== 'active' || him.is_ai) return;
  const [blocked] = await sql`
    SELECT 1 FROM blocks WHERE (blocker_id = ${toId} AND blocked_id = ${botId}) OR (blocker_id = ${botId} AND blocked_id = ${toId})`;
  if (blocked) return;
  // he wrote to her in the meantime, or someone else did: that is a conversation, not an opener
  const [already] = await sql`SELECT 1 FROM match_members WHERE user_id = ${botId} AND peer_id = ${toId}`;
  if (already) return;

  const schedule = await scheduleFor(bot);
  if (asleepAt(schedule)) {
    const at = nextWake(schedule).getTime() + (10 + Math.random() * 60) * 60_000;
    await enqueueAiTurn({ matchId: '', botId, toId, reason: 'open', dueAt: at }, at - Date.now());
    return;
  }
  if (!(await withinBudget())) return;
  if (!(await spend(`aiop:${botId}`, settings.ai.openersPerDay))) return;

  const style = styleOf(bot);
  const askedAt = Date.now();
  const kind = 'open';
  try {
    const written = await compose({
      bot,
      style,
      turns: [],
      peer: him,
      replies: 0,
      mode: 'open',
      ask: OPEN_ASK,
      temperature: settings.ai.temperature,
      model: bot.model || settings.ai.model,
    });
    if (written.dropped) {
      await logTurn({ botId, kind, prompt: written.prompt, error: written.dropped, latencyMs: written.latencyMs });
      return;
    }

    // she looked at his profile, which is how anyone ends up writing to a stranger
    if (settings.ai.presence) {
      await touchSeen(botId).catch(() => undefined);
      await appearOnline(botId, 120).catch(() => undefined);
    }
    await noteProfileView(botId, toId).catch(() => undefined);

    const matchId = await openConversation(botId, toId, 'message', { kind: 'message', by: botId });
    if (!matchId) return; // a conversation appeared between the check and here
    await openThread(matchId, botId, toId, { openedByBot: true });
    await post({
      matchId,
      botId,
      toId,
      parts: written.parts.slice(0, 1),
      style,
      dueAt,
      quote: null,
      presence: settings.ai.presence,
      since: askedAt,
    });
    await clearDue(matchId, botId);
    await spoke(botId, matchId, kind, written, settings.ai.presence);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : 'opener failed';
    await sql`UPDATE ai_bots SET last_error = ${msg}, updated_at = now() WHERE user_id = ${botId}`;
    await logTurn({ botId, kind, error: msg, latencyMs: Date.now() - askedAt });
    log?.warn({ botId, toId, err: msg }, 'ai opener failed');
    // his one opener is spent either way: nobody gets written to twice because the model was down
  }
}

/**
 * Every so often: a few people each profile might write to first. Each of them gets at most one of
 * these a fortnight from any profile, and never a second from the same one — `ai_openers` is what
 * remembers that, and the claim is what spends it.
 */
export async function sweepOpeners(log?: Logger): Promise<number> {
  const { ai } = await getSettings();
  if (!ai.enabled || !hasLlmKey() || ai.openersPerDay <= 0) return 0;
  const OPENER_DAYS = 14;
  let booked = 0;
  for (const bot of await liveBots()) {
    const spent = Number((await redis.get(`aiop:${bot.user_id}:${dayKey()}`)) ?? 0);
    const room = ai.openersPerDay - spent;
    if (room <= 0) continue;
    const schedule = await scheduleFor({ user_id: bot.user_id, schedule: bot.schedule as Partial<Schedule> });
    const targets = await openerTargets({
      botId: bot.user_id,
      gender: bot.gender,
      wants: bot.interested_in,
      limit: room,
      days: OPENER_DAYS,
    });
    for (const target of targets) {
      if (!(await claimOpener(target.id, bot.user_id, OPENER_DAYS))) continue;
      const at = nextNudgeAt(schedule).getTime();
      await enqueueAiTurn({ matchId: '', botId: bot.user_id, toId: target.id, reason: 'open', dueAt: at }, at - Date.now());
      booked++;
    }
  }
  if (booked) log?.info({ booked }, 'ai openers booked');
  return booked;
}

// ---- the pieces every turn shares -------------------------------------------------------------

type Turn = { role: 'assistant' | 'user'; content: string };

interface Composed {
  parts: string[];
  prompt: string;
  latencyMs: number;
  /** Set when nothing postable came out of two attempts; the reason is for the panel. */
  dropped?: string;
}

/**
 * Ask the model, look at what came back, and ask once more with a note if something was wrong. Only
 * a second bad answer is edited, and then as little as possible (validate.ts). Throws if the model
 * itself fails, so the caller can book another attempt.
 */
async function compose(opts: {
  bot: AiBotRow;
  style: Style;
  turns: Turn[];
  peer: Parameters<typeof systemPrompt>[0]['peer'];
  replies: number;
  mode: 'reply' | 'followup' | 'open';
  ask?: string;
  memory?: { summary: string; facts: Record<string, unknown> } | null;
  temperature: number;
  model: string;
}): Promise<Composed> {
  const started = Date.now();
  const prompt = systemPrompt({
    // real lines from the app's own users, which is what stops the model writing like a model
    voice: await voiceSamples(),
    me: {
      ...opts.bot,
      traits: normalizeTraits(opts.bot.traits),
      summary: opts.memory?.summary ?? '',
      facts: opts.memory?.facts ?? {},
    },
    style: opts.style,
    peer: opts.peer,
    replies: opts.replies,
    mode: opts.mode,
  });
  const messages = [
    { role: 'system' as const, content: prompt },
    ...opts.turns,
    ...(opts.ask ? [{ role: 'user' as const, content: opts.ask }] : []),
  ];
  const options = { model: opts.model, temperature: opts.temperature, maxTokens: replyTokens(opts.style) };
  const lastOwn = opts.turns.filter((x) => x.role === 'assistant').at(-1)?.content ?? null;
  const judge = (text: string) => verify(text, { style: opts.style, name: opts.bot.name, lastOwn });

  const raw = await askModel(messages, options);
  let text = unwrap(raw);
  let verdict = judge(text);
  if (!ok(verdict)) {
    // what a person does when what they typed is wrong: type it again. Once.
    const second = await askModel(
      [...messages, { role: 'assistant' as const, content: raw }, { role: 'user' as const, content: retryNote([...verdict.hard, ...verdict.soft]) }],
      options,
    );
    const alt = unwrap(second);
    const better = judge(alt);
    if (ok(better)) {
      text = alt;
      verdict = better;
    } else {
      // the second try was no better either: the smallest change that makes it postable
      text = repair(alt || text, opts.style);
      verdict = judge(text);
    }
  }
  const latencyMs = Date.now() - started;
  // a phone number, or «I am a bot», that survived two tries and the repair: she says nothing.
  if (verdict.hard.length || text.length < 2) {
    return { parts: [], prompt, latencyMs, dropped: verdict.hard[0] ?? 'جواب قابل استفاده‌ای نیامد' };
  }
  const parts = splitMessages(text, opts.style);
  if (!parts.length) throw new LlmError('nothing usable in the reply', 502);
  return { parts, prompt, latencyMs };
}

/** One call to the model, counted against the hourly and daily ceilings. */
async function askModel(...args: Parameters<typeof chat>): Promise<string> {
  await countCall();
  return chat(...args);
}

/**
 * Every `every` answers, she writes down what this conversation has been about. Sixteen messages of
 * history is not a memory: without this she forgets his job and what she told him last week, and
 * then contradicts herself.
 */
async function summarise(bot: AiBotRow, matchId: string, toId: string, replies: number, every: number, log?: Logger) {
  if (every <= 0 || replies % every !== 0) return;
  if (!(await withinBudget())) return;
  const thread = await getThread(matchId, bot.user_id);
  const turns = await history(matchId, bot.user_id, Math.max(30, every * 3));
  if (turns.length < 2) return; // nothing to write down yet
  const started = Date.now();
  const model = bot.model || (await getSettings()).ai.model;
  try {
    const raw = await askModel(
      [
        { role: 'system', content: `تو «${bot.name ?? 'یک کاربر'}» هستی و داری برای حافظهٔ خودت یادداشت می‌نویسی. فارسی و خیلی خلاصه.` },
        ...(thread?.summary ? [{ role: 'user' as const, content: `خلاصهٔ قبلی: ${thread.summary}` }] : []),
        ...turns,
        { role: 'user', content: SUMMARY_ASK },
      ],
      { model, temperature: 0.4, maxTokens: 400, timeoutMs: 45_000 },
    );
    const summary: string[] = [];
    const facts: Record<string, string> = {};
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (/^خلاصه\s*[:：]/.test(text)) summary.push(text.replace(/^خلاصه\s*[:：]/, '').trim());
      else if (/^نکته\s*[:：]/.test(text)) {
        const [key, ...rest] = text.replace(/^نکته\s*[:：]/, '').split(/[=:：]/);
        if (key?.trim() && rest.join(':').trim() && Object.keys(facts).length < 12) facts[key.trim().slice(0, 40)] = rest.join(':').trim().slice(0, 120);
      } else if (summary.length && text) summary.push(text);
    }
    const text = summary.join(' ').slice(0, 2000);
    if (!text && !Object.keys(facts).length) return;
    const [last] = await sql<{ id: string }[]>`SELECT max(id)::text AS id FROM messages WHERE match_id = ${matchId}`;
    await saveSummary(matchId, bot.user_id, text || (thread?.summary ?? ''), facts, last?.id ?? 0);
    await logTurn({ botId: bot.user_id, matchId, kind: 'summary', model, reply: text, latencyMs: Date.now() - started });
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 200) : 'summary failed';
    await logTurn({ botId: bot.user_id, matchId, kind: 'summary', model, error: msg, latencyMs: Date.now() - started });
    log?.warn({ botId: bot.user_id, matchId, err: msg }, 'ai summary failed');
  }
}

/**
 * «گفتگوی آزمایشی» in the panel: exactly what she would answer, without a real person on the other
 * side and without posting anything. The prompt comes back with it, because the prompt is the thing
 * an admin actually needs to see when a profile answers oddly.
 */
export async function dryRun(botId: string, text: string): Promise<{ prompt: string; parts: string[]; dropped?: string; latencyMs: number }> {
  const bot = await liveBot(botId);
  if (!bot) throw notFound('این پروفایل پیدا نشد یا خاموش است');
  const settings = await getSettings();
  const written = await compose({
    bot,
    style: styleOf(bot),
    turns: [{ role: 'user', content: text.slice(0, 1000) }],
    peer: { name: 'آزمایش', birthdate: null, gender: 'male', bio: null },
    replies: 0,
    mode: 'reply',
    temperature: settings.ai.temperature,
    model: bot.model || settings.ai.model,
  });
  return { prompt: written.prompt, parts: written.parts, dropped: written.dropped, latencyMs: written.latencyMs };
}

/** Posts what she wrote, each message behind «در حال نوشتن…» for about as long as typing it takes. */
async function post(opts: {
  matchId: string;
  botId: string;
  toId: string;
  parts: string[];
  style: Style;
  dueAt: number;
  quote: string | null;
  presence: boolean;
  since: number;
}) {
  // reading a message and starting to type are not the same instant: a second or two of silence
  // sits between them, minus however long the model already took
  if (opts.presence) await sleep(1_200 + Math.random() * 2_800 - (Date.now() - opts.since));
  for (const [i, body] of opts.parts.entries()) {
    // a second message is a thought that came after the first, so it comes a moment later
    if (i > 0) await sleep(1_000 + Math.floor(Math.random() * 2_000));
    if (opts.presence) await typeFor(opts.matchId, opts.botId, opts.toId, typingTime(body));
    await insertMessage(opts.matchId, opts.botId, opts.toId, {
      kind: 'text',
      body,
      media: null,
      // only the first message quotes; a second message of her own is never a reply to him
      replyTo: i === 0 ? opts.quote : null,
      // derived from the booking, so running the same turn twice writes over the same row
      clientId: `ai-${opts.matchId}-${opts.dueAt}-${i}`,
    });
  }
}

/** She said something: her counters, the log, and a little longer on her phone. */
async function spoke(botId: string, matchId: string, kind: string, written: Composed, presence: boolean) {
  await sql`
    UPDATE ai_bots SET replies = replies + 1, last_reply_at = now(), last_error = NULL, updated_at = now()
    WHERE user_id = ${botId}`;
  await logTurn({ botId, matchId, kind, prompt: written.prompt, reply: written.parts.join(' / '), latencyMs: written.latencyMs });
  // she stays on her phone a little longer, then goes grey on her own (the key is never deleted)
  if (presence) await appearOnline(botId, 60 + Math.random() * 180).catch(() => undefined);
}

/** Two attempts and a repair produced nothing she could send. The panel is told why. */
async function drop(matchId: string, botId: string, kind: string, written: Composed, log?: Logger) {
  await sql`UPDATE ai_bots SET last_error = ${written.dropped!}, updated_at = now() WHERE user_id = ${botId}`;
  await logTurn({ botId, matchId, kind, prompt: written.prompt, error: written.dropped, latencyMs: written.latencyMs });
  await clearDue(matchId, botId);
  log?.warn({ botId, matchId, why: written.dropped }, 'ai turn dropped');
}

/**
 * The model failed. Try again in a few minutes — but not for ever: a model that is down should not
 * have every conversation knocking on it every ten minutes all day.
 */
async function failed(matchId: string, botId: string, toId: string, kind: string, e: unknown, latencyMs: number, log?: Logger) {
  const msg = e instanceof Error ? e.message.slice(0, 300) : 'turn failed';
  await sql`UPDATE ai_bots SET last_error = ${msg}, updated_at = now() WHERE user_id = ${botId}`;
  await logTurn({ botId, matchId, kind, error: msg, latencyMs });
  const key = `ai:fail:${matchId}:${botId}`;
  const counted = await redis.multi().incr(key).expire(key, 3 * 3600).exec();
  if (Number(counted?.[0]?.[1] ?? 0) <= FAIL_LIMIT) {
    await setDue(matchId, botId, new Date(Date.now() + 10 * 60_000), kind === 'followup' ? 'followup' : 'reply');
  }
  log?.warn({ botId, matchId, toId, err: msg }, 'ai turn failed');
}

/**
 * One of today's allowance, Tehran time. Returns false when it is spent — and does not spend one in
 * that case, so tomorrow starts whole.
 */
async function spend(prefix: string, perDay: number): Promise<boolean> {
  if (perDay <= 0) return false;
  const key = `${prefix}:${dayKey()}`;
  const used = Number((await redis.get(key)) ?? 0);
  if (used >= perDay) return false;
  await redis.multi().incr(key).expire(key, 2 * 86400).exec();
  return true;
}

/**
 * Which of his messages her answer hangs under. People quote when they are answering one of several
 * things said at them, and now and then out of habit — so: always when he wrote more than once
 * since her last answer (the first of that run, the one being answered), otherwise rarely.
 */
async function quoted(matchId: string, botId: string, toId: string): Promise<string | null> {
  const rows = await sql<{ id: string }[]>`
    SELECT id::text AS id FROM messages
    WHERE match_id = ${matchId} AND NOT ghost AND deleted_at IS NULL AND kind = 'text' AND sender_id = ${toId}
      AND id > coalesce((SELECT max(id) FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId}), 0)
    ORDER BY id`;
  if (rows.length > 1) return rows[0]!.id;
  if (rows.length === 1 && Math.random() < 0.25) return rows[0]!.id;
  return null;
}
