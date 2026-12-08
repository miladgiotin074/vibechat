import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  APP_NAME: z.string().default('Vibe Chat'),
  /** Public base URL of this API (payment callbacks, bot webhook), e.g. https://api.vibechat.app */
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  /** Comma-separated browser origins allowed to call the API (the Mini App and the admin panel). */
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:3000'),
  TRUST_PROXY: bool.default(true),
  /** Behind Cloudflare: take the client IP from CF-Connecting-IP. */
  BEHIND_CLOUDFLARE: bool.default(false),

  DATABASE_URL: z.string().default('postgres://vibe:vibe@localhost:5432/vibe'),
  DATABASE_POOL_MAX: z.coerce.number().int().default(20),
  /** Set when connecting through PgBouncer in transaction mode (no server-side prepared statements). */
  DATABASE_PGBOUNCER: bool.default(false),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(32).default('dev-only-secret-change-me-dev-only-secret'),
  ADMIN_JWT_SECRET: z.string().min(32).default('dev-only-admin-secret-change-me-dev-only'),
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().default(60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(60),

  /** local: photos on this server's disk (MEDIA_DIR) · s3: S3-compatible storage such as Cloudflare R2. */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('s3'),
  /** Folder for STORAGE_DRIVER=local (a Docker volume in production). */
  MEDIA_DIR: z.string().default('/data/media'),
  S3_ENDPOINT: z.string().default('http://localhost:9000'),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default('vibe'),
  S3_ACCESS_KEY: z.string().default('minioadmin'),
  S3_SECRET_KEY: z.string().default('minioadmin'),
  S3_FORCE_PATH_STYLE: bool.default(true),
  /** Where clients load public media from (CDN / R2 custom domain), without a trailing slash. */
  MEDIA_PUBLIC_URL: z.string().default('http://localhost:9000/vibe'),

  // ---- Telegram ------------------------------------------------------------------------------
  /** Bot token from @BotFather. Also the key that signs Mini App init data. */
  BOT_TOKEN: z.string().default(''),
  /** Bot username without @ (for t.me links). */
  BOT_USERNAME: z.string().default('VibeChatBot'),
  /** Where the Mini App is hosted (HTTPS), used for the bot's menu and web_app buttons. */
  MINIAPP_URL: z.string().default('http://localhost:5173'),
  /** webhook (production, any API instance can take updates) · polling (local dev) · off */
  BOT_MODE: z.enum(['webhook', 'polling', 'off']).default('off'),
  /** Secret Telegram echoes in X-Telegram-Bot-Api-Secret-Token on every webhook call. */
  BOT_WEBHOOK_SECRET: z.string().default(''),
  /** How old Mini App init data may be when logging in (seconds). */
  TELEGRAM_AUTH_MAX_AGE_S: z.coerce.number().int().default(86400),
  /** Development only: accept unsigned init data from a browser outside Telegram. Refused in production. */
  DEV_FAKE_TELEGRAM: bool.default(false),
  /** my.telegram.org app id/hash — used only for «تأیید حساب» (MTProto phone login). */
  TELEGRAM_API_ID: z.coerce.number().int().default(0),
  TELEGRAM_API_HASH: z.string().default(''),
  /**
   * Optional Cloudflare Worker hostname(s). Each MTProto connection uses SOCKS5 through this Worker.
   * Comma-separated. Bot API is never routed here — only teleproto. See deploy/cloudflare/mtproto-worker.
   */
  TELEGRAM_MTPROTO_CF_WORKER: z.string().default(''),
  /** Shared secret (Worker's AUTH_TOKEN). Sent as the SOCKS5 password and on the Worker WebSocket. */
  TELEGRAM_MTPROTO_CF_WORKER_TOKEN: z.string().default(''),
  /** Local SOCKS5 port teleproto connects to. The process forwards each connection to the Worker. */
  TELEGRAM_MTPROTO_SOCKS_PORT: z.coerce.number().int().min(1).max(65535).default(18080),

  /**
   * The language model behind the AI profiles.
   *
   * Default: Ollama's hosted API — key from https://ollama.com/settings/keys. The same wire format
   * is what a local `ollama serve` speaks, so LLM_BASE_URL=http://localhost:11434 works as-is (and
   * needs no key). `openai` is for any OpenAI-compatible gateway instead, e.g. llmka.dev with
   * LLM_BASE_URL=https://api.llmka.dev/v1.
   *
   * The provider and the base URL must agree, which is why neither lives in the panel's settings:
   * a live key pointed at the wrong wire format fails on every call.
   */
  LLM_PROVIDER: z.enum(['ollama', 'openai']).default('ollama'),
  LLM_API_KEY: z.string().default(''),
  LLM_BASE_URL: z.string().default('https://ollama.com'),
  /** An .env written before this was configurable still works. */
  OLLAMA_API_KEY: z.string().default(''),

  /** Creates this admin on boot when no admin exists yet. */
  ADMIN_BOOTSTRAP_USERNAME: z.string().default(''),
  ADMIN_BOOTSTRAP_PASSWORD: z.string().default(''),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
// an .env written before the model provider was configurable still works
if (!env.LLM_API_KEY && env.OLLAMA_API_KEY) env.LLM_API_KEY = env.OLLAMA_API_KEY;
export const isProd = env.NODE_ENV === 'production';

if (isProd) {
  const problems: string[] = [];
  if (env.DEV_FAKE_TELEGRAM) problems.push('DEV_FAKE_TELEGRAM must be false in production');
  if (!env.BOT_TOKEN) problems.push('BOT_TOKEN is required');
  if (env.JWT_SECRET.startsWith('dev-only')) problems.push('JWT_SECRET is the development default');
  if (env.ADMIN_JWT_SECRET.startsWith('dev-only')) problems.push('ADMIN_JWT_SECRET is the development default');
  if (env.BOT_MODE === 'webhook' && env.BOT_WEBHOOK_SECRET.length < 24) problems.push('BOT_WEBHOOK_SECRET must be at least 24 characters');
  if (problems.length) {
    console.error('Refusing to start:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
}

export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Telegram deep links into the bot's Main Mini App (@BotFather → Bot Settings → Configure Mini App),
 * so no app short name has to be known or typed. `startapp` allows [A-Za-z0-9_-], up to 512 chars.
 */
export function miniAppLink(startParam?: string): string {
  return `https://t.me/${env.BOT_USERNAME}?startapp${startParam ? `=${startParam}` : ''}`;
}

export function botLink(start?: string): string {
  return start ? `https://t.me/${env.BOT_USERNAME}?start=${start}` : `https://t.me/${env.BOT_USERNAME}`;
}
