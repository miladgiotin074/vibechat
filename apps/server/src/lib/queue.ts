import { Queue } from 'bullmq';
import type { BotMediaSlot } from '../modules/bot/media.js';
import { bullConnection } from './redis.js';

/** General background work (storage cleanup, account deletion). */
export const QUEUE_NAME = 'jobs';
/** Outgoing Telegram messages. Its own queue so the worker can rate-limit it to Telegram's limits. */
export const BOT_QUEUE_NAME = 'bot';
/** Posts and edits in the Wall's Telegram group: Telegram allows ~20 messages a minute per group. */
export const WALL_QUEUE_NAME = 'wall';
/** MTProto broadcasts to mutual contacts. Separate so a long run cannot block anything else. */
export const INVITE_QUEUE_NAME = 'tg-invite';
/**
 * Group invites, which run one account at a time: a single job drives the whole queue of accounts
 * in turn, so this queue has a concurrency of one and never more than one job waiting in it.
 */
export const INVITE_DRIVE_QUEUE_NAME = 'tg-invite-drive';
/**
 * Conversations the app's own profiles are having. Its own queue because a turn holds its worker for
 * as long as the model takes plus the time it would take to type the answer — on the shared queue
 * that was four slots, which capped the whole app at a dozen answers a minute and delayed everything
 * else behind them.
 */
export const AI_QUEUE_NAME = 'ai';

export type InviteJob = { broadcastId: string };

export type WallJob = { name: 'wall-publish'; postId: string } | { name: 'wall-sync'; postId: string };

/** One claimed turn: she owes this conversation a reply, a follow-up, or the first word. */
export interface AiJob {
  /** Empty for an opener: there is no conversation yet, and the turn is what creates it. */
  matchId: string;
  botId: string;
  toId: string;
  reason: 'reply' | 'followup' | 'open';
  /** When the turn was due. The answer's client id comes from it, so one turn is one answer. */
  dueAt: number;
}

export type JobData =
  | { name: 'delete-objects'; keys: string[] }
  | { name: 'account-deleted'; userId: string }
  | { name: 'announce'; announcementId: string }
  /** Every 60 seconds: hand out the AI turns that have come due. */
  | { name: 'ai-tick' }
  /** Every 20 minutes: look for conversations a profile might come back to, or someone to write to. */
  | { name: 'ai-sweep' }
  /** Every 5 minutes: try the Telegram sessions «تأیید حساب» rests on, oldest check first. */
  | { name: 'session-check' }
  /** Pick up invite runs whose worker died mid-batch, and make sure a driver is running. */
  | { name: 'tg-invite-recover' };

export interface BotButton {
  text: string;
  /** Opens the Mini App at this start parameter (t.me/<bot>/<app>?startapp=…). */
  startParam?: string;
  url?: string;
  /** Callback data: the button does something in the bot instead of opening anything. */
  callback?: string;
}

export interface BotMessage {
  /** Our user id (to mark bot_blocked when Telegram says the user blocked the bot). */
  userId: string;
  chatId: string;
  /** HTML (parse_mode=HTML). Escape user-provided text with escapeHtml. */
  text: string;
  /** One button, or several stacked one under the other in the same message. */
  button?: BotButton | BotButton[];
  /** Which picture goes with it (see bot/media.ts); none given = the default picture. */
  media?: BotMediaSlot;
  /** A broadcast: the picture the admin attached to this announcement wins over the slot image. */
  announcementId?: string;
  /** Pin it in the user's chat with the bot for this many hours (0 / unset: don't pin). */
  pinHours?: number;
  /** legacy: an explicit photo URL instead of a media slot */
  photoUrl?: string;
}

/** Takes a pinned announcement down again, booked for when it was sent plus its pin time. */
export interface BotUnpin {
  chatId: string;
  messageId: number;
}

let queue: Queue | null = null;
let aiQueue: Queue | null = null;
let botQueue: Queue | null = null;
let wallQueue: Queue | null = null;
let inviteQueue: Queue | null = null;
let inviteDriveQueue: Queue | null = null;

function getQueue(): Queue {
  queue ??= new Queue(QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: 1000, removeOnFail: 5000 },
  });
  return queue;
}

function getAiQueue(): Queue {
  // attempts: 1 — a turn that fails books itself again from the conversation's own row, so BullMQ
  // must not also retry it (two paths to the same answer is how you post it twice)
  aiQueue ??= new Queue(AI_QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 1, removeOnComplete: 500, removeOnFail: 1000 },
  });
  return aiQueue;
}

/** One entry per claimed turn; the id is the turn, so the same claim cannot be queued twice. */
export async function enqueueAiTurn(job: AiJob, delayMs = 0) {
  await getAiQueue().add('turn', job, {
    jobId: `ai-${job.matchId || 'open'}-${job.botId}-${job.toId}-${job.dueAt}`,
    ...(delayMs > 0 ? { delay: Math.min(delayMs, 12 * 3_600_000) } : {}),
  });
}

function getBotQueue(): Queue {
  botQueue ??= new Queue(BOT_QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 4, backoff: { type: 'exponential', delay: 3_000 }, removeOnComplete: 2000, removeOnFail: 5000 },
  });
  return botQueue;
}

function getInviteQueue(): Queue {
  inviteQueue ??= new Queue(INVITE_QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 1, removeOnComplete: 300, removeOnFail: 300 },
  });
  return inviteQueue;
}

function getWallQueue(): Queue {
  wallQueue ??= new Queue(WALL_QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 10_000 }, removeOnComplete: 1000, removeOnFail: 2000 },
  });
  return wallQueue;
}

function getInviteDriveQueue(): Queue {
  // removeOnComplete: true — the id is fixed, so a finished job has to leave or the next one
  // («somebody else's turn now») would be ignored as a duplicate
  inviteDriveQueue ??= new Queue(INVITE_DRIVE_QUEUE_NAME, {
    connection: bullConnection(),
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: 50 },
  });
  return inviteDriveQueue;
}

/**
 * «Take the accounts whose turn it is, one after another.» One job, ever: the fixed id means a
 * second request while one is waiting changes nothing, and the driver itself loops until there is
 * nothing due. Safe to call from anywhere that queues a run.
 */
export async function enqueueInviteDrive(delayMs = 0) {
  await getInviteDriveQueue()
    .add('drive', {}, { jobId: delayMs > 0 ? `drive-${Math.ceil(delayMs / 30_000)}` : 'drive', delay: Math.max(0, Math.min(delayMs, 3_600_000)) })
    .catch(() => undefined);
}

/**
 * Wall group jobs. Syncs (like counts, expiry) are coalesced: while one is waiting for a post, adding
 * another is a no-op, so a burst of likes becomes a single message edit.
 */
export async function enqueueWall(job: WallJob, delayMs = 0) {
  const jobId = job.name === 'wall-sync' ? `sync-${job.postId}` : `publish-${job.postId}`;
  await getWallQueue().add(job.name, job, { jobId, delay: delayMs });
}

export async function enqueueMutualBroadcast(broadcastId: string, delayMs = 0) {
  await getInviteQueue().add(
    'broadcast',
    { broadcastId } satisfies InviteJob,
    {
      jobId: `tg-bc-${broadcastId}-${Date.now()}`,
      delay: delayMs,
      attempts: 1,
      removeOnComplete: 300,
      removeOnFail: 300,
    },
  );
}

export async function enqueue(job: JobData, delayMs = 0, jobId?: string) {
  await getQueue().add(job.name, job, {
    ...(delayMs ? { delay: delayMs } : {}),
    ...(jobId ? { jobId } : {}),
  });
}

/** Bulk notifications (broadcasts) go with lower priority so personal ones (matches, messages) jump ahead. */
export async function enqueueBotMessage(msg: BotMessage, opts: { bulk?: boolean; dedupeId?: string } = {}) {
  await getBotQueue().add('send', msg, { priority: opts.bulk ? 10 : 1, jobId: opts.dedupeId });
}

/** The unpin is booked straight away, so it still happens if the server restarts meanwhile. */
export async function enqueueBotUnpin(job: BotUnpin, delayMs: number) {
  await getBotQueue().add('unpin', job, { delay: delayMs, priority: 20, jobId: `unpin-${job.chatId}-${job.messageId}` });
}

export async function enqueueBotMessages(msgs: BotMessage[]) {
  if (!msgs.length) return;
  await getBotQueue().addBulk(msgs.map((data) => ({ name: 'send', data, opts: { priority: 10 } })));
}

export async function closeQueue() {
  await Promise.allSettled([
    queue?.close(),
    botQueue?.close(),
    wallQueue?.close(),
    inviteQueue?.close(),
    inviteDriveQueue?.close(),
    aiQueue?.close(),
  ]);
}
