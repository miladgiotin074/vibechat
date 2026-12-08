/**
 * When the answer comes. Eight to fifteen seconds, every time, around the clock, is what gave the
 * old profiles away before a single word was read: people answer in a minute or in an hour, they
 * answer a stranger more slowly than a friend, and at three in the morning they answer nothing at
 * all.
 *
 * Everything here is a decision our own code makes. The hosted model cannot be asked for a
 * structured answer, so nothing about timing is left to it.
 */
import { asleepAt, busyAt, nextWake, type Schedule } from './schedule.js';

/** Random, but clustered around the middle: most answers come quickly, a few take much longer. */
function logNormal(medianMs: number, sigma: number, minMs: number, maxMs: number): number {
  // Box–Muller, one of the two normals is enough
  const u = Math.max(Number.EPSILON, Math.random());
  const gauss = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
  return Math.min(maxMs, Math.max(minMs, Math.exp(Math.log(medianMs) + sigma * gauss)));
}

const minutes = (n: number) => n * 60_000;

/** A morning answer is not waiting at the alarm clock: she gets to her phone a while after waking. */
const afterWaking = (wake: Date) => new Date(wake.getTime() + minutes(10 + Math.random() * 60));

export interface ReplyTiming {
  /** When the answer should be posted. */
  at: Date;
  /** It waited for the morning (or for her to be back) rather than being answered today. */
  deferred: boolean;
}

/**
 * When this message gets its answer.
 *
 * - Asleep, or past bedtime by the time the answer would land: it waits for the morning.
 * - The first thing she has ever said in this conversation is never instant — a stranger's message
 *   sits for a few minutes at least, which is most of the difference between a person and a bot.
 * - At work or in class: roughly twice as long, because she is answering between other things.
 *
 * The spread narrows with how the conversation is actually going once the interest score exists
 * (`ai_threads`); until then every awake answer is drawn from the one distribution.
 */
export function nextReplyAt(schedule: Schedule, opts: { firstReply: boolean; at?: Date }): ReplyTiming {
  const now = opts.at ?? new Date();
  if (asleepAt(schedule, now)) return { at: afterWaking(nextWake(schedule, now)), deferred: true };

  let ms = opts.firstReply
    ? minutes(2 + Math.random() * 18) // a stranger: minutes, never seconds
    : logNormal(minutes(5), 0.9, minutes(0.75), minutes(25));
  if (busyAt(schedule, now)) ms *= 1.8;

  const at = new Date(now.getTime() + Math.min(ms, 6 * 3_600_000));
  // she went to bed while the answer was still owed: it waits for the morning, not for 02:00
  if (asleepAt(schedule, at)) return { at: afterWaking(nextWake(schedule, at)), deferred: true };
  return { at, deferred: false };
}
