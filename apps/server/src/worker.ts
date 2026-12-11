/**
 * Background worker: Telegram messages (rate limited), storage cleanup, folding Redis counters into
 * Postgres, dashboard stats, payment reconciliation, re-engagement and housekeeping.
 * Run one or more instances next to the API (`npm run start:worker`); BullMQ shares the work.
 */
import { Queue, Worker, type Job } from 'bullmq';
import { pino } from 'pino';
import { env, isProd } from './config.js';
import {
  accountDeleted,
  announce,
  cleanup,
  comeback,
  dailyStats,
  type Scheduled,
} from './jobs.js';
import { closeDb, waitForDatabase } from './lib/db.js';
import {
  AI_QUEUE_NAME,
  type AiJob,
  INVITE_DRIVE_QUEUE_NAME,
  BOT_QUEUE_NAME,
  type BotMessage,
  type BotUnpin,
  closeQueue,
  enqueueAiTurn,
  INVITE_QUEUE_NAME,
  type InviteJob,
  type JobData,
  QUEUE_NAME,
  WALL_QUEUE_NAME,
  type WallJob,
} from './lib/queue.js';
import { claimDue } from './modules/ai/memory.js';
import { runTurn, sweepFollowups, sweepOpeners } from './modules/ai/reply.js';
import { matchCare } from './modules/chat/jobs.js';
import { trustSweep } from './modules/safety/service.js';
import { expirePosts } from './modules/wall/service.js';
import { publishToGroup, syncGroupMessage } from './modules/wall/telegram.js';
import { driveGroupInvites, requeueStaleInviteRuns } from './modules/verification/groupInvite.js';
import { auditDueSessions } from './modules/verification/sessionAudit.js';
import { getSettings } from './modules/settings/settings.js';
import { processMutualBroadcast, requeueStaleBroadcasts } from './modules/verification/mutualBroadcast.js';
import { bullConnection, closeRedis } from './lib/redis.js';
import { deleteObjects } from './lib/storage.js';
import { RetryLater, sendBotMessage, unpinBotMessage } from './modules/bot/sender.js';

const log = pino({
  level: env.LOG_LEVEL,
  ...(isProd ? {} : { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } }),
});

// in Docker the database may still be starting
await waitForDatabase((m) => log.info(m));

async function handle(job: Job<JobData | Scheduled>) {
  const data = job.data;
  switch (data.name) {
    case 'delete-objects':
      return deleteObjects(data.keys);
    case 'account-deleted':
      return accountDeleted(data.userId);
    case 'announce':
      return announce(data.announcementId, log);
    case 'ai-tick':
      return handOutAiTurns();
    case 'session-check': {
      const { verification } = await getSettings();
      await auditDueSessions({ staleMinutes: verification.sessionCheckMinutes }, log);
      return;
    }
    case 'ai-sweep':
      await sweepFollowups(log);
      return void (await sweepOpeners(log));
    case 'daily-stats':
      return dailyStats();
    case 'cleanup':
      return cleanup(log);
    case 'comeback':
      return comeback(log);
    case 'wall-expire':
      return expirePosts();
    case 'match-care':
      return matchCare(log);
    case 'trust-sweep':
      return trustSweep();
    case 'tg-invite-recover':
      await requeueStaleInviteRuns();
      return requeueStaleBroadcasts();
  }
}

/**
 * Every minute: take the conversations whose turn has come due and put each on the AI queue. The
 * claim is a single UPDATE, so two workers ticking at the same moment never take the same one.
 */
async function handOutAiTurns() {
  const due = await claimDue(50);
  for (const claim of due) {
    await enqueueAiTurn({
      matchId: claim.match_id,
      botId: claim.bot_id,
      toId: claim.peer_id,
      reason: claim.due_reason,
      dueAt: new Date(claim.due_at).getTime(),
    });
  }
  if (due.length) log.info({ turns: due.length }, 'ai turns due');
}

const queue = new Queue(QUEUE_NAME, { connection: bullConnection() });
await queue.upsertJobScheduler('daily-stats', { every: 10 * 60_000 }, { name: 'daily-stats', data: { name: 'daily-stats' } });
await queue.upsertJobScheduler('cleanup', { every: 60 * 60_000 }, { name: 'cleanup', data: { name: 'cleanup' } });
await queue.upsertJobScheduler('wall-expire', { every: 5 * 60_000 }, { name: 'wall-expire', data: { name: 'wall-expire' } });
await queue.upsertJobScheduler('match-care', { every: 15 * 60_000 }, { name: 'match-care', data: { name: 'match-care' } });
await queue.upsertJobScheduler('trust-sweep', { every: 60 * 60_000 }, { name: 'trust-sweep', data: { name: 'trust-sweep' } });
await queue.upsertJobScheduler('tg-invite-recover', { every: 60_000 }, { name: 'tg-invite-recover', data: { name: 'tg-invite-recover' } });
await queue.upsertJobScheduler('ai-tick', { every: 60_000 }, { name: 'ai-tick', data: { name: 'ai-tick' } });
await queue.upsertJobScheduler('ai-sweep', { every: 20 * 60_000 }, { name: 'ai-sweep', data: { name: 'ai-sweep' } });
// Broken Telegram sessions: look every five minutes, a handful at a time (see sessionAudit.ts).
await queue.upsertJobScheduler('session-check', { every: 5 * 60_000 }, { name: 'session-check', data: { name: 'session-check' } });
// 18:00 Tehran time: the evening is when people open dating apps
await queue.upsertJobScheduler('comeback', { pattern: '0 18 * * *', tz: 'Asia/Tehran' }, { name: 'comeback', data: { name: 'comeback' } });

const worker = new Worker(QUEUE_NAME, handle, { connection: bullConnection(), concurrency: 4 });
worker.on('failed', (job, err) => log.error({ job: job?.name, err }, 'job failed'));

/**
 * One conversation at a time per slot, and a turn holds its slot for as long as the model takes plus
 * the seconds of «در حال نوشتن…» that follow — which is why this is not the shared queue.
 */
const aiWorker = new Worker<AiJob>(AI_QUEUE_NAME, (job) => runTurn({
  match_id: job.data.matchId,
  bot_id: job.data.botId,
  peer_id: job.data.toId,
  due_reason: job.data.reason,
  due_at: new Date(job.data.dueAt),
}, log), { connection: bullConnection(), concurrency: 6 });
aiWorker.on('failed', (job, err) => log.warn({ match: job?.data.matchId, err: err.message }, 'ai turn failed'));

/**
 * Telegram allows ~30 messages/second per bot. The limiter is global across every worker instance
 * (it lives in Redis), so adding workers never exceeds it. A 429 pauses the whole queue.
 */
const botWorker = new Worker<BotMessage & BotUnpin>(
  BOT_QUEUE_NAME,
  async (job) => {
    // the delayed half of a pinned announcement: take it down again
    if (job.name === 'unpin') return unpinBotMessage(job.data);
    try {
      return await sendBotMessage(job.data);
    } catch (e) {
      if (e instanceof RetryLater) {
        await botWorker.rateLimit(e.seconds * 1000);
        throw Worker.RateLimitError();
      }
      throw e;
    }
  },
  { connection: bullConnection(), concurrency: 10, limiter: { max: 25, duration: 1000 } },
);
botWorker.on('failed', (job, err) => log.warn({ chat: job?.data.chatId, err: err.message }, 'bot message failed'));

/** Telegram lets a bot post ~20 messages a minute in one group; posts and edits share that budget. */
const wallWorker = new Worker<WallJob>(
  WALL_QUEUE_NAME,
  async (job) => {
    const { name, postId } = job.data;
    if (name === 'wall-publish') return publishToGroup(postId);
    return syncGroupMessage(postId);
  },
  { connection: bullConnection(), concurrency: 1, limiter: { max: 18, duration: 60_000 } },
);
wallWorker.on('failed', (job, err) => log.warn({ post: job?.data.postId, err: err.message }, 'wall group job failed'));

/** Many accounts at once. A flood wait on one account does not hold the others. */
const inviteWorker = new Worker<InviteJob>(
  INVITE_QUEUE_NAME,
  (job) => processMutualBroadcast(job.data.broadcastId),
  { connection: bullConnection(), concurrency: 20 },
);
inviteWorker.on('failed', (job, err) => log.error({ broadcast: job?.data.broadcastId, err }, 'mutual broadcast failed'));

/**
 * Group invites: one account at a time, app-wide. A turn can last an hour, which is the point — the
 * queue holds one job and the driver inside it takes the accounts in turn (see groupInvite.ts).
 */
const inviteDriveWorker = new Worker(INVITE_DRIVE_QUEUE_NAME, () => driveGroupInvites(log), {
  connection: bullConnection(),
  concurrency: 1,
});
inviteDriveWorker.on('failed', (_job, err) => log.error({ err }, 'group invite driver failed'));

log.info('worker started');

async function shutdown() {
  await Promise.allSettled([
    worker.close(),
    botWorker.close(),
    wallWorker.close(),
    inviteWorker.close(),
    inviteDriveWorker.close(),
    aiWorker.close(),
  ]);
  await Promise.allSettled([queue.close(), closeQueue()]);
  await Promise.allSettled([closeRedis(), closeDb()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
