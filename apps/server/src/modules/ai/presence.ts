/**
 * The traces a person leaves around a message, which a profile the app runs has never left: the
 * green dot while it is answering, the two blue ticks on what it just read, «در حال نوشتن…» for
 * about as long as typing would take, and «آخرین بازدید» moving.
 *
 * The app already draws all four from data it has (`online:<id>` in Redis, `match_members.last_read_id`
 * plus the `message.read` event, the `typing` event, and `users.last_active_at`), so nothing in the
 * mini app changes — these profiles simply start producing what a real keyboard produces.
 */
import { sql } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import { invalidateUser } from '../auth/guard.js';
import { publishToUser } from '../realtime/bus.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * «آنلاین» for a while. Only the presence key is written — deliberately **not** the `onl:<bucket>`
 * HyperLogLog that `markOnline()` in realtime/hub.ts also writes, because the admin dashboard
 * counts that as "online now" and profiles the app runs must not inflate it (modules/admin/stats.ts).
 *
 * It is never deleted either: it lapses on its own, the same way a person who puts the phone down
 * fades to grey a minute later rather than vanishing the instant they stop typing.
 */
export async function appearOnline(botId: string, seconds = 90) {
  await redis.set(`online:${botId}`, '1', 'EX', Math.max(20, Math.min(900, Math.round(seconds))));
}

/**
 * Opens the conversation: everything the other person has sent is marked read, which is what turns
 * their ticks blue. Returns the id it read up to, or null when there was nothing new.
 */
export async function readUpTo(matchId: string, botId: string, peerId: string): Promise<string | null> {
  const [row] = await sql<{ last_read_id: string }[]>`
    UPDATE match_members
    SET last_read_id = GREATEST(
          last_read_id,
          coalesce((SELECT max(id) FROM messages WHERE match_id = ${matchId} AND sender_id = ${peerId} AND NOT ghost), 0)
        ),
        unread_count = 0
    WHERE match_id = ${matchId} AND user_id = ${botId}
    RETURNING last_read_id`;
  if (!row || row.last_read_id === '0') return null;
  await publishToUser(peerId, { type: 'message.read', data: { matchId, userId: botId, upTo: row.last_read_id } });
  return row.last_read_id;
}

/**
 * «در حال نوشتن…» on the other person's screen, the same event a real keyboard sends. The app
 * stops showing it after 4 seconds, so a longer wait is kept alive by sending it again.
 */
export async function typeFor(matchId: string, botId: string, peerId: string, ms: number) {
  const until = Date.now() + ms;
  do {
    await publishToUser(peerId, { type: 'typing', data: { matchId, userId: botId } });
    await sleep(Math.min(3_000, until - Date.now()));
  } while (Date.now() < until);
}

/** Roughly how long someone takes to type this on a phone, with a floor and a ceiling. */
export const typingTime = (text: string) => Math.min(9_000, 900 + [...text].length * 90);

/**
 * «آخرین بازدید» moves, at most once every five minutes per profile — the same throttle real users
 * get in users/activity.ts. The DAU HyperLogLog that `touchActivity()` also writes is left alone:
 * these profiles are not users, and the daily numbers must stay honest.
 */
export async function touchSeen(botId: string) {
  const fresh = await redis.set(`ai:seen:${botId}`, '1', 'EX', 300, 'NX');
  if (fresh !== 'OK') return;
  await sql`UPDATE users SET last_active_at = now() WHERE id = ${botId}`;
  await invalidateUser(botId);
}
