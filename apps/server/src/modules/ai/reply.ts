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
import { redis } from '../../lib/redis.js';
import { containsContactInfo } from '../../lib/text.js';
import { insertMessage } from '../chat/routes.js';
import { noteProfileView } from '../chat/service.js';
import { getSettings } from '../settings/settings.js';
import { ASKS_FOR_CONTACT, clampInterest, nextReplyAt, nextState, scoreMessage, shouldIgnore, type ThreadState } from './behaviour.js';
import { normalizeStyle, normalizeTraits, type Style } from './character.js';
import { clearDue, logTurn, moveInterest, noteIgnored, noteReply, openThread, setDue, setState, type Claim } from './memory.js';
import { appearOnline, readUpTo, sleep, touchSeen, typeFor, typingTime } from './presence.js';
import { replyTokens, retryNote, systemPrompt } from './prompt.js';
import { asleepAt, nextWake, normalizeSchedule, type Schedule } from './schedule.js';
import { type AiBotRow } from './service.js';
import { ok, repair, splitMessages, unwrap, verify } from './validate.js';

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
  if (claim.due_reason !== 'reply') return; // follow-ups and openers have their own paths
  await replyTurn(claim.match_id, claim.bot_id, claim.peer_id, new Date(claim.due_at).getTime(), log);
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

  const model = bot.model || settings.ai.model;
  const style = styleOf(bot);
  const askedAt = Date.now();
  let prompt = '';
  try {
    prompt = systemPrompt({ me: { ...bot, traits: normalizeTraits(bot.traits) }, style, peer: peer ?? null, replies });
    const messages = [{ role: 'system' as const, content: prompt }, ...turns];
    const options = { model, temperature: settings.ai.temperature, maxTokens: replyTokens(style) };
    const lastOwn = turns.filter((t) => t.role === 'assistant').at(-1)?.content ?? null;
    const judge = (text: string) => verify(text, { style, name: bot.name, lastOwn });

    const raw = await chat(messages, options);
    let text = unwrap(raw);
    let verdict = judge(text);
    if (!ok(verdict)) {
      // what a person does when what they typed is wrong: type it again. Once.
      const second = await chat(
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
        text = repair(alt || text, style);
        verdict = judge(text);
      }
    }
    if (verdict.hard.length || text.length < 2) {
      // a phone number, or «I am a bot», that survived two tries and the repair: she says nothing,
      // and the panel is told why. Trying again would only produce the same thing.
      const why = verdict.hard[0] ?? 'جواب قابل استفاده‌ای نیامد';
      await sql`UPDATE ai_bots SET last_error = ${why}, updated_at = now() WHERE user_id = ${botId}`;
      await logTurn({ botId, matchId, kind: 'reply', model, prompt, reply: text, error: why, latencyMs: Date.now() - askedAt });
      await clearDue(matchId, botId);
      log?.warn({ botId, matchId, why }, 'ai reply dropped');
      return;
    }

    const parts = splitMessages(text, style);
    if (!parts.length) throw new LlmError('nothing usable in the reply', 502);
    const quote = await quoted(matchId, botId, toId);
    // reading a message and starting to type are not the same instant: a second or two of silence
    // sits between them, minus however long the model already took
    if (settings.ai.presence) await sleep(1_200 + Math.random() * 2_800 - (Date.now() - askedAt));
    for (const [i, body] of parts.entries()) {
      // a second message is a thought that came after the first, so it comes a moment later
      if (i > 0) await sleep(1_000 + Math.floor(Math.random() * 2_000));
      // and either way, he sees «در حال نوشتن…» first, for about as long as typing it would take
      if (settings.ai.presence) await typeFor(matchId, botId, toId, typingTime(body));
      await insertMessage(matchId, botId, toId, {
        kind: 'text',
        body,
        media: null,
        // only the first message quotes; a follow-up of your own is never a reply to him
        replyTo: i === 0 ? quote : null,
        // derived from the booking, so running the same turn twice writes over the same row
        clientId: `ai-${matchId}-${dueAt}-${i}`,
      });
    }

    const [thread] = await sql<{ interest: number; ignored: number; state: ThreadState }[]>`
      SELECT interest, ignored, state FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    await noteReply(matchId, botId, waiting.id, nextState(thread?.interest ?? 50, 0, thread?.state ?? 'active'));
    await sql`
      UPDATE ai_bots SET replies = replies + 1, last_reply_at = now(), last_error = NULL, updated_at = now()
      WHERE user_id = ${botId}`;
    await logTurn({ botId, matchId, kind: 'reply', model, prompt, reply: parts.join(' / '), latencyMs: Date.now() - askedAt });
    await redis.del(`ai:fail:${matchId}:${botId}`);
    // she stays on her phone a little longer, then goes grey on her own (the key is never deleted)
    if (settings.ai.presence) await appearOnline(botId, 60 + Math.random() * 180).catch(() => undefined);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : 'reply failed';
    await sql`UPDATE ai_bots SET last_error = ${msg}, updated_at = now() WHERE user_id = ${botId}`;
    await logTurn({ botId, matchId, kind: 'reply', model, prompt, error: msg, latencyMs: Date.now() - askedAt });
    // Try again in a few minutes — but not for ever: a model that is down should not have every
    // conversation knocking on it every ten minutes all day.
    const key = `ai:fail:${matchId}:${botId}`;
    const counted = await redis.multi().incr(key).expire(key, 3 * 3600).exec();
    const fails = Number(counted?.[0]?.[1] ?? 0);
    if (fails <= FAIL_LIMIT) await setDue(matchId, botId, new Date(Date.now() + 10 * 60_000), 'reply');
    log?.warn({ botId, matchId, err: msg }, 'ai reply failed');
    throw e;
  }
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
