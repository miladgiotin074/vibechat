/**
 * How the women on this app actually write.
 *
 * Hand-written examples in a prompt are a guess at Persian chat, and a model asked to be
 * «محاوره‌ای» produces what it thinks that means: correct, even, and faintly literary. The app has
 * something better — thousands of real messages — so the examples the model copies come from there.
 *
 * What is taken is deliberately thin: short text messages from women's own accounts, never from the
 * profiles the app runs, stripped of anything that could identify anybody, with no sender, no
 * conversation and no order. The result is a bag of turns of phrase, cached for an hour, used only
 * to show the model what this register looks like.
 */
import { sql } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';

const KEY = 'ai:voice';
const TTL_S = 3600;

/** Long enough to have a shape, short enough to be nobody's story. */
const MIN_CHARS = 6;
const MAX_CHARS = 70;

/** Anything that could point at a person, a place to meet, or a way to be contacted. */
const IDENTIFYING = /\d|[۰-۹٠-٩]|@|https?:|www\.|t\.me|\*{3,}|[A-Za-z]{4,}/;

/**
 * A line is only useful as a style sample if it carries tone rather than content, and short enough
 * that it is a turn of phrase rather than anybody's story.
 */
function usable(body: string): boolean {
  const text = body.trim();
  if (text.length < MIN_CHARS || text.length > MAX_CHARS) return false;
  if (IDENTIFYING.test(text)) return false;
  if (text.includes('\n')) return false;
  return /[\p{Script=Arabic}]{3,}/u.test(text);
}

/**
 * Real messages, in the register the app is actually written in. Sampled across many accounts (one
 * line per woman at most) so no single person's way of writing becomes every profile's.
 */
async function sample(limit: number): Promise<string[]> {
  // One line per woman (her latest), then the most recent of those: the register as it is being
  // written now, not as it was two months ago. Runs once an hour behind the cache below.
  const rows = await sql<{ body: string }[]>`
    SELECT t.body FROM (
      SELECT DISTINCT ON (m.sender_id) m.sender_id, m.body, m.id
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.kind = 'text'
        AND NOT m.ghost
        AND m.deleted_at IS NULL
        AND m.created_at > now() - interval '60 days'
        AND length(m.body) BETWEEN ${MIN_CHARS} AND ${MAX_CHARS}
        AND u.gender = 'female'
        AND NOT u.is_ai
        AND u.status = 'active'
      ORDER BY m.sender_id, m.id DESC
    ) t
    ORDER BY t.id DESC
    LIMIT ${limit * 4}`;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const text = (row.body ?? '').trim();
    if (!usable(text) || seen.has(text)) continue;
    seen.add(text);
    lines.push(text);
    if (lines.length >= limit) break;
  }
  return lines;
}

/**
 * The lines the prompt shows the model, cached for an hour. An empty list is a perfectly good
 * answer — a new app has nothing to learn from yet, and prompt.ts falls back to its own examples.
 */
export async function voiceSamples(limit = 14): Promise<string[]> {
  const cached = await redis.get(KEY);
  if (cached) {
    try {
      const lines = JSON.parse(cached) as string[];
      if (Array.isArray(lines)) return lines.slice(0, limit);
    } catch {
      /* rewrite it below */
    }
  }
  const lines = await sample(limit).catch(() => []);
  await redis.set(KEY, JSON.stringify(lines), 'EX', TTL_S);
  return lines;
}

/** Drops the cache, so the next turn samples again (used by the panel's «نمونه‌های لحن»). */
export async function forgetVoiceSamples() {
  await redis.del(KEY);
}
