import type { FastifyInstance } from 'fastify';
import { Bot, InlineKeyboard, webhookCallback, type Context } from 'grammy';
import { botLink, env, miniAppLink } from '../../config.js';
import { sql } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { redis } from '../../lib/redis.js';
import { parseStartParam, type TelegramUser } from '../../lib/telegram.js';
import { createFromForward, discardForward, isAiAdmin, offerFromForward } from '../ai/forward.js';
import { toggleLike } from '../wall/service.js';
import { getSettings } from '../settings/settings.js';
import { upsertTelegramUser } from '../users/telegram.js';
import { type BotMediaSlot, sendWithMedia } from './media.js';
import { escapeHtml } from './sender.js';

let instance: Bot | null = null;

const ALLOWED_UPDATES = ['message', 'callback_query', 'inline_query', 'my_chat_member'] as const;

/** The Mini App opens straight from a web_app button (no "open this app?" prompt) when it is served over HTTPS. */
function openAppKeyboard(startParam?: string, text = '🔥 ورود به Vibe Chat'): InlineKeyboard {
  if (!startParam && env.MINIAPP_URL.startsWith('https://')) return new InlineKeyboard().webApp(text, env.MINIAPP_URL);
  return new InlineKeyboard().url(text, miniAppLink(startParam));
}

/** Every reply in the private chat is a picture with the text as its caption (see media.ts). */
async function replyWithMedia(ctx: Context, slot: BotMediaSlot, text: string, reply_markup?: InlineKeyboard) {
  const chatId = ctx.chat?.id ?? ctx.from?.id;
  if (chatId === undefined) return;
  await sendWithMedia(ctx.api, chatId, slot, text, { reply_markup });
}

const fa = (n: number) => n.toLocaleString('fa-IR');

/** Messages Telegram writes itself in a group, as opposed to what people send. */
const SERVICE_KEYS = [
  'new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo', 'delete_chat_photo',
  'group_chat_created', 'supergroup_chat_created', 'message_auto_delete_timer_changed', 'pinned_message',
  'migrate_to_chat_id', 'migrate_from_chat_id', 'proximity_alert_triggered', 'boost_added', 'chat_background_set',
  'forum_topic_created', 'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened',
  'general_forum_topic_hidden', 'general_forum_topic_unhidden', 'video_chat_scheduled', 'video_chat_started',
  'video_chat_ended', 'video_chat_participants_invited', 'giveaway_created', 'giveaway_completed',
  'write_access_allowed', 'users_shared', 'chat_shared', 'paid_message_price_changed',
] as const;
export const isServiceMessage = (m: object) => SERVICE_KEYS.some((k) => k in m);

export function getBot(): Bot | null {
  if (!env.BOT_TOKEN) return null;
  if (instance) return instance;
  const bot = new Bot(env.BOT_TOKEN);

  // Groups where the bot is an admin: Telegram's service messages («X joined», «X added Y», «X left»,
  // a new title or photo, pins…) are deleted. Runs first and passes on, so adds are still counted.
  bot.on('message', async (ctx, next) => {
    if (ctx.chat.type !== 'private' && isServiceMessage(ctx.message)) {
      void ctx.deleteMessage().catch(() => {}); // not an admin there, or Telegram keeps this one
    }
    return next();
  });

  bot.command('start', async (ctx) => {
    if (!ctx.from || ctx.chat.type !== 'private') return;
    const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
    const start = parseStartParam(payload);
    try {
      await upsertTelegramUser(ctx.from as TelegramUser, { startedBot: true });
    } catch (e) {
      if (e instanceof AppError) return replyWithMedia(ctx, 'default', escapeHtml(e.message));
      throw e;
    }
    const settings = await getSettings();
    const text = settings.bot.welcomeText.replaceAll('{name}', escapeHtml(ctx.from.first_name));
    const passthrough = start ? payload : undefined;
    await replyWithMedia(ctx, 'start', text, openAppKeyboard(passthrough));
  });

  // «❤️» under a Wall request in the group. Only members can like; others are sent to the bot.
  bot.callbackQuery(/^wl:([0-9a-f-]{36})$/, async (ctx) => {
    const postId = ctx.match[1]!;
    const [u] = await sql<{ id: string; status: string }[]>`SELECT id, status FROM users WHERE telegram_id = ${ctx.from.id}`;
    if (!u || u.status !== 'active') {
      // opens our bot with /start w_<id>: sign-up takes a few seconds and lands on this request
      return ctx.answerCallbackQuery({ url: botLink(`w_${postId}`) });
    }
    try {
      const r = await toggleLike(postId, u.id, 'group');
      await ctx.answerCallbackQuery({ text: r.liked ? '❤️ لایک شد! اگه خواستی از دکمه‌ی «درخواست گفتگو» باهاش آشنا شو' : 'لایکت برداشته شد' });
    } catch (e) {
      await ctx.answerCallbackQuery({ text: e instanceof AppError ? e.message : 'خطایی رخ داد', show_alert: e instanceof AppError });
    }
  });

  // Blocked / unblocked the bot: stop or resume Telegram notifications. In a group or channel:
  // remember where the bot is (an admin), so the panel can offer it as a required channel.
  bot.on('my_chat_member', async (ctx) => {
    if (ctx.chat.type !== 'private') {
      const c = ctx.chat;
      await sql`
        INSERT INTO bot_chats (chat_id, title, kind, username, bot_status)
        VALUES (${c.id}, ${'title' in c ? c.title : null}, ${c.type === 'channel' ? 'channel' : 'group'},
                ${'username' in c ? (c.username ?? null) : null}, ${ctx.myChatMember.new_chat_member.status})
        ON CONFLICT (chat_id) DO UPDATE SET title = EXCLUDED.title, kind = EXCLUDED.kind, username = EXCLUDED.username,
          bot_status = EXCLUDED.bot_status, updated_at = now()`;
      return;
    }
    const status = ctx.myChatMember.new_chat_member.status;
    if (status === 'kicked') await sql`UPDATE users SET bot_blocked = true WHERE telegram_id = ${ctx.from.id}`;
    else if (status === 'member') await sql`UPDATE users SET bot_blocked = false, can_dm = true WHERE telegram_id = ${ctx.from.id}`;
  });

  // @Bot in any chat → a ready card that opens the app (spreads the app chat by chat).
  bot.on('inline_query', async (ctx) => {
    const link = miniAppLink();
    await ctx.answerInlineQuery(
      [
        {
          type: 'article',
          id: 'invite',
          title: '💜 دعوت به Vibe Chat',
          description: 'آدم‌های جدید پیدا کن و مچ شو 💜',
          input_message_content: {
            message_text: `بیا Vibe Chat 💜 آدم‌های جدید پیدا کن و مچ شو!\n\n${link}`,
            link_preview_options: { is_disabled: true },
          },
          reply_markup: new InlineKeyboard().url('🔥 ورود به Vibe Chat', link),
        },
      ],
      { cache_time: 300, is_personal: true },
    );
  });

  /**
   * Their own numeric Telegram id, so an admin can put it in the panel's AI settings and then make
   * profiles by forwarding. Harmless to anyone else: it is their own id, which they already own.
   */
  bot.command('id', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return;
    await ctx.reply(`<code>${ctx.from.id}</code>`, { parse_mode: 'HTML' });
  });

  // An admin forwarded a message: offer to make an AI profile out of its sender.
  // «یک فرصت آخر» under the message that said the account was blocked for losing its session.
  bot.callbackQuery('vchance', async (ctx) => {
    const { takeLastChance } = await import('../verification/sessionAudit.js');
    const result = await takeLastChance(ctx.from.id);
    const said: Record<string, string> = {
      given: '✅ حسابت برگشت. حالا تأیید حساب را کامل کن.',
      already_used: 'فرصت آخرت را قبلاً گرفته بودی.',
      not_blocked: 'حساب تو مسدود نیست.',
      unknown: 'حسابی با این تلگرام پیدا نشد.',
    };
    await ctx.answerCallbackQuery({ text: said[result] ?? '', show_alert: result !== 'given' });
    if (result === 'given') await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
  });

  bot.callbackQuery(/^ain:([A-Za-z0-9_-]{6,20})$/, (ctx) => createFromForward(ctx, ctx.match[1]!));
  bot.callbackQuery(/^aix:([A-Za-z0-9_-]{6,20})$/, (ctx) => discardForward(ctx, ctx.match[1]!));

  // Any other text in the private chat: point at the app.
  bot.on('message', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    // a forward from an AI admin is a shortcut for «make a profile that looks like this person»
    if (ctx.message.forward_origin && (await isAiAdmin(ctx.from?.id)) && (await offerFromForward(ctx))) return;
    await replyWithMedia(ctx, 'help', 'برای دیدن آدم‌ها و چت‌هات، اپ رو باز کن 👇', openAppKeyboard());
  });

  bot.catch((err) => {
    console.error('[bot]', err.error);
  });
  instance = bot;
  return bot;
}

/**
 * Commands, the chat menu button and (in webhook mode) the webhook. Idempotent; a Redis lock keeps
 * a fleet of API instances from all calling Telegram at boot.
 */
export async function configureBot(log: (m: string) => void) {
  const bot = getBot();
  if (!bot || env.BOT_MODE === 'off') return;
  const lock = await redis.set('bot:configured', '1', 'EX', 600, 'NX');
  if (lock !== 'OK') return;
  try {
    await bot.api.setMyCommands([
      { command: 'start', description: 'ورود به Vibe Chat' },
    ]);
    // lists set earlier for groups or a language would still show old commands
    await Promise.allSettled([
      bot.api.deleteMyCommands({ scope: { type: 'all_group_chats' } }),
      bot.api.deleteMyCommands({ scope: { type: 'all_private_chats' } }),
      bot.api.deleteMyCommands({ language_code: 'fa' }),
    ]);
    if (env.MINIAPP_URL.startsWith('https://')) {
      await bot.api.setChatMenuButton({ menu_button: { type: 'web_app', text: 'Vibe 💜', web_app: { url: env.MINIAPP_URL } } });
    }
    // every deep-link button (notifications, the Wall group, channel posts) opens the Main Mini App
    const me = (await bot.api.getMe()) as { has_main_web_app?: boolean };
    if (!me.has_main_web_app) {
      log('WARNING: the bot has no Main Mini App, so deep-link buttons will not open. @BotFather → /mybots → your bot → Bot Settings → Configure Mini App');
    }
    if (env.BOT_MODE === 'webhook') {
      await bot.api.setWebhook(`${env.PUBLIC_BASE_URL}/bot/webhook`, {
        secret_token: env.BOT_WEBHOOK_SECRET,
        allowed_updates: [...ALLOWED_UPDATES],
        max_connections: 100,
      });
    }
    log(`bot configured (${env.BOT_MODE})`);
  } catch (e) {
    await redis.del('bot:configured');
    log(`bot configuration failed: ${(e as Error).message}`);
  }
}

/** Telegram → POST /bot/webhook. Any API instance can take it; the secret header proves it's Telegram. */
export async function botRoutes(app: FastifyInstance) {
  const bot = getBot();
  if (!bot || env.BOT_MODE !== 'webhook') return;
  await bot.init();
  const handle = webhookCallback(bot, 'fastify', {
    secretToken: env.BOT_WEBHOOK_SECRET,
    onTimeout: 'return',
    timeoutMilliseconds: 9_000,
  });
  app.post('/bot/webhook', { config: { rateLimit: false } }, handle);
}

/**
 * Local development: long polling instead of a webhook (one process only).
 * Telegram can be out of reach for a while (a filtered network, a VPN reconnecting): the API stays
 * up and the bot keeps trying in the background, instead of one failed request ending the server.
 */
export async function startPolling(log: (m: string) => void) {
  const bot = getBot();
  if (!bot || env.BOT_MODE !== 'polling') return;
  void (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await bot.api.deleteWebhook();
        await bot.start({ drop_pending_updates: true, allowed_updates: [...ALLOWED_UPDATES], onStart: (me) => log(`bot @${me.username} polling`) });
        return; // stopped on purpose (stopBot)
      } catch (e) {
        const wait = Math.min(60, 2 ** Math.min(attempt, 6));
        // never let the token reach a log line
        const why = String((e as Error)?.message ?? e).replace(/bot\d+:[\w-]+/g, 'bot<token>');
        log(`Telegram is out of reach (${why}); trying again in ${wait}s`);
        await new Promise((r) => setTimeout(r, wait * 1000));
      }
    }
  })();
}

export async function stopBot() {
  if (instance?.isRunning()) await instance.stop();
}
