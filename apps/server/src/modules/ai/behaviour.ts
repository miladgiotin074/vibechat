/**
 * When the answer comes, whether it comes at all, and when she stops caring.
 *
 * Eight to fifteen seconds, every time, around the clock, is what gave the old profiles away before
 * a single word was read. People answer in a minute or in an hour; they answer a stranger more
 * slowly than someone they have been talking to for a week; they let a dull message go; at three in
 * the morning they answer nothing at all; and after enough «سلام» and nothing else they drift off
 * and never come back. None of that is the model's business — it is all decided here.
 */
import { asleepAt, busyAt, nextWake, type Schedule } from './schedule.js';

export type ThreadState = 'active' | 'fading' | 'done' | 'blocked';

/** Random, but clustered around the middle: most answers come quickly, a few take much longer. */
function logNormal(medianMs: number, sigma: number, minMs: number, maxMs: number, rand: () => number): number {
  // Box–Muller; one of the two normals is enough
  const u = Math.max(Number.EPSILON, rand());
  const gauss = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  return Math.min(maxMs, Math.max(minMs, Math.exp(Math.log(medianMs) + sigma * gauss)));
}

const minutes = (n: number) => n * 60_000;
const between = (rand: () => number, lo: number, hi: number) => minutes(lo + rand() * (hi - lo));

/** A morning answer is not waiting at the alarm clock: she gets to her phone a while after waking. */
const afterWaking = (wake: Date, rand: () => number) => new Date(wake.getTime() + between(rand, 10, 70));

export interface ReplyTiming {
  /** When the answer should be posted. */
  at: Date;
  /** Which bucket it came from — logged, and useful when reading what a profile is doing. */
  bucket: 'instant' | 'quick' | 'normal' | 'slow' | 'morning';
}

export interface Timing {
  /** 0–100. Starts at 50 and moves with every message he sends. */
  interest: number;
  /** Nothing of hers in this conversation yet. */
  firstReply: boolean;
  /** She is losing interest: everything takes twice as long. */
  fading?: boolean;
  /** How long he took to answer her last message, if he was answering one. */
  peerGapMs?: number | null;
  at?: Date;
  rand?: () => number;
}

/**
 * When this message gets its answer.
 *
 * Asleep, or past bedtime by the time the answer would land: it waits for the morning. The first
 * thing she ever says in a conversation is never instant — a stranger's message sits for a few
 * minutes at least, which is most of the difference between a person and a bot. Past that, the
 * livelier the conversation the faster she is, and if he takes half an hour to answer her, she takes
 * her time too.
 */
export function nextReplyAt(schedule: Schedule, opts: Timing): ReplyTiming {
  const rand = opts.rand ?? Math.random;
  const now = opts.at ?? new Date();
  if (asleepAt(schedule, now)) return { at: afterWaking(nextWake(schedule, now), rand), bucket: 'morning' };

  const quick = opts.peerGapMs != null && opts.peerGapMs < minutes(2);
  let bucket: ReplyTiming['bucket'];
  let ms: number;
  if (opts.firstReply) {
    // a stranger: minutes, never seconds, however interesting the message was
    bucket = 'normal';
    ms = between(rand, 2, 20);
  } else if (opts.interest >= 70 && quick) {
    bucket = 'instant';
    ms = between(rand, 0.25, 1);
  } else if (opts.interest >= 50) {
    bucket = 'quick';
    ms = logNormal(minutes(2.5), 0.7, minutes(1), minutes(5), rand);
  } else if (opts.interest >= 30) {
    bucket = 'normal';
    ms = logNormal(minutes(10), 0.8, minutes(5), minutes(25), rand);
  } else {
    bucket = 'slow';
    ms = logNormal(minutes(45), 0.8, minutes(25), minutes(120), rand);
  }

  // she answers at the pace he sets: an hour between his messages is not a conversation to rush
  if (opts.peerGapMs != null && opts.peerGapMs > minutes(30)) ms *= 1.5;
  if (busyAt(schedule, now)) ms *= 1.8;
  if (opts.fading) ms *= 2;

  const at = new Date(now.getTime() + Math.min(ms, 6 * 3_600_000));
  // she went to bed while the answer was still owed: it waits for the morning, not for 02:00
  if (asleepAt(schedule, at)) return { at: afterWaking(nextWake(schedule, at), rand), bucket: 'morning' };
  return { at, bucket };
}

/**
 * When she comes back to a conversation he never answered. Some time in the next few hours, and if
 * that falls in her night, the next morning instead — never the instant the threshold is crossed,
 * which would be the one thing nobody does.
 */
export function nextNudgeAt(schedule: Schedule, opts: { at?: Date; rand?: () => number } = {}): Date {
  const rand = opts.rand ?? Math.random;
  const now = opts.at ?? new Date();
  const at = new Date(now.getTime() + between(rand, 20, 200));
  return asleepAt(schedule, at) ? afterWaking(nextWake(schedule, at), rand) : at;
}

/**
 * Whether this one simply goes unanswered. People do not answer everything, and a profile that
 * answers every «کجایی» for ever is a machine. Never the first message of a conversation — that
 * would just look broken — and never twice in a row, which would look like she had left.
 */
export function shouldIgnore(opts: {
  interest: number;
  firstMessage: boolean;
  ignoredInARow: number;
  fading?: boolean;
  rand?: () => number;
}): boolean {
  if (opts.firstMessage || opts.ignoredInARow > 0) return false;
  const rand = opts.rand ?? Math.random;
  // Letting the odd message go is human; letting a third of them go is being absent, which is what
  // these profiles looked like.
  const p = opts.fading ? 0.25 : opts.interest >= 55 ? 0 : opts.interest >= 35 ? 0.06 : 0.15;
  return rand() < p;
}

/**
 * How much this message moved her. The old code had one «warmth» ladder that only ever went up, so
 * a hundred one-word messages warmed her up exactly as much as a real conversation.
 */
export function scoreMessage(
  text: string,
  opts: { silentDays?: number; likes?: string[]; rude?: boolean; asksForContact?: boolean },
): number {
  const body = text.trim();
  let delta = 0;
  // he asked something, or picked up something she had said
  if (/[؟?]/.test(body)) delta += 4;
  if (opts.likes?.some((like) => like.length > 2 && body.includes(like))) delta += 4;
  if (body.length > 25) delta += 3;
  // «سلام» again, and nothing else. Small: a short message is how people chat, not an insult, and
  // taking six points off each one emptied her interest in five messages.
  if (body.length < 8 && !/[؟?]/.test(body)) delta -= 2;
  if (opts.asksForContact) delta -= 15;
  if (opts.rude) delta -= 25;
  delta -= Math.min(6, Math.max(0, Math.round((opts.silentDays ?? 0) / 2)));
  return delta;
}

/** Asking for a number, an id, or another app — the commonest thing that puts a woman off here. */
export const ASKS_FOR_CONTACT = /شمار[هت]|شماره‌?ات|آیدی|آی ?دی|تلگرام|واتس|اینستا|اینستگرام|پیوی|پی ?وی|id ?بده/i;

/**
 * Where the conversation stands, from the interest score. This replaces the cliff the old code fell
 * off — forty messages and then nothing, for ever — with someone losing interest: slower, shorter,
 * often silent, and finally gone.
 */
export function nextState(interest: number, ignoredInARow: number, current: ThreadState): ThreadState {
  if (current === 'blocked' || current === 'done') return current;
  if (interest <= 0 || ignoredInARow >= 5) return 'done';
  if (interest < 15) return 'fading';
  return interest >= 25 ? 'active' : current === 'fading' ? 'fading' : 'active';
}

export const clampInterest = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
