import { sql } from '../../lib/db.js';
import { enqueueBotMessage, type BotButton } from '../../lib/queue.js';
import { redis } from '../../lib/redis.js';
import { isOnline } from '../realtime/bus.js';
import { getSettings } from '../settings/settings.js';
import type { BotMediaSlot } from './media.js';
import { escapeHtml } from './sender.js';

/**
 * Telegram messages from the bot are the app's push notifications: they reach users with the Mini
 * App closed. Rules: only people the bot may message, honour their notification switches, skip
 * chatty kinds while the user is in the app, and throttle per kind so the bot never spams.
 */
export type PushKind = 'message' | 'important';

interface Target {
  telegram_id: string | null;
  can_dm: boolean;
  bot_blocked: boolean;
  status: string;
  notify_messages: boolean;
}

export interface PushInput {
  text: string;
  button?: BotButton;
  /** the picture that goes with it */
  media: BotMediaSlot;
  /** Redis key; when set, only one push per key per cooldownS. */
  cooldownKey?: string;
  cooldownS?: number;
  /** Skip if the user has the app open right now (they already saw it in-app). */
  onlyIfOffline?: boolean;
}

export async function pushTelegram(userId: string, kind: PushKind, input: PushInput): Promise<boolean> {
  const [t] = await sql<Target[]>`
    SELECT telegram_id, can_dm, bot_blocked, status, notify_messages FROM users WHERE id = ${userId}`;
  if (!t?.telegram_id || !t.can_dm || t.bot_blocked) return false;
  if (t.status === 'deleted' || t.status === 'banned' || t.status === 'suspended') return false;
  if (kind === 'message' && !t.notify_messages) return false;
  if (input.onlyIfOffline && (await isOnline(userId))) return false;
  if (input.cooldownKey) {
    const ok = await redis.set(input.cooldownKey, '1', 'EX', input.cooldownS ?? 600, 'NX');
    if (ok !== 'OK') return false;
  }
  await enqueueBotMessage({ userId, chatId: t.telegram_id, text: input.text, button: input.button, media: input.media });
  return true;
}

const OPEN = 'باز کردن Vibe 💜';

export async function pushNewMessage(peerId: string, matchId: string, senderName: string, previewText: string) {
  const settings = await getSettings();
  await pushTelegram(peerId, 'message', {
    text: `💌 <b>${escapeHtml(senderName)}</b> برات پیام فرستاد:\n<i>${escapeHtml(previewText)}</i>`,
    button: { text: '💬 جواب بده', startParam: `chat_${matchId}` },
    media: 'message',
    cooldownKey: `bpm:${peerId}:${matchId}`,
    cooldownS: settings.bot.messageCooldownMin * 60,
    onlyIfOffline: true,
  });
}

/** Someone wrote to you from their card or the Wall, and the conversation is now open. */
export async function pushNewChat(peerId: string, matchId: string, senderName: string, previewText: string) {
  await pushTelegram(peerId, 'message', {
    text: `💌 <b>${escapeHtml(senderName)}</b> بهت پیام داد:\n<i>${escapeHtml(previewText)}</i>`,
    button: { text: '💬 جواب بده', startParam: `chat_${matchId}` },
    media: 'message',
    onlyIfOffline: true,
  });
}

/** Anything the app must tell someone: always worth a message. */
export async function pushImportant(userId: string, title: string, body?: string | null, startParam?: string, media: BotMediaSlot = 'system') {
  await pushTelegram(userId, 'important', {
    text: `<b>${escapeHtml(title)}</b>${body ? `\n${escapeHtml(body)}` : ''}`,
    button: { text: OPEN, startParam },
    media,
  });
}

/**
 * The Telegram session behind «تأیید حساب» has stopped working, which in practice means the user
 * logged out of it. Three messages, because the three situations are not the same thing: the first
 * time is almost always a mistake, the next-to-last time has to say what happens next, and the last
 * one has already happened.
 *
 * The tone is deliberate: explain, then ask, then warn. Nobody logs out of Telegram to annoy us,
 * and a user who reads «حسابت مسدود شد» without ever being told why has been treated badly.
 */
export async function pushSessionBroken(userId: string, kind: 'notice' | 'warning' | 'banned' | 'banned_final', breaks: number) {
  const { support } = await getSettings();
  const helpdesk = support.telegram ? `

اگر فکر می‌کنی اشتباهی شده، به پشتیبانی پیام بده: @${escapeHtml(support.telegram)}` : '';

  if (kind === 'banned' || kind === 'banned_final') {
    const times = breaks.toLocaleString('fa-IR');
    // sent before the account is actually blocked, because a blocked account gets no messages
    if (kind === 'banned') {
      await pushTelegram(userId, 'important', {
        text:
          `🚫 <b>حساب تو در Vibe مسدود شد</b>

` +
          `${times} بار از نشست تلگرامی که حسابت را با آن تأیید کرده بودی خارج شدی. ` +
          `همان‌طور که بار قبل گفتیم، این حساب به‌عنوان اکانت جعلی شناسایی شد و دسترسی‌اش بسته شد.

` +
          `<b>یک فرصت آخر داری.</b> با دکمهٔ پایین حسابت همین حالا برمی‌گردد و فقط باید یک بار دیگر «تأیید حساب» را کامل کنی. ` +
          `گفتگوها و پیام‌هایت هم سر جای خودشان است.

` +
          `این فرصت فقط یک بار است؛ اگر بعد از آن دوباره از نشست تلگرامت خارج شوی، حساب برای همیشه بسته می‌شود.`,
        button: { text: '🙏 یک فرصت آخر می‌خواهم', callback: 'vchance' },
        media: 'system',
        cooldownKey: `sbk:ban:${userId}`,
        cooldownS: 86400,
      });
      return;
    }
    await pushTelegram(userId, 'important', {
      text:
        `🚫 <b>حساب تو در Vibe برای همیشه مسدود شد</b>

` +
        `${times} بار از نشست تلگرامی که حسابت را با آن تأیید کرده بودی خارج شدی، و فرصت آخرت را هم قبلاً گرفته بودی. ` +
        `این حساب به‌عنوان اکانت جعلی شناسایی شد و دیگر باز نمی‌شود.

` +
        `<i>تأیید حساب تنها چیزی است که جلوی اکانت‌های جعلی و مزاحم را می‌گیرد؛ اعتبارش هم به همان نشست تلگرام بند است.</i>` +
        helpdesk,
      media: 'system',
      cooldownKey: `sbk:banfinal:${userId}`,
      cooldownS: 86400,
    });
    return;
  }

  if (kind === 'warning') {
    await pushTelegram(userId, 'important', {
      text:
        `⚠️ <b>این دومین بار است</b>

` +
        `باز هم از نشست تلگرامی که حسابت را با آن تأیید کرده بودی خارج شده‌ای، و حسابت در Vibe بسته شد. ` +
        `برای برگشتن، یک بار دیگر «تأیید حساب» را کامل کن.

` +
        `<b>هشدار:</b> اگر یک بار دیگر از آن نشست خارج شوی، حسابت به‌عنوان اکانت جعلی شناسایی و در Vibe مسدود می‌شود ` +
        `و باز شدنش فقط با بررسی پشتیبانی ممکن خواهد بود.

` +
        `گفتگوها و پیام‌هایت سر جای خودشان است.`,
      button: { text: '🔐 تأیید حساب' },
      media: 'system',
      cooldownKey: `sbk:warn:${userId}`,
      cooldownS: 3600,
    });
    return;
  }

  await pushTelegram(userId, 'important', {
    text:
      `🔐 <b>حسابت باید دوباره تأیید شود</b>

` +
      `نشست تلگرامی که حسابت را با آن تأیید کرده بودی بسته شده است. تا تأیید دوباره، هیچ بخشی از Vibe برایت باز نمی‌شود.

` +
      `<b>چرا؟</b> تأیید حساب تنها چیزی است که جلوی اکانت‌های جعلی و مزاحم را می‌گیرد، و اعتبارش به همان نشست تلگرام بند است؛ ` +
      `با خارج شدن از آن، دیگر معلوم نیست حساب دست خودت است.

` +
      `<b>چه کار کنم؟</b> وارد Vibe شو، «تأیید حساب» را یک بار دیگر کامل کن، و بعد از آن از آن نشست تلگرام خارج نشو.

` +
      `گفتگوها و پیام‌هایت سر جای خودشان است.`,
    button: { text: '🔐 تأیید حساب' },
    media: 'system',
    cooldownKey: `sbk:notice:${userId}`,
    cooldownS: 3600,
  });
}

/** They pressed «یک فرصت آخر» and the account is back, locked behind one more verification. */
export async function pushSessionChanceGiven(userId: string) {
  await pushTelegram(userId, 'important', {
    text:
      `✅ <b>حسابت برگشت</b>

` +
      `این فرصت آخر بود. وارد Vibe شو و «تأیید حساب» را کامل کن تا همه‌چیز باز شود — و این بار از آن نشست تلگرام خارج نشو.

` +
      `گفتگوها و پیام‌هایت دست‌نخورده‌اند.`,
    button: { text: '🔐 تأیید حساب' },
    media: 'system',
  });
}

/** Likes on a Wall request: at most one Telegram message per request per half hour. */
export async function pushWallLike(userId: string, postId: string, title: string) {
  await pushTelegram(userId, 'important', {
    text: `❤️ <b>${escapeHtml(title)}</b>\nببین کیه؛ شاید سر صحبت رو باز کنی 😉`,
    button: { text: '👀 ببین کیا لایک کردن', startParam: `w_${postId}` },
    media: 'wall_like',
    cooldownKey: `bpw:${postId}`,
    cooldownS: 30 * 60,
    onlyIfOffline: true,
  });
}
