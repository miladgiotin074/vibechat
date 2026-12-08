/**
 * Profiles the app runs itself. An AI profile is an ordinary user row (`is_ai`) with a character
 * sheet in `ai_bots`; when someone writes to one, the worker asks the model for an answer and posts
 * it as that profile, so from the other side it is simply someone replying.
 *
 * This file is the profiles themselves — making them, dressing them, switching them off. The
 * conversations are in reply.ts, what she remembers in memory.ts, and when she answers in
 * behaviour.ts.
 */
import { sql } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inviteCode, uuidv7 } from '../../lib/ids.js';
import { chat } from '../../lib/llm.js';
import { birthdateForAge, normalizeText } from '../../lib/text.js';
import { invalidateUser } from '../auth/guard.js';
import { normalizeTraits, type Style, type Traits } from './character.js';
import { closeThreadsOf } from './memory.js';
import type { Schedule } from './schedule.js';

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
  await closeThreadsOf(userId);
  const { deleteAccount } = await import('../users/lifecycle.js');
  await deleteAccount(userId);
  await sql`DELETE FROM ai_bots WHERE user_id = ${userId}`;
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
