/**
 * When a profile is awake. Nobody answers a message at 03:40 and then again at 04:10; a profile
 * that does is the clearest tell there is. Every profile gets its own weekly rhythm — bedtime,
 * waking hour, and the hours it is at work or in class — all in Tehran time, which is the clock its
 * side of the conversation lives on (`dayKey()` in lib/redis.ts is the same timezone).
 *
 * The schedule is plain data so it can sit in `ai_bots.schedule` (migration 036). Until a profile
 * has one of its own, `defaultSchedule()` derives a stable one from its id, so two profiles do not
 * keep identical hours and neither changes its habits between restarts.
 */

const TZ = 'Asia/Tehran';

export interface Schedule {
  /** Minutes from Tehran midnight she wakes up (e.g. 510 = 08:30). */
  wake: number;
  /** Minutes from Tehran midnight she goes to bed; over 1440 means after midnight (1470 = 00:30). */
  sleep: number;
  /** Work or class: [from, to] in minutes from midnight, on days that are not days off. */
  busy: [number, number][];
  /** Days off, as JavaScript day numbers (0 = Sunday … 6 = Saturday). Iran's weekend is 4 and 5. */
  off: number[];
}

// ---- Tehran wall clock ------------------------------------------------------------------------

/** How far Tehran is from UTC at that instant (Iran has no DST since 2022, but this does not assume it). */
function offsetMs(at: Date): number {
  const local = at.toLocaleString('sv-SE', { timeZone: TZ }); // "2026-12-08 12:34:56"
  return Date.parse(`${local.replace(' ', 'T')}Z`) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The Tehran wall clock at that instant: which day of the week it is, and how far into the day. */
export function tehran(at: Date = new Date()): { day: number; minutes: number } {
  const shifted = new Date(at.getTime() + offsetMs(at));
  return { day: shifted.getUTCDay(), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}

/** The instant at which the Tehran clock reads `minute` minutes past midnight, `days` days from `at`. */
export function tehranAt(at: Date, days: number, minute: number): Date {
  const off = offsetMs(at);
  const shifted = new Date(at.getTime() + off);
  const midnight = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + days);
  const utc = midnight + minute * 60_000 - off;
  // if the offset is different over there (a future DST change), use the one that applies then
  const off2 = offsetMs(new Date(utc));
  return new Date(off2 === off ? utc : midnight + minute * 60_000 - off2);
}

// ---- the schedule itself ---------------------------------------------------------------------

/** A stable number for an id, so a profile's habits are the same after every restart. */
export function seedFrom(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: same seed, same sequence — that is the whole point of using it here. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The hours this profile keeps, derived from its id and spread around the hours the admin set.
 * Two profiles are never awake at exactly the same minute, and most of them are at work or in
 * class for part of the day, which is why an afternoon answer can take an hour.
 */
export function defaultSchedule(id: string, around: { wake: number; sleep: number } = { wake: 510, sleep: 1470 }): Schedule {
  const r = prng(seedFrom(id));
  // still a time of day after the spread is added, however close to midnight the setting was
  const step = (centre: number, spread: number) => (((Math.round((centre + (r() * 2 - 1) * spread) / 10) * 10) % 1440) + 1440) % 1440;
  const wake = step(around.wake, 75);
  const sleep = step(around.sleep, 75);
  const busy: [number, number][] = [];
  if (r() < 0.7) {
    const from = Math.round((wake + 60 + r() * 150) / 15) * 15;
    busy.push([from, from + Math.round((6 + r() * 3) * 60)]);
  }
  return { wake, sleep, busy, off: [4, 5] };
}

/** Fills in anything a stored schedule is missing, so a half-written row cannot break the maths. */
export function normalizeSchedule(id: string, stored: Partial<Schedule> | null | undefined, around?: { wake: number; sleep: number }): Schedule {
  const base = defaultSchedule(id, around);
  if (!stored || typeof stored !== 'object') return base;
  const num = (v: unknown, fallback: number, max: number) => (typeof v === 'number' && v >= 0 && v <= max ? Math.round(v) : fallback);
  return {
    wake: num(stored.wake, base.wake, 1439),
    sleep: num(stored.sleep, base.sleep, 2879),
    busy: Array.isArray(stored.busy)
      ? stored.busy
          .filter((w): w is [number, number] => Array.isArray(w) && w.length === 2 && w.every((n) => typeof n === 'number'))
          .slice(0, 3)
      : base.busy,
    off: Array.isArray(stored.off) ? stored.off.filter((d) => typeof d === 'number' && d >= 0 && d <= 6).slice(0, 4) : base.off,
  };
}

/** Asleep right then. The window wraps midnight whenever bedtime is past 00:00. */
export function asleepAt(s: Schedule, at: Date = new Date()): boolean {
  const bed = s.sleep % 1440;
  if (bed === s.wake) return false; // a night of zero length: she is reachable round the clock
  const { minutes } = tehran(at);
  return bed < s.wake ? minutes >= bed && minutes < s.wake : minutes >= bed || minutes < s.wake;
}

/** At work or in class: awake, but answering between other things. Days off are free. */
export function busyAt(s: Schedule, at: Date = new Date()): boolean {
  const { day, minutes } = tehran(at);
  if (s.off.includes(day)) return false;
  return s.busy.some(([from, to]) => minutes >= from && minutes < to);
}

/** The next instant she is awake — right now, if she already is. */
export function nextWake(s: Schedule, at: Date = new Date()): Date {
  if (!asleepAt(s, at)) return at;
  const { minutes } = tehran(at);
  // before this morning's waking hour it is still today; past bedtime it is tomorrow
  return tehranAt(at, minutes < s.wake ? 0 : 1, s.wake);
}
