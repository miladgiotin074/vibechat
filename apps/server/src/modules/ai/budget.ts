/**
 * What all of this costs. Every profile answering every message, retrying once when the first
 * answer was wrong, summarising every dozen turns and now and then writing to someone first adds up
 * to a bill that nobody chose — so there is a ceiling, by the hour and by the day.
 *
 * When it is reached the profiles go quiet rather than fail: a turn that cannot be paid for is
 * booked again a quarter of an hour later, and the panel shows the counters, so an admin can see why the
 * app has gone quiet and raise the ceiling if that is what they want.
 */
import { dayKey, redis } from '../../lib/redis.js';
import { getSettings } from '../settings/settings.js';

const hourKey = () => `aicalls:h:${Math.floor(Date.now() / 3_600_000)}`;
const dailyKey = () => `aicalls:d:${dayKey()}`;

export interface Usage {
  hour: number;
  day: number;
  perHour: number;
  perDay: number;
}

export async function usage(): Promise<Usage> {
  const { ai } = await getSettings();
  const [hour, day] = await redis.mget(hourKey(), dailyKey());
  return { hour: Number(hour ?? 0), day: Number(day ?? 0), perHour: ai.callsPerHour, perDay: ai.callsPerDay };
}

/** Whether there is room for another call. A ceiling of 0 means «no ceiling». */
export async function withinBudget(): Promise<boolean> {
  const u = await usage();
  if (u.perHour > 0 && u.hour >= u.perHour) return false;
  if (u.perDay > 0 && u.day >= u.perDay) return false;
  return true;
}

/** One call made. Counted after the fact, so a call is never lost to a race on the counter. */
export async function countCall() {
  const hour = hourKey();
  const day = dailyKey();
  await redis.multi().incr(hour).expire(hour, 2 * 3600).incr(day).expire(day, 2 * 86400).exec();
}
