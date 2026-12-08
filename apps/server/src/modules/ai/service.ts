/**
 * Profiles the app runs itself. An AI profile is an ordinary user row (`is_ai`) with a persona in
 * `ai_bots`; when someone writes to one, the worker asks the model for an answer and posts it as
 * that profile, so from the other side it is simply someone replying.
 */
import type { Logger } from 'pino';
import { sql } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inviteCode, uuidv7 } from '../../lib/ids.js';
import { chat, hasLlmKey, LlmError } from '../../lib/llm.js';
import { enqueue } from '../../lib/queue.js';
import { birthdateForAge, normalizeText } from '../../lib/text.js';
import { invalidateUser } from '../auth/guard.js';
import { insertMessage } from '../chat/routes.js';
import { noteProfileView } from '../chat/service.js';
import { getSettings } from '../settings/settings.js';
import { nextReplyAt } from './behaviour.js';
import { normalizeStyle, normalizeTraits, type Style, type Traits } from './character.js';
import { replyTokens, retryNote, systemPrompt } from './prompt.js';
import { ok, repair, splitMessages, unwrap, verify } from './validate.js';
import { appearOnline, readUpTo, sleep, touchSeen, typeFor, typingTime } from './presence.js';
import { asleepAt, nextWake, normalizeSchedule, type Schedule } from './schedule.js';

export interface AiBotRow {
  user_id: string;
  persona: string;
  /** Her facts and habits; `{}` means «derive it» (see character.ts). */
  traits: Traits;
  /** How she writes; `{}` means «derive it from the seed». */
  style: Partial<Style>;
  /** Her own hours, Tehran time; `{}` means «derive them» (see schedule.ts). */
  schedule: Partial<Schedule>;
  /** Keeps anything random about her the same after a restart. */
  seed: number;
  model: string;
  enabled: boolean;
  replies: number;
  last_reply_at: Date | null;
  last_error: string | null;
  name: string | null;
  gender: 'male' | 'female' | null;
  birthdate: string | null;
  bio: string | null;
  marital_status: string | null;
  interested_in: 'male' | 'female' | 'everyone' | null;
  status: string;
  discoverable: boolean;
  photo_count: number;
  last_active_at: Date;
  created_at: Date;
}

export interface NewAiBot {
  name: string;
  gender: 'male' | 'female';
  age: number;
  interestedIn?: 'male' | 'female' | 'everyone';
  bio?: string | null;
  maritalStatus?: string | null;
  persona?: string;
  traits?: Traits;
  style?: Partial<Style>;
  schedule?: Partial<Schedule>;
  model?: string;
  enabled?: boolean;
}

/**
 * Creates the user row and its persona. No telegram_id, so nobody can log in as it; `can_dm` stays
 * false, so the bot never tries to message it.
 */
export async function createBot(input: NewAiBot, adminId: string | null): Promise<string> {
  const name = normalizeText(input.name);
  if (name.length < 2) throw badRequest('نام کوتاه است');
  const id = uuidv7();
  for (let attempt = 0; attempt < 5; attempt++) {
    const inserted = await sql`
      INSERT INTO users (id, ref_code, status, is_ai, name, gender, birthdate, interested_in, bio, marital_status,
                         discoverable, verified, verified_at, activated_at, last_active_at)
      VALUES (${id}, ${inviteCode()}, 'active', true, ${name}, ${input.gender}, ${birthdateForAge(input.age)},
              ${input.interestedIn ?? (input.gender === 'male' ? 'female' : 'male')},
              ${input.bio ? normalizeText(input.bio) : null}, ${input.maritalStatus ?? null}, true, true, now(), now(), now())
      ON CONFLICT (ref_code) DO NOTHING
      RETURNING id`;
    if (!inserted.length) continue; // invite-code collision: try another
    await sql`
      INSERT INTO ai_bots (user_id, persona, traits, style, schedule, model, enabled, created_by)
      VALUES (${id}, ${input.persona ? normalizeText(input.persona) : ''},
              ${sql.json((input.traits ?? {}) as never)}, ${sql.json((input.style ?? {}) as never)},
              ${sql.json((input.schedule ?? {}) as never)},
              ${input.model ?? ''}, ${input.enabled ?? true}, ${adminId})`;
    await invalidateUser(id);
    return id;
  }
  throw conflict('could not allocate a code for the profile');
}

export async function listBots(): Promise<AiBotRow[]> {
  return sql<AiBotRow[]>`
    SELECT b.*, u.name, u.gender, u.birthdate::text AS birthdate, u.bio, u.marital_status, u.interested_in,
           u.status, u.discoverable, u.photo_count, u.last_active_at, u.created_at
    FROM ai_bots b JOIN users u ON u.id = b.user_id
    ORDER BY b.created_at DESC`;
}

export async function getBot(userId: string): Promise<AiBotRow> {
  const [row] = await sql<AiBotRow[]>`
    SELECT b.*, u.name, u.gender, u.birthdate::text AS birthdate, u.bio, u.marital_status, u.interested_in,
           u.status, u.discoverable, u.photo_count, u.last_active_at, u.created_at
    FROM ai_bots b JOIN users u ON u.id = b.user_id WHERE b.user_id = ${userId}`;
  if (!row) throw notFound('این پروفایل پیدا نشد');
  return row;
}

export interface BotPatch {
  name?: string;
  gender?: 'male' | 'female';
  age?: number;
  interestedIn?: 'male' | 'female' | 'everyone';
  bio?: string | null;
  maritalStatus?: string | null;
  persona?: string;
  traits?: Traits;
  style?: Partial<Style>;
  schedule?: Partial<Schedule>;
  model?: string;
  enabled?: boolean;
  discoverable?: boolean;
}

export async function updateBot(userId: string, patch: BotPatch): Promise<AiBotRow> {
  await getBot(userId);
  const user: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const name = normalizeText(patch.name);
    if (name.length < 2) throw badRequest('نام کوتاه است');
    user.name = name;
  }
  if (patch.gender !== undefined) user.gender = patch.gender;
  if (patch.age !== undefined) user.birthdate = birthdateForAge(patch.age);
  if (patch.interestedIn !== undefined) user.interested_in = patch.interestedIn;
  if (patch.bio !== undefined) user.bio = patch.bio ? normalizeText(patch.bio) : null;
  if (patch.maritalStatus !== undefined) user.marital_status = patch.maritalStatus;
  if (patch.discoverable !== undefined) user.discoverable = patch.discoverable;
  // switched off: it also stops being shown to anyone
  if (patch.enabled === false) user.discoverable = false;
  if (Object.keys(user).length) await sql`UPDATE users SET ${sql(user)}, updated_at = now() WHERE id = ${userId}`;

  const bot: Record<string, unknown> = {};
  if (patch.persona !== undefined) bot.persona = normalizeText(patch.persona);
  if (patch.traits !== undefined) bot.traits = sql.json(normalizeTraits(patch.traits) as never);
  if (patch.style !== undefined) bot.style = sql.json(patch.style as never);
  if (patch.schedule !== undefined) bot.schedule = sql.json(patch.schedule as never);
  if (patch.model !== undefined) bot.model = patch.model;
  if (patch.enabled !== undefined) bot.enabled = patch.enabled;
  if (Object.keys(bot).length) await sql`UPDATE ai_bots SET ${sql(bot)}, updated_at = now() WHERE user_id = ${userId}`;

  await invalidateUser(userId);
  return getBot(userId);
}

/** Deletes the profile the way a user deletion works: conversations close, photos go. */
export async function deleteBot(userId: string) {
  await getBot(userId);
  const { deleteAccount } = await import('../users/lifecycle.js');
  await deleteAccount(userId);
  await sql`DELETE FROM ai_bots WHERE user_id = ${userId}`;
}

// ---- answering --------------------------------------------------------------------------------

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

/**
 * The peer of this conversation is an AI profile and someone just wrote to it: book a reply for
 * whenever a person would get round to it — minutes if she is up, the morning if she is asleep.
 * Called from the message path, so it must never throw into the sender's request.
 */
export async function maybeScheduleReply(matchId: string, senderId: string, peerId: string) {
  const [bot] = await sql<{ user_id: string; schedule: Partial<Schedule> }[]>`
    SELECT b.user_id, b.schedule FROM ai_bots b JOIN users u ON u.id = b.user_id
    WHERE b.user_id = ${peerId} AND b.enabled AND u.status = 'active' AND u.is_ai`;
  if (!bot) return;
  const { ai } = await getSettings();
  if (!ai.enabled || !hasLlmKey()) return;
  const [spoken] = await sql`
    SELECT 1 FROM messages WHERE match_id = ${matchId} AND sender_id = ${peerId} AND NOT ghost LIMIT 1`;
  const due = nextReplyAt(await scheduleFor(bot), { firstReply: !spoken });
  await bookReply(matchId, peerId, senderId, due.at);
}

/**
 * One queue entry per due time. The id is derived from it, so a retry of the same booking can never
 * become a second answer, and two messages that arrive a minute apart share the one answer.
 */
async function bookReply(matchId: string, botId: string, toId: string, at: Date, deferrals = 0) {
  const dueAt = at.getTime();
  await enqueue(
    { name: 'ai-reply', matchId, botId, toId, dueAt, deferrals },
    Math.max(0, dueAt - Date.now()),
    `ai-reply-${matchId}-${dueAt}`,
  );
}

/**
 * Worker side: ask the model and post the answer. Does nothing when the person has meanwhile left
 * the conversation, blocked the profile, or the profile already answered last.
 */
export async function replyAsBot(matchId: string, botId: string, toId: string, log?: Logger, job: { dueAt?: number; deferrals?: number } = {}) {
  const [bot] = await sql<AiBotRow[]>`
    SELECT b.*, u.name, u.gender, u.birthdate::text AS birthdate, u.bio, u.marital_status, u.interested_in,
           u.status, u.discoverable, u.photo_count, u.last_active_at, u.created_at
    FROM ai_bots b JOIN users u ON u.id = b.user_id
    WHERE b.user_id = ${botId} AND b.enabled AND u.status = 'active' AND u.is_ai`;
  if (!bot) return;
  const [m] = await sql<{ status: string; last_sender_id: string | null }[]>`
    SELECT m.status, m.last_sender_id FROM matches m
    JOIN match_members mm ON mm.match_id = m.id AND mm.user_id = ${botId} AND mm.peer_id = ${toId}
    WHERE m.id = ${matchId}`;
  if (!m || m.status !== 'active') return;
  const [blocked] = await sql`
    SELECT 1 FROM blocks WHERE (blocker_id = ${toId} AND blocked_id = ${botId}) OR (blocker_id = ${botId} AND blocked_id = ${toId})`;
  if (blocked) return;

  const settings = await getSettings();
  // Nothing of theirs left unanswered: either they never wrote, or an earlier booking already
  // covered it. Asking «did the profile speak last?» instead loses a message that arrived while
  // the previous answer was being written.
  const [waiting] = await sql`
    SELECT 1 FROM messages
    WHERE match_id = ${matchId} AND sender_id = ${toId} AND NOT ghost AND deleted_at IS NULL
      AND id > coalesce((SELECT max(id) FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId}), 0)
    LIMIT 1`;
  if (!waiting) return;

  // The hour moved under the booking (a retry, a restart, a changed setting): she is in bed now,
  // so it waits for the morning instead of answering at 03:00.
  const schedule = await scheduleFor(bot);
  if (asleepAt(schedule) && (job.deferrals ?? 0) < 3) {
    const wake = nextWake(schedule);
    await bookReply(matchId, botId, toId, new Date(wake.getTime() + (10 + Math.random() * 60) * 60_000), (job.deferrals ?? 0) + 1);
    return;
  }

  const [peer] = await sql<{ name: string | null; birthdate: string | null; gender: string | null; bio: string | null }[]>`
    SELECT name, birthdate::text AS birthdate, gender, bio FROM users WHERE id = ${toId}`;
  // Enough is enough: after so many messages to one person the profile simply stops answering.
  if (settings.ai.maxMessages > 0) {
    const [sent] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM (SELECT 1 FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId} AND kind = 'text'
            LIMIT ${settings.ai.maxMessages + 1}) t`;
    if ((sent?.n ?? 0) >= settings.ai.maxMessages) return;
  }
  const turns = await history(matchId, botId, settings.ai.historyMessages);
  if (!turns.length) return;
  const replies = turns.filter((x) => x.role === 'assistant').length;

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
  try {
    const messages = [
      {
        role: 'system' as const,
        content: systemPrompt({
          me: { ...bot, traits: normalizeTraits(bot.traits) },
          style,
          peer: peer ?? null,
          replies,
        }),
      },
      ...turns,
    ];
    const options = { model, temperature: settings.ai.temperature, maxTokens: replyTokens(style) };
    const lastOwn = turns.filter((m) => m.role === 'assistant').at(-1)?.content ?? null;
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
      // a phone number or «I am a bot» that survived two tries and the repair: she says nothing,
      // and the panel is told why. Throwing here would only have the queue try the same thing again.
      const why = verdict.hard[0] ?? 'جواب قابل استفاده‌ای نیامد';
      await sql`UPDATE ai_bots SET last_error = ${why}, updated_at = now() WHERE user_id = ${botId}`;
      log?.warn({ botId, matchId, why }, 'ai reply dropped');
      return;
    }
    const parts = splitMessages(text, style);
    if (!parts.length) throw new LlmError('nothing usable in the reply', 502);
    const quote = await quoted(matchId, botId, toId);
    // reading a message and starting to type are not the same instant: a second or two of silence
    // sits between them, minus however long the model already took
    if (settings.ai.presence) await sleep(1_200 + Math.random() * 2_800 - (Date.now() - askedAt));
    const due = job.dueAt ?? askedAt;
    for (const [i, body] of parts.entries()) {
      // a second message is a thought that came after the first, so it comes a moment later
      if (i > 0) await sleep(1_000 + Math.floor(Math.random() * 2_000));
      // and either way, they see «در حال نوشتن…» first, for about as long as typing it would take
      if (settings.ai.presence) await typeFor(matchId, botId, toId, typingTime(body));
      await insertMessage(matchId, botId, toId, {
        kind: 'text',
        body,
        media: null,
        // only the first message quotes; a follow-up of your own is never a reply to them
        replyTo: i === 0 ? quote : null,
        // derived from the booking, so a queue retry writes over the same row instead of a second message
        clientId: `ai-${matchId}-${due}-${i}`,
      });
    }
    await sql`
      UPDATE ai_bots SET replies = replies + 1, last_reply_at = now(), last_error = NULL, updated_at = now()
      WHERE user_id = ${botId}`;
    // she stays on her phone a little longer, then goes grey on its own (the key is never deleted)
    if (settings.ai.presence) await appearOnline(botId, 60 + Math.random() * 180).catch(() => undefined);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : 'reply failed';
    await sql`UPDATE ai_bots SET last_error = ${msg}, updated_at = now() WHERE user_id = ${botId}`;
    log?.warn({ botId, matchId, err: msg }, 'ai reply failed');
    throw e; // let the queue retry it
  }
}

/**
 * Which of their messages this answer hangs under. People quote when they are answering one of
 * several things said at them, and now and then out of habit — so: always when they wrote more than
 * once since the last answer (the first of that run, the one being answered), otherwise rarely.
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

/** A quick end-to-end check for the panel: does the key work, does this model answer? */
export async function testModel(model: string): Promise<string> {
  return chat(
    [
      { role: 'system', content: 'فارسی و کوتاه جواب بده.' },
      { role: 'user', content: 'سلام! یک جمله‌ی کوتاه بگو تا بدونم کار می‌کنی.' },
    ],
    { model, maxTokens: 80, timeoutMs: 30_000 },
  );
}
