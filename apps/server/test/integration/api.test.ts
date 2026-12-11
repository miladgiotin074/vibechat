/**
 * End-to-end API tests against a real PostgreSQL (embedded) with Redis, storage and queues mocked.
 *   npm run test:integration
 */
import { after, before, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import RedisMock from 'ioredis-mock';
import sharp from 'sharp';

const BOT_TOKEN = '123456:TEST-token';
const PG_PORT = 54391;
process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = BOT_TOKEN;
process.env.BOT_MODE = 'off';
process.env.DEV_FAKE_TELEGRAM = 'false';
process.env.LLM_API_KEY = 'test-key';
process.env.LLM_PROVIDER = 'ollama';
process.env.LLM_BASE_URL = 'https://llm.test';
// Enough for the MTProto client to be constructed; the sessions these tests use are nonsense
// strings, so a probe fails on parsing them and never reaches Telegram.
process.env.TELEGRAM_API_ID = '12345';
process.env.TELEGRAM_API_HASH = 'test-api-hash';
process.env.LOG_LEVEL = 'fatal';
process.env.DATABASE_URL = `postgres://postgres:postgres@localhost:${PG_PORT}/vibe_test`;

// ---- mocks ---------------------------------------------------------------------------------
const redis = new RedisMock();
const redisSub = new RedisMock();
/** Everything the server pushed to a user's app (typing, read receipts, new messages), in order. */
const published: { to: string; type: string; data: any }[] = [];
const deliver = redis.publish.bind(redis);
Object.assign(redis, {
  pfadd: async (key: string, ...members: string[]) => redis.sadd(key, ...members),
  pfcount: async (...keys: string[]) => (await redis.sunion(...keys)).length,
  publish: async (channel: string, payload: string) => {
    try {
      const event = JSON.parse(payload) as { type: string; data: unknown };
      if (channel.startsWith('u:')) published.push({ to: channel.slice(2), type: event.type, data: event.data });
    } catch {
      /* not an app event (the settings channel sends a bare '1') */
    }
    return deliver(channel, payload);
  },
});
mock.module('../../src/lib/redis.js', {
  namedExports: {
    redis,
    redisSub,
    bullConnection: () => new RedisMock(),
    closeRedis: async () => {},
    dayKey: (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(date),
  },
});
const files = new Map<string, Buffer>();
mock.module('../../src/lib/storage.js', {
  namedExports: {
    s3: {},
    putObject: async (key: string, body: Buffer) => void files.set(key, body),
    getObject: async (key: string) => files.get(key) ?? Buffer.alloc(0),
    deleteObjects: async (keys: string[]) => keys.forEach((k) => files.delete(k)),
    publicUrl: (key: string) => `http://media.test/${key}`,
    signedUrl: async (key: string) => `http://media.test/${key}?signed`,
  },
});
const botMessages: { userId: string; chatId: string; text: string }[] = [];
const botUnpins: { chatId: string; messageId: number; delayMs: number }[] = [];
const wallJobs: { name: string; postId: string }[] = [];
const jobs: { name: string; matchId?: string; botId?: string; toId?: string; delayMs?: number }[] = [];
/** Each time the group-invite driver was asked to take the next account. */
const inviteDrives: number[] = [];
/** AI turns the ticker handed out. */
const aiTurns: { matchId: string; botId: string; reason: string }[] = [];
mock.module('../../src/lib/queue.js', {
  namedExports: {
    QUEUE_NAME: 'jobs',
    BOT_QUEUE_NAME: 'bot',
    WALL_QUEUE_NAME: 'wall',
    INVITE_QUEUE_NAME: 'tg-invite',
    enqueueWall: async (job: { name: string; postId: string }) => void wallJobs.push(job),
    closeQueue: async () => {},
    enqueue: async (job: { name: string }, delayMs = 0) => void jobs.push({ ...job, delayMs }),
    enqueueBotMessage: async (m: { userId: string; chatId: string; text: string }) => void botMessages.push(m),
    enqueueBotMessages: async (ms: { userId: string; chatId: string; text: string }[]) => void botMessages.push(...ms),
    enqueueBotUnpin: async (j: { chatId: string; messageId: number }, delayMs: number) => void botUnpins.push({ ...j, delayMs }),
    enqueueMutualBroadcast: async () => {},
    INVITE_DRIVE_QUEUE_NAME: 'tg-invite-drive',
    enqueueInviteDrive: async () => void inviteDrives.push(Date.now()),
    AI_QUEUE_NAME: 'ai',
    enqueueAiTurn: async (job: { matchId: string; botId: string; reason: string }) => void aiTurns.push(job),
  },
});

// ---- database ------------------------------------------------------------------------------
const pgDir = mkdtempSync(join(tmpdir(), 'vibe-pg-'));
const pg = new EmbeddedPostgres({ databaseDir: pgDir, user: 'postgres', password: 'postgres', port: PG_PORT, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });

type App = Awaited<ReturnType<typeof import('../../src/app.js').buildApp>>;
let app: App;
let signInitData: typeof import('../../src/lib/telegram.js').signInitData;
let sql: typeof import('../../src/lib/db.js').sql;

before(async () => {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('vibe_test');
  ({ sql } = await import('../../src/lib/db.js'));
  const { runMigrations } = await import('../../src/lib/migrate.js');
  await runMigrations(() => {});
  ({ signInitData } = await import('../../src/lib/telegram.js'));
  const { buildApp } = await import('../../src/app.js');
  app = await buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await pg.stop();
  rmSync(pgDir, { recursive: true, force: true });
});

// ---- helpers -------------------------------------------------------------------------------
let tgSeq = 500_000;
function initDataFor(user: Record<string, unknown>, extra: Record<string, string> = {}, authDate = Math.floor(Date.now() / 1000)) {
  return signInitData({ user: JSON.stringify(user), auth_date: String(authDate), ...extra }, BOT_TOKEN);
}

async function call<T = any>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, token?: string, body?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as T) : (null as T) };
}

async function login(opts: { name?: string; startParam?: string; dm?: boolean } = {}) {
  const id = ++tgSeq;
  // every test user logs in from 127.0.0.1: keep the per-IP login limit out of the way
  const limited = await redis.keys('rl:*');
  if (limited.length) await redis.del(...limited);
  const user = { id, first_name: opts.name ?? 'Tester', username: `u${id}`, allows_write_to_pm: opts.dm ?? true };
  const r = await call('POST', '/v1/auth/telegram', undefined, {
    initData: initDataFor(user, opts.startParam ? { start_param: opts.startParam } : {}),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.accessToken as string, me: r.body.user, isNew: r.body.isNew as boolean, tgId: id, refresh: r.body.refreshToken as string };
}

let photo: Buffer;
async function uploadPhoto(token: string) {
  photo ??= await sharp({ create: { width: 600, height: 800, channels: 3, background: '#ff2d6f' } }).jpeg().toBuffer();
  const boundary = '----vibe' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    photo,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/me/photos',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function onboard(token: string, gender: 'male' | 'female', age = 25, name = 'تست') {
  assert.equal((await call('PATCH', '/v1/me', token, { gender, age, name })).status, 200);
  await uploadPhoto(token);
  const r = await call('POST', '/v1/me/complete', token, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'active');
  // men start unverified, which caps them at a few messages per conversation; the tests that are
  // not about that gate get past it (its own tests sign up without this helper)
  await verify(r.body.id as string);
  return r.body;
}

/** Marks an account verified, the way an admin does from the panel. */
async function verify(userId: string) {
  await sql`UPDATE users SET verified = true, verified_at = now() WHERE id = ${userId}`;
  await redis.del(`ust:${userId}`);
}

// ---- tests ---------------------------------------------------------------------------------
describe('the test harness itself', () => {
  test('the lib/queue mock covers every export of the real module', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../../src/lib/queue.ts', import.meta.url), 'utf8');
    const real = [...src.matchAll(/^export (?:async function|function|const) (\w+)/gm)].map((m) => m[1]!);
    const mocked = await import('../../src/lib/queue.js');
    const missing = real.filter((name) => !(name in mocked));
    assert.deepEqual(
      missing,
      [],
      `add these to the mock.module('../../src/lib/queue.js') call at the top of this file, or every test is cancelled at import: ${missing.join(', ')}`,
    );

    // the local development stack mocks the same module, and breaks the same way
    const local = await readFile(new URL('../../scripts/local.ts', import.meta.url), 'utf8');
    const stub = local.slice(local.indexOf("mock.module('../src/lib/queue.js'"));
    const absent = real.filter((name) => !new RegExp(`\\b${name}:`).test(stub));
    assert.deepEqual(absent, [], `add these to the queue mock in scripts/local.ts, or npm run dev:local cannot start: ${absent.join(', ')}`);
  });
});

describe('Telegram login', () => {
  test('valid init data creates the account once', async () => {
    const user = { id: 424242, first_name: 'Milad', username: 'milad' };
    const first = await call('POST', '/v1/auth/telegram', undefined, { initData: initDataFor(user) });
    assert.equal(first.status, 200);
    assert.equal(first.body.isNew, true);
    assert.equal(first.body.user.status, 'onboarding');
    assert.equal(first.body.user.name, 'Milad');
    const again = await call('POST', '/v1/auth/telegram', undefined, { initData: initDataFor(user) });
    assert.equal(again.body.isNew, false);
    assert.equal(again.body.user.id, first.body.user.id);
  });

  test('tampered, expired and unsigned init data are refused', async () => {
    const good = initDataFor({ id: 777, first_name: 'A' });
    const tampered = good.replace('%22A%22', '%22B%22');
    assert.equal((await call('POST', '/v1/auth/telegram', undefined, { initData: tampered })).status, 401);
    const old = initDataFor({ id: 777, first_name: 'A' }, {}, Math.floor(Date.now() / 1000) - 3 * 86400);
    const expired = await call('POST', '/v1/auth/telegram', undefined, { initData: old });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.details.reason, 'expired');
    const dev = new URLSearchParams({ user: JSON.stringify({ id: 1, first_name: 'x' }), auth_date: String(Date.now() / 1000 | 0), hash: 'dev' }).toString();
    assert.equal((await call('POST', '/v1/auth/telegram', undefined, { initData: dev })).status, 401);
  });

  test('refresh tokens rotate and a reused one revokes the session', async () => {
    const a = await login();
    const r1 = await call('POST', '/v1/auth/refresh', undefined, { refreshToken: a.refresh });
    assert.equal(r1.status, 200);
    assert.equal((await call('POST', '/v1/auth/refresh', undefined, { refreshToken: a.refresh })).status, 401);
    assert.equal((await call('POST', '/v1/auth/refresh', undefined, { refreshToken: r1.body.refreshToken })).status, 401);
  });
});

describe('onboarding', () => {
  test('only gender and age are asked for; a profile with no photo is fine', async () => {
    const u = await login();
    // the name came from Telegram with the login, so only gender and age are missing
    const early = await call('POST', '/v1/me/complete', u.token, {});
    assert.equal(early.status, 400);
    assert.deepEqual(
      early.body.details.map((d: { path: string }) => d.path).sort(),
      ['birthdate', 'gender'],
      'a photo is not among the things sign-up needs',
    );
    assert.equal((await call('PATCH', '/v1/me', u.token, { gender: 'female', age: 24 })).body.interestedIn, 'male');
    const done = await call('POST', '/v1/me/complete', u.token, {});
    assert.equal(done.body.status, 'active');
    assert.ok(done.body.activatedAt);
    assert.deepEqual(done.body.photos, [], 'no picture at all, and the account is live');
    // gender and age are locked once live
    assert.equal((await call('PATCH', '/v1/me', u.token, { gender: 'male' })).status, 403);
    assert.equal((await call('PATCH', '/v1/me', u.token, { age: 30 })).status, 403);
  });

  test('someone with no photo is still shown, and can still be written to', async () => {
    const bare = await login({ name: 'Bare' });
    assert.equal((await call('PATCH', '/v1/me', bare.token, { gender: 'female', age: 26 })).status, 200);
    assert.equal((await call('POST', '/v1/me/complete', bare.token, {})).body.status, 'active');

    const him = await login();
    await onboard(him.token, 'male', 30);
    const deck = await call('GET', '/v1/discover?limit=30', him.token);
    const card = deck.body.items.find((c: { id: string }) => c.id === bare.me.id);
    assert.ok(card, 'a profile without a picture is in the deck like any other');
    assert.deepEqual(card.photos, []);
    assert.ok(card.name, 'their name is what there is to show');
    assert.equal((await call('POST', '/v1/discover/chat', him.token, { targetId: bare.me.id, text: 'سلام!' })).status, 200);
  });

  test('under-age is refused', async () => {
    const u = await login();
    const r = await call('PATCH', '/v1/me', u.token, { gender: 'male', age: 16 });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'underage');
  });
});

describe('admin: a user reset to a newcomer', () => {
  test('the account is wiped and the next login starts from zero', async () => {
    const { resetAccount } = await import('../../src/modules/users/lifecycle.js');
    const u = await login({ name: 'Reset' });
    await onboard(u.token, 'male', 28);

    assert.equal(await resetAccount(u.me.id), true);
    const [old] = await sql<{ status: string; telegram_id: string | null; name: string | null }[]>`
      SELECT status, telegram_id, name FROM users WHERE id = ${u.me.id}`;
    assert.deepEqual([old!.status, old!.telegram_id, old!.name], ['deleted', null, null]);
    const [photos] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM photos WHERE user_id = ${u.me.id}`;
    assert.equal(photos!.n, 0, 'his photos are gone');
    assert.equal((await call('GET', '/v1/me', u.token)).status, 401, 'the old session is dead');

    // the same Telegram account opens the app again: a brand-new, empty account
    const again = await call('POST', '/v1/auth/telegram', undefined, { initData: initDataFor({ id: u.tgId, first_name: 'Reset', username: `u${u.tgId}` }) });
    assert.equal(again.status, 200);
    assert.equal(again.body.isNew, true);
    assert.equal(again.body.user.status, 'onboarding');
    assert.notEqual(again.body.user.id, u.me.id);

    assert.equal(await resetAccount(u.me.id), false, 'an account that is already deleted has nothing to reset');
    assert.equal(await resetAccount('00000000-0000-7000-8000-000000000000'), false, 'no such user');
  });
});

describe('discovery: a card, a message, a chat', () => {
  test('writing to a card opens the conversation at once; an offline peer is told on Telegram, throttled', async () => {
    const he = await login({ name: 'Ali' });
    const she = await login({ name: 'Sara' });
    await onboard(he.token, 'male', 28, 'علی');
    const sara = await onboard(she.token, 'female', 26, 'سارا');

    const deck = await call('GET', '/v1/discover?limit=30', he.token);
    const card = deck.body.items.find((c: { id: string }) => c.id === sara.id);
    assert.ok(card, 'she is in his deck');
    assert.equal(card.newcomer, true);
    assert.equal('goal' in card, false, 'a card carries only the few things the profile still has');

    botMessages.length = 0;
    const open = await call('POST', '/v1/discover/chat', he.token, { targetId: sara.id, text: 'سلام سارا! 👋' });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal(open.body.existing, false);
    const matchId = open.body.matchId as string;
    assert.ok(matchId);

    // she has the conversation, with his first message in it, without doing anything
    const hers = await call('GET', '/v1/conversations', she.token);
    assert.equal(hers.body.items.length, 1);
    assert.equal(hers.body.items[0].id, matchId);
    assert.equal(hers.body.items[0].unread, 1);
    assert.deepEqual(hers.body.items[0].origin, { kind: 'message', by: he.me.id });

    // writing to her again just opens the conversation that is already there
    const again = await call('POST', '/v1/discover/chat', he.token, { targetId: sara.id, text: 'سلام دوباره' });
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.matchId, again.body.existing], [matchId, true]);

    for (const text of ['خوبی؟', 'کجایی؟']) {
      const r = await call('POST', `/v1/conversations/${matchId}/messages`, he.token, { text, clientId: 'c' + Math.random().toString(36).slice(2, 12) });
      assert.equal(r.status, 200);
    }
    // push is fire-and-forget; give it a tick
    await new Promise((r) => setTimeout(r, 50));
    const toHer = botMessages.filter((b) => b.chatId === String(she.tgId));
    assert.equal(toHer.length, 1, 'one Telegram message per conversation per cooldown');
    assert.match(toHer[0]!.text, /پیام/);

    const list = await call('GET', '/v1/conversations', she.token);
    assert.equal(list.body.items[0].unread, 3);
    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, she.token);
    await call('POST', `/v1/conversations/${matchId}/read`, she.token, { upTo: msgs.body.items[0].id });
    assert.equal((await call('GET', '/v1/conversations', she.token)).body.items[0].unread, 0);

    // idempotent send: the same clientId twice stores one message
    const a = await call('POST', `/v1/conversations/${matchId}/messages`, she.token, { text: 'hi', clientId: 'dup-client-01' });
    const b = await call('POST', `/v1/conversations/${matchId}/messages`, she.token, { text: 'hi', clientId: 'dup-client-01' });
    assert.equal(a.body.id, b.body.id);
  });

  test('a skipped card does not come back, and the daily limit on new chats is the same for everyone', async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const he = await login();
    await onboard(he.token, 'male', 30);
    const she = await login();
    const her = await onboard(she.token, 'female', 27);

    assert.equal((await call('POST', '/v1/discover/skip', he.token, { targetId: her.id })).status, 200);
    const deck = await call('GET', '/v1/discover?limit=30', he.token);
    assert.equal(deck.body.items.some((c: { id: string }) => c.id === her.id), false, 'skipped: gone from the deck');
    // a skip is not a block: he can still write to her if he reaches her another way
    assert.equal((await call('POST', '/v1/discover/chat', he.token, { targetId: her.id, text: 'سلام!' })).status, 200);

    const before = (await getSettings()).matching;
    await saveSettings({ matching: { ...before, dailyNewChats: 1 } }, null);
    try {
      const other = await login();
      const them = await onboard(other.token, 'female', 24);
      const over = await call('POST', '/v1/discover/chat', he.token, { targetId: them.id, text: 'سلام!' });
      assert.equal(over.status, 429);
      assert.equal(over.body.code, 'chat_daily_limit');
    } finally {
      await saveSettings({ matching: before }, null);
    }
  });

  test('a first message cannot carry a phone number or an id', async () => {
    const he = await login();
    await onboard(he.token, 'male', 29);
    const she = await login();
    const her = await onboard(she.token, 'female', 25);
    const r = await call('POST', '/v1/discover/chat', he.token, { targetId: her.id, text: 'سلام، تلگرامم @alialavi' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'contact_info');
  });
});

describe('Telegram init data parser', () => {
  test('start parameters', async () => {
    const { parseStartParam } = await import('../../src/lib/telegram.js');
    assert.deepEqual(parseStartParam('s_wall'), { kind: 'screen', name: 'wall' });
    assert.deepEqual(parseStartParam('u_0192f0a0-0000-7000-8000-000000000001'), {
      kind: 'user',
      userId: '0192f0a0-0000-7000-8000-000000000001',
    });
    assert.equal(parseStartParam('chat_not-a-uuid'), null);
    assert.equal(parseStartParam('pay_0192f0a0-0000-7000-8000-000000000001'), null, 'nothing is for sale any more');
    assert.equal(parseStartParam('s_<script>'), null);
  });

  test('deep links open the bot’s main Mini App: no app short name in them', async () => {
    const { miniAppLink, env } = await import('../../src/config.js');
    assert.equal(miniAppLink(), `https://t.me/${env.BOT_USERNAME}?startapp`);
    assert.equal(miniAppLink('w_123'), `https://t.me/${env.BOT_USERNAME}?startapp=w_123`);
    assert.doesNotMatch(miniAppLink('s_wall'), new RegExp(`${env.BOT_USERNAME}/`));
  });
});

describe('the Wall', () => {
  async function pair() {
    const her = await login({ name: 'Neda' });
    const him = await login({ name: 'Arash' });
    await onboard(her.token, 'female', 24, 'ندا');
    await onboard(him.token, 'male', 27, 'آرش');
    return { her, him };
  }
  const post = (token: string, body: Record<string, unknown>) =>
    call('POST', '/v1/wall', token, { lookingFor: 'male', showPhoto: true, toGroup: true, ...body });

  test('a request shows on the wall, with the author, and goes to the Telegram group', async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const wall = (await getSettings()).wall;
    await saveSettings({ wall: { ...wall, telegram: { enabled: true, chatId: '-1001234567890', link: 'https://t.me/vibe_wall' } } }, null);
    const { her, him } = await pair();
    wallJobs.length = 0;
    const created = await post(her.token, { text: 'دنبال یه هم‌صحبت خوش‌اخلاق برای عصرها هستم ☕' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.mine, true);
    assert.ok(created.body.author.photo, 'author photo shown');
    assert.deepEqual(wallJobs, [{ name: 'wall-publish', postId: created.body.id }]);

    const feed = await call('GET', '/v1/wall?gender=female', him.token);
    const item = feed.body.items.find((i: { id: string }) => i.id === created.body.id);
    assert.ok(item, 'visible to others');
    assert.equal(item.author.name, 'ندا');
    assert.equal(item.mine, false);
    assert.equal(item.chatCount, undefined, 'only the author sees how many chats it started');
    const males = await call('GET', '/v1/wall?gender=male', him.token);
    assert.ok(!males.body.items.some((i: { id: string }) => i.id === created.body.id));
    await saveSettings({ wall: { ...wall, telegram: { enabled: false, chatId: '', link: '' } } }, null);
  });

  test('contact details are refused; one live request at a time, edited in place', async () => {
    const { her } = await pair();
    for (const text of ['شماره‌ام ۰۹۱۲۱۲۳۴۵۶۷ پیام بده', 'آیدی من @someone_here', 'بیا اینستا instagram.com/x']) {
      const r = await post(her.token, { text });
      assert.equal(r.status, 400, text);
      assert.equal(r.body.code, 'contact_info');
    }
    const first = await post(her.token, { text: 'کی پایه‌ی کوهنوردی جمعه‌هاست؟ ⛰️' });
    assert.equal(first.status, 200);
    const second = await post(her.token, { text: 'یه درخواست دیگه برای امروز' });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'wall_active_limit');
    let mine = await call('GET', '/v1/wall/mine', her.token);
    assert.equal(mine.body.canPost, false);
    assert.equal(mine.body.postsLeft, 0);

    // editing instead of reposting
    const bad = await call('PATCH', `/v1/wall/${first.body.id}`, her.token, { text: 'زنگ بزن ۰۹۱۲۱۲۳۴۵۶۷', lookingFor: 'male' });
    assert.equal(bad.body.code, 'contact_info');
    const edited = await call('PATCH', `/v1/wall/${first.body.id}`, her.token, { text: 'کی پایه‌ی کوهنوردی پنجشنبه‌هاست؟ ⛰️', lookingFor: 'everyone' });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.text, 'کی پایه‌ی کوهنوردی پنجشنبه‌هاست؟ ⛰️');
    assert.equal(edited.body.lookingFor, 'everyone');
    assert.ok(edited.body.editedAt);

    // deleting doesn't open the door to reposting at once: there's a pause between requests…
    assert.equal((await call('DELETE', `/v1/wall/${first.body.id}`, her.token)).status, 200);
    const soon = await post(her.token, { text: 'یه درخواست تازه بعد از حذف قبلی' });
    assert.equal(soon.status, 429);
    assert.equal(soon.body.code, 'wall_limit');
    mine = await call('GET', '/v1/wall/mine', her.token);
    assert.equal(mine.body.canPost, false);
    assert.ok(mine.body.nextPostAt);
    // …counted from when the last one was posted
    await sql`UPDATE wall_posts SET created_at = now() - interval '23 hours' WHERE user_id = ${her.me.id}`;
    assert.equal((await call('GET', '/v1/wall/mine', her.token)).body.canPost, false, 'one a day, for everyone');
    await sql`UPDATE wall_posts SET created_at = now() - interval '25 hours' WHERE user_id = ${her.me.id}`;
    assert.equal((await call('GET', '/v1/wall/mine', her.token)).body.canPost, true);
    assert.equal((await post(her.token, { text: 'یه درخواست تازه بعد از حذف قبلی' })).status, 200);
  });

  test('likes count once, the author sees who liked, and can not like their own', async () => {
    const { her, him } = await pair();
    const p = (await post(her.token, { text: 'دنبال همسفر برای شمال، آخر هفته 🌊' })).body;
    assert.equal((await call('POST', `/v1/wall/${p.id}/like`, her.token, {})).status, 400);
    assert.equal((await call('POST', `/v1/wall/${p.id}/like`, him.token, {})).body.likeCount, 1);
    assert.equal((await call('POST', `/v1/wall/${p.id}/like`, him.token, {})).body.likeCount, 1, 'idempotent');
    const likers = await call('GET', `/v1/wall/${p.id}/likers`, her.token);
    assert.deepEqual(likers.body.items.map((l: { id: string }) => l.id), [him.me.id]);
    assert.equal((await call('GET', `/v1/wall/${p.id}/likers`, him.token)).status, 404, 'only the author');
    assert.equal((await call('DELETE', `/v1/wall/${p.id}/like`, him.token)).body.likeCount, 0);
  });

  test('answering a request writes to the author and the conversation opens at once', async () => {
    const { her, him } = await pair();
    const other = await login();
    await onboard(other.token, 'female', 30);
    const p = (await post(her.token, { text: 'یه آقای اهل کتاب برای گپ‌های شبانه 📚', lookingFor: 'male' })).body;
    const no = await call('POST', `/v1/wall/${p.id}/chat`, other.token, { text: 'سلام' });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, 'wall_not_for_you');
    const sneaky = await call('POST', `/v1/wall/${p.id}/chat`, him.token, { text: 'بهم پیام بده ۰۹۱۲۱۲۳۴۵۶۷' });
    assert.equal(sneaky.body.code, 'contact_info', 'no contact details in the first message either');

    botMessages.length = 0;
    const sent = await call('POST', `/v1/wall/${p.id}/chat`, him.token, { text: 'سلام! منم عاشق کتابم 📖' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.existing, false);
    const matchId = sent.body.matchId as string;
    assert.ok(matchId);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(botMessages.some((m) => m.chatId === String(her.tgId) && /پیام/.test(m.text)), 'author told on Telegram');

    // she has the conversation, with his message in it, and it says where it came from
    const convs = await call('GET', '/v1/conversations', her.token);
    const c = convs.body.items.find((x: { id: string }) => x.id === matchId);
    assert.ok(c, 'the conversation is open');
    assert.equal(c.unread, 1, 'his message is its first one');
    assert.equal(c.origin.kind, 'wall', 'the chat knows it came from the Wall');
    assert.equal(c.origin.postId, p.id);
    assert.equal(c.origin.author, her.me.id);
    assert.equal(c.origin.requester, him.me.id);
    assert.ok(c.origin.text, 'and what the post said');

    // writing again just opens the same conversation; the author sees how many it started
    const again = await call('POST', `/v1/wall/${p.id}/chat`, him.token, { text: 'چه کتابی می‌خونی؟' });
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.matchId, again.body.existing], [matchId, true]);
    const seen = await call('GET', `/v1/wall/${p.id}`, him.token);
    assert.equal(seen.body.matchId, matchId, '«continue the conversation» link');
    const mine = await call('GET', '/v1/wall/mine', her.token);
    assert.equal(mine.body.items[0].chatCount, 1);
  });

  test('a request reported by enough people is taken down', async () => {
    const { her } = await pair();
    const p = (await post(her.token, { text: 'یه متن عادی ولی گزارش‌شده برای تست' })).body;
    for (let i = 0; i < 3; i++) {
      const r = await login();
      await onboard(r.token, 'male');
      assert.equal((await call('POST', `/v1/wall/${p.id}/report`, r.token, { reason: 'spam' })).status, 200);
    }
    assert.equal((await call('GET', `/v1/wall/${p.id}`, (await login()).token)).status, 403, 'onboarding users cannot use the wall');
    const viewer = await login();
    await onboard(viewer.token, 'male');
    assert.equal((await call('GET', `/v1/wall/${p.id}`, viewer.token)).status, 404);
    const [row] = await sql<{ status: string }[]>`SELECT status FROM wall_posts WHERE id = ${p.id}`;
    assert.equal(row!.status, 'removed');
  });

  test('photos are live as soon as they are uploaded', async () => {
    const u = await login();
    const me = await onboard(u.token, 'male');
    assert.equal(me.photos[0].status, 'approved');
  });
});

describe('the Wall feed', () => {
  test('«for me» shows only requests the viewer can answer, and points to an existing chat', async () => {
    const her = await login();
    const him = await login();
    await onboard(her.token, 'female', 25);
    await onboard(him.token, 'male', 28);
    const forMen = (await call('POST', '/v1/wall', her.token, { text: 'یه آقای اهل موسیقی برای گپ', lookingFor: 'male' })).body;
    const other = await login();
    await onboard(other.token, 'female', 26);
    const forWomen = (await call('POST', '/v1/wall', other.token, { text: 'یه دوست دختر برای کافه‌گردی', lookingFor: 'female' })).body;

    const all = (await call('GET', '/v1/wall?limit=30', him.token)).body.items.map((i: { id: string }) => i.id);
    assert.ok(all.includes(forMen.id) && all.includes(forWomen.id));
    const mine = (await call('GET', '/v1/wall?limit=30&forMe=1', him.token)).body.items.map((i: { id: string }) => i.id);
    assert.ok(mine.includes(forMen.id));
    assert.ok(!mine.includes(forWomen.id), 'a request for women is hidden from a man with «for me»');

    const chat = await call('POST', `/v1/wall/${forMen.id}/chat`, him.token, { text: 'سلام!' });
    assert.equal(chat.status, 200);
    const post = await call('GET', `/v1/wall/${forMen.id}`, him.token);
    assert.equal(post.body.matchId, chat.body.matchId, 'the card points at the conversation it opened');
  });
});

describe('pictures on bot messages', () => {
  test('a slot image is uploaded to Telegram once, then reused by file_id; long or picture-less texts go as text', async () => {
    const { saveBotMedia, sendWithMedia, removeBotMedia, forgetBotMediaCache } = await import('../../src/modules/bot/media.js');
    const calls: { kind: 'photo' | 'text'; photo?: unknown; caption?: string; silent?: boolean }[] = [];
    const fakeApi = {
      sendPhoto: async (_chat: unknown, photo: unknown, opts: { caption?: string; disable_notification?: boolean }) => {
        calls.push({ kind: 'photo', photo, caption: opts.caption, silent: opts.disable_notification });
        return { message_id: calls.length, photo: [{ file_id: 'small' }, { file_id: 'TG_FILE_1' }] };
      },
      sendMessage: async (_chat: unknown, _text: unknown, opts: { disable_notification?: boolean } = {}) => {
        calls.push({ kind: 'text', silent: opts.disable_notification });
        return { message_id: calls.length };
      },
    } as unknown as import('grammy').Api;

    // nothing uploaded yet: plain text
    await sendWithMedia(fakeApi, 1, 'message', '<b>پیام جدید!</b>');
    assert.equal(calls.at(-1)!.kind, 'text');

    const png = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#2a1640' } }).png().toBuffer();
    const admin = '00000000-0000-7000-8000-000000000001';
    await saveBotMedia('default', png, admin);
    forgetBotMediaCache();

    // a slot without its own picture uses the default one: uploaded the first time…
    await sendWithMedia(fakeApi, 1, 'message', '<b>پیام جدید!</b>');
    assert.equal(calls.at(-1)!.kind, 'photo');
    assert.notEqual(typeof calls.at(-1)!.photo, 'string', 'first send uploads the bytes');
    assert.equal(calls.at(-1)!.caption, '<b>پیام جدید!</b>');
    forgetBotMediaCache();
    // …and named by its Telegram id afterwards
    await sendWithMedia(fakeApi, 1, 'wall_like', 'یک نفر درخواستت رو لایک کرد');
    assert.equal(calls.at(-1)!.photo, 'TG_FILE_1', 'later sends reuse the file_id');

    // a personal message rings; the Wall's copy in the group never does
    assert.ok(!calls.at(-1)!.silent, 'a message to one person is not silenced');
    forgetBotMediaCache();
    await sendWithMedia(fakeApi, -100123, 'wall_post', 'یه درخواست تازه', { silent: true });
    assert.equal(calls.at(-1)!.silent, true, 'the group copy arrives without a sound');

    // a caption can't hold more than 1024 characters
    await sendWithMedia(fakeApi, 1, 'start', 'x'.repeat(1100));
    assert.equal(calls.at(-1)!.kind, 'text');

    // replacing the picture forgets the old Telegram id
    await saveBotMedia('default', png, admin);
    forgetBotMediaCache();
    await sendWithMedia(fakeApi, 1, 'start', 'سلام');
    assert.notEqual(typeof calls.at(-1)!.photo, 'string', 'a new picture is uploaded again');

    await removeBotMedia('default');
    forgetBotMediaCache();
  });
});

describe('the Markdown an admin writes', () => {
  test('becomes the HTML Telegram understands, and a bad link is refused before anything is sent', async () => {
    const { telegramHtml } = await import('../../src/lib/markdown.js');
    assert.equal(telegramHtml('*مهم* و _کج_'), '<b>مهم</b> و <i>کج</i>');
    assert.equal(telegramHtml('**پررنگ** __زیرخط__ ~~خط‌خورده~~ ||مخفی||'), '<b>پررنگ</b> <u>زیرخط</u> <s>خط‌خورده</s> <tg-spoiler>مخفی</tg-spoiler>');
    assert.equal(telegramHtml('[پشتیبانی](https://t.me/vibe?text=%D8%B3%D9%84%D8%A7%D9%85)'), '<a href="https://t.me/vibe?text=%D8%B3%D9%84%D8%A7%D9%85">پشتیبانی</a>');
    // anything that looks like a tag is text, never markup
    assert.equal(telegramHtml('<b>دستی</b> & <script>'), '&lt;b&gt;دستی&lt;/b&gt; &amp; &lt;script&gt;');
    // a marker glued to a word is left alone (snake_case, and the emoji-heavy texts admins paste)
    assert.equal(telegramHtml('نام_کاربری_من'), 'نام_کاربری_من');
    assert.equal(telegramHtml('🔥 فقط امروز! ۵۰٪ تخفیف 🔥'), '🔥 فقط امروز! ۵۰٪ تخفیف 🔥');
    // code is text, whatever it holds
    assert.equal(telegramHtml('`*نه*`'), '<code>*نه*</code>');
    assert.throws(() => telegramHtml('[بزن](javascript:alert(1))'), /معتبر نیست/);
    assert.throws(() => telegramHtml('[بزن](ftp://x.com/a)'), /معتبر نیست/);
    // a quote inside a link can't break out of the attribute
    assert.match(telegramHtml('[x](https://a.com/%22onmouseover=1)'), /^<a href="https:\/\/a\.com\/%22onmouseover=1">x<\/a>$/);
  });
});

describe('announcements with a picture and a button', () => {
  test('the admin’s picture and button ride along; the picture is uploaded once, then named by its id', async () => {
    const { saveAnnouncementImage, sendAnnouncementMedia, forgetBotMediaCache } = await import('../../src/modules/bot/media.js');
    const { announce } = await import('../../src/jobs.js');
    const u = await login();
    await onboard(u.token, 'male', 28);

    const png = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#2a1640' } }).png().toBuffer();
    const img = await saveAnnouncementImage(png);
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO announcements (title, body, segment, via_bot, image_key, image_preview, button_text, button_url)
      VALUES ('خبر تازه', 'یه خبر کوتاه', '{}'::jsonb, true, ${img.key}, ${img.preview}, 'گفتگو با پشتیبانی', 'https://t.me/vibe_support')
      RETURNING id`;
    const id = String(row!.id);

    botMessages.length = 0;
    await announce(id);
    const queued = botMessages.find((m) => m.chatId === String(u.tgId)) as unknown as
      | { button?: { text: string; url?: string }; announcementId?: string }
      | undefined;
    assert.ok(queued, 'the announcement is queued for him');
    assert.deepEqual(
      queued.button,
      [{ text: 'گفتگو با پشتیبانی', url: 'https://t.me/vibe_support' }, { text: '🔥 ورود به Vibe Chat' }],
      'the admin’s own button, and the way into the app under it — one message, two buttons',
    );
    assert.equal(queued.announcementId, id, 'and the announcement its picture belongs to');

    // the keyboard itself: two rows, the second one opening the Mini App
    const { keyboardFor } = await import('../../src/modules/bot/sender.js');
    const rows = keyboardFor(queued.button)!.inline_keyboard;
    assert.equal(rows.length, 2);
    assert.equal((rows[0]![0] as { url: string }).url, 'https://t.me/vibe_support');
    assert.ok((rows[1]![0] as { url?: string; web_app?: unknown }).url ?? (rows[1]![0] as { web_app?: unknown }).web_app, 'the second one goes to the app');

    // a button the admin left without a link already opens the app: it is not doubled
    const [plainBtn] = await sql<{ id: string }[]>`
      INSERT INTO announcements (title, body, via_bot, button_text) VALUES ('بدون لینک', 'متن', true, 'بزن بریم') RETURNING id`;
    botMessages.length = 0;
    await announce(String(plainBtn!.id));
    const one = botMessages.find((m) => m.chatId === String(u.tgId)) as unknown as { button?: unknown[] } | undefined;
    assert.deepEqual(one?.button, [{ text: 'بزن بریم' }], 'one button, which is the app itself');

    const calls: { photo: unknown; caption?: string }[] = [];
    const fakeApi = {
      sendPhoto: async (_chat: unknown, photo: unknown, opts: { caption?: string }) => {
        calls.push({ photo, caption: opts.caption });
        return { message_id: calls.length, photo: [{ file_id: 'small' }, { file_id: 'ANNOUNCE_FILE' }] };
      },
      sendMessage: async () => {
        calls.push({ photo: 'TEXT' });
        return { message_id: calls.length };
      },
    } as unknown as import('grammy').Api;

    // the first receiver uploads the picture, everyone after that just names it
    await sendAnnouncementMedia(fakeApi, 1, id, '<b>خبر تازه</b>');
    assert.notEqual(typeof calls.at(-1)!.photo, 'string', 'the first message uploads the bytes');
    assert.equal(calls.at(-1)!.caption, '<b>خبر تازه</b>');
    await sendAnnouncementMedia(fakeApi, 2, id, '<b>خبر تازه</b>');
    assert.equal(calls.at(-1)!.photo, 'ANNOUNCE_FILE', 'later messages reuse the file_id');

    // pinned for a day: the pin goes out with the message and its unpin is booked straight away
    const [pinned] = await sql<{ id: string }[]>`
      INSERT INTO announcements (title, body, via_bot, pin_hours) VALUES ('سنجاق', 'متن', true, 24) RETURNING id`;
    botMessages.length = 0;
    await announce(String(pinned!.id));
    const withPin = botMessages.find((m) => m.chatId === String(u.tgId)) as unknown as { pinHours?: number } | undefined;
    assert.equal(withPin?.pinHours, 24, 'the sender is told how long to keep it pinned');

    // a whole broadcast: the picture is uploaded once and named by its id for everyone else,
    // whether the messages go one after another or ten workers send them at the same moment
    const uploads = () => calls.filter((c) => typeof c.photo !== 'string').length;
    const before = uploads();
    for (let i = 0; i < 6; i++) await sendAnnouncementMedia(fakeApi, 100 + i, id, 'متن');
    await Promise.all(Array.from({ length: 10 }, (_, i) => sendAnnouncementMedia(fakeApi, 200 + i, id, 'متن')));
    assert.equal(uploads() - before, 0, '16 more messages, not one more upload');
    assert.equal(calls.slice(-16).every((c) => c.photo === 'ANNOUNCE_FILE'), true, 'every one of them named the same picture');

    // a brand new picture with ten senders starting at the same moment: one uploads, the others
    // wait for its file_id instead of each uploading their own copy
    const fresh = await saveAnnouncementImage(png);
    const [race] = await sql<{ id: string }[]>`
      INSERT INTO announcements (title, body, via_bot, image_key) VALUES ('هم‌زمان', 'متن', true, ${fresh.key}) RETURNING id`;
    const at = calls.length;
    await Promise.all(Array.from({ length: 10 }, (_, i) => sendAnnouncementMedia(fakeApi, 300 + i, String(race!.id), 'متن')));
    const raced = calls.slice(at);
    assert.equal(raced.filter((c) => typeof c.photo !== 'string').length, 1, 'ten at once, one upload');
    assert.equal(raced.filter((c) => c.photo === 'ANNOUNCE_FILE').length, 9, 'the other nine named it');

    // an announcement without its own picture falls back to the «announcement» slot (none here: text)
    const [plain] = await sql<{ id: string }[]>`INSERT INTO announcements (title, body, via_bot) VALUES ('بدون عکس', 'متن', true) RETURNING id`;
    forgetBotMediaCache();
    await sendAnnouncementMedia(fakeApi, 3, String(plain!.id), 'متن');
    assert.equal(calls.at(-1)!.photo, 'TEXT', 'no picture anywhere: plain text');
  });
});

describe('first impressions', () => {
  test('a newcomer is put in front of people online now', async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).newcomerFanout;
    await saveSettings({ newcomerFanout: 500 }, null);
    const him = await login();
    await onboard(him.token, 'male', 29);
    await call('GET', '/v1/discover?limit=1', him.token); // he has a deck already
    const newcomer = await login();
    await onboard(newcomer.token, 'female', 27);
    const next = await call('GET', '/v1/discover?limit=1', him.token);
    assert.equal(next.body.items[0]?.id, newcomer.me.id, 'the newcomer comes next in his deck');
    await saveSettings({ newcomerFanout: before }, null);
  });
});

describe('the rules of the app', () => {
  const say = (token: string, matchId: string, text: string) =>
    call('POST', `/v1/conversations/${matchId}/messages`, token, { text, clientId: 'c' + Math.random().toString(36).slice(2).padEnd(10, '0') });
  const forget = (id: string) => redis.del(`ust:${id}`, `card:${id}`);
  const write = (token: string, targetId: string, text = 'سلام! 👋') => call('POST', '/v1/discover/chat', token, { targetId, text });

  /** One writes to the other: returns the conversation id. */
  async function talking(a: { token: string }, b: { me: { id: string } }) {
    const r = await write(a.token, b.me.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.matchId as string;
  }

  /** The viewer's own deck, from scratch. */
  async function deck(u: { token: string }) {
    await call('POST', '/v1/discover/reset', u.token, {});
    const r = await call('GET', '/v1/discover?limit=30', u.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { items: { id: string }[]; exhausted: boolean };
  }

  test('an age range only filters once its owner chose it', async () => {
    const older = await login();
    await onboard(older.token, 'male', 52);
    const she = await login();
    await onboard(she.token, 'female', 25);

    let me = await call('GET', '/v1/me', she.token);
    assert.equal(me.body.preferences.ageSet, false);
    assert.deepEqual([me.body.preferences.minAge, me.body.preferences.maxAge], [18, 99], 'every age until she chooses');
    assert.ok((await deck(she)).items.some((i) => i.id === older.me.id), 'a suggestion hides nobody');
    assert.ok((await deck(older)).items.some((i) => i.id === she.me.id));

    assert.equal((await call('PATCH', '/v1/me/preferences', she.token, { minAge: 20, maxAge: 30 })).status, 200);
    me = await call('GET', '/v1/me', she.token);
    assert.equal(me.body.preferences.ageSet, true);
    assert.equal((await deck(she)).items.some((i) => i.id === older.me.id), false, 'now it is her choice: he is outside it');
    assert.equal((await deck(older)).items.some((i) => i.id === she.me.id), false, 'and he is not shown someone who excluded his age');
  });

  test('a shadow-banned account reaches nobody', async () => {
    const ghost = await login({ name: 'Ghost' });
    await onboard(ghost.token, 'male', 28);
    const friend = await login();
    await onboard(friend.token, 'female', 26);
    const stranger = await login();
    await onboard(stranger.token, 'female', 25);
    const matchId = await talking(ghost, friend); // from before the ban

    await sql`UPDATE users SET shadow_banned = true WHERE id = ${ghost.me.id}`;
    await forget(ghost.me.id);

    // a new conversation looks open to him, and never arrives
    botMessages.length = 0;
    const opened = await write(ghost.token, stranger.me.id, 'سلام! آشنا بشیم؟');
    assert.equal(opened.status, 200);
    assert.ok(opened.body.matchId, 'he is shown a conversation');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await call('GET', '/v1/conversations', stranger.token)).body.items.length, 0, 'she has nothing');
    assert.ok(!botMessages.some((m) => m.chatId === String(stranger.tgId)));
    assert.equal((await call('GET', '/v1/conversations', ghost.token)).body.items.length, 2, 'both are there for him');

    // messages: he sees his own, she sees nothing
    assert.equal((await say(ghost.token, matchId, 'سلام، هستی؟')).status, 200);
    assert.equal((await call('GET', `/v1/conversations/${matchId}/messages`, ghost.token)).body.items.length, 2);
    assert.equal((await call('GET', `/v1/conversations/${matchId}/messages`, friend.token)).body.items.length, 1, 'only what he sent before the ban');
    assert.equal((await call('GET', `/v1/conversations/${matchId}`, friend.token)).body.unread, 1);

    // the Wall: his message looks sent to him, and never arrives
    const p = (await call('POST', '/v1/wall', stranger.token, { text: 'دنبال یه هم‌صحبت برای عصرها هستم', lookingFor: 'male' })).body;
    const req = await call('POST', `/v1/wall/${p.id}/chat`, ghost.token, { text: 'سلام! منم هستم' });
    assert.equal(req.status, 200);
    assert.ok(req.body.matchId);
    assert.equal((await call('GET', '/v1/conversations', stranger.token)).body.items.length, 0);
    assert.equal((await call('POST', `/v1/wall/${p.id}/like`, ghost.token, {})).body.likeCount, 1, 'looks liked to him');
    assert.equal((await call('GET', `/v1/wall/${p.id}`, stranger.token)).body.likeCount, 0);
  });

  test('several reports act before a moderator does: shadow ban, hidden photos, lower trust', async () => {
    const loud = await login();
    await onboard(loud.token, 'male', 30);
    for (let i = 0; i < 4; i++) {
      const r = await login();
      await onboard(r.token, 'female', 22 + i);
      assert.equal((await call('POST', '/v1/reports', r.token, { userId: loud.me.id, reason: 'harassment' })).status, 200);
    }
    const [row] = await sql<{ shadow_banned: boolean; shadow_auto: boolean; trust: number }[]>`
      SELECT shadow_banned, shadow_auto, trust FROM users WHERE id = ${loud.me.id}`;
    assert.equal(row!.shadow_banned, true);
    assert.equal(row!.shadow_auto, true, 'flagged for a moderator');
    assert.ok(row!.trust <= 20, `trust dropped (got ${row!.trust})`);

    const model = await login();
    await onboard(model.token, 'male', 29);
    for (let i = 0; i < 2; i++) {
      const r = await login();
      await onboard(r.token, 'female', 24);
      await call('POST', '/v1/reports', r.token, { userId: model.me.id, reason: 'inappropriate_photos' });
    }
    // there is no photo review any more: reports go to moderators, the photos stay up
    const me = await call('GET', '/v1/me', model.token);
    assert.equal(me.body.photos[0].visible, true, 'photo reports no longer hide photos');
    const [u] = await sql<{ photo_count: number; shadow_banned: boolean }[]>`SELECT photo_count, shadow_banned FROM users WHERE id = ${model.me.id}`;
    assert.equal(u!.photo_count, 1);
    assert.equal(u!.shadow_banned, false, 'two photo reports are not enough for a shadow ban');
  });

  test('a conversation nobody answered is nudged once, then archived; no flooding before a reply', async () => {
    const he = await login({ name: 'Reza' });
    await onboard(he.token, 'male', 28, 'رضا');
    const she = await login({ name: 'Mina' });
    await onboard(she.token, 'female', 26, 'مینا');
    const matchId = await talking(he, she);
    const { matchCare } = await import('../../src/modules/chat/jobs.js');
    const nudges = async (token: string) =>
      (await call('GET', '/v1/notifications', token)).body.items.filter((n: { type: string }) => n.type === 'chat_nudge').length;

    await sql`UPDATE matches SET created_at = now() - interval '25 hours' WHERE id = ${matchId}`;
    await matchCare();
    await matchCare();
    assert.equal(await nudges(she.token), 1, 'the one who has not answered is nudged, once');

    await sql`UPDATE matches SET created_at = now() - interval '15 days' WHERE id = ${matchId}`;
    await matchCare();
    let list = await call('GET', '/v1/conversations', he.token);
    assert.ok(!list.body.items.some((c: { id: string }) => c.id === matchId), 'out of the main list');
    assert.equal(list.body.archivedCount, 1);
    const archive = await call('GET', '/v1/conversations?archived=1', he.token);
    assert.ok(archive.body.items.some((c: { id: string }) => c.id === matchId));

    // his first message already counts towards the «wait for a reply» limit
    for (let i = 0; i < 2; i++) assert.equal((await say(he.token, matchId, `سلام ${i}`)).status, 200);
    const fourth = await say(he.token, matchId, 'هستی؟');
    assert.equal(fourth.status, 409);
    assert.equal(fourth.body.code, 'wait_for_reply');
    list = await call('GET', '/v1/conversations', he.token);
    assert.ok(list.body.items.some((c: { id: string }) => c.id === matchId), 'a new message brings it back');
    assert.equal((await say(she.token, matchId, 'سلام! ببخشید دیر شد')).status, 200);
    assert.equal((await say(he.token, matchId, 'خواهش می‌کنم 🙂')).status, 200, 'she answered: the limit is gone');

    const [her] = await sql<{ openers_received: number; replies_given: number }[]>`
      SELECT openers_received, replies_given FROM users WHERE id = ${she.me.id}`;
    assert.deepEqual([her!.openers_received, her!.replies_given], [1, 1], 'she was written to, and she answered');
  });
});

describe('profiles the app runs itself', () => {
  /**
   * Human pacing is the whole point of these profiles, but it would also make the suite sit through
   * every typing indicator, and a run at four in the morning would find them all asleep. The signals
   * and the night are switched on only in the tests that are about them.
   */
  before(async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const { ai } = await getSettings();
    await saveSettings({ ai: { ...ai, presence: false, nightSleep: false } }, null);
  });

  /**
   * A profile's way of writing is normally spread around by its own seed, which is the point — but a
   * test about tone has to know what it asked for, so these tests pin it.
   */
  const TERSE = { emoji: 0 as const, punctuation: 0 as const, words: [3, 9] as [number, number], twoParts: 0, laugh: '' };

  /** Runs one test with different AI settings, and puts the old ones back afterwards. */
  async function withAi(patch: Record<string, unknown>, fn: () => Promise<void>) {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).ai;
    await saveSettings({ ai: { ...before, ...patch } as never }, null);
    try {
      await fn();
    } finally {
      await saveSettings({ ai: before }, null);
    }
  }

  /**
   * Stands in for the model: remembers what was asked, answers what the test wants. `shape` is the
   * wire format — Ollama's `{message:{content}}` by default, or an OpenAI gateway's `{choices}`.
   * `body` is whatever came back, so a test can hand over a thinking-only or malformed answer.
   */
  function fakeLlm(
    reply: string | Error | ((body: any) => string),
    opts: { shape?: 'ollama' | 'openai'; body?: unknown; status?: number } = {},
  ) {
    const seen: { url: string; body: any; auth: string | undefined }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (!href.startsWith('https://llm.test')) return real(url as never, init);
      seen.push({
        url: href,
        body: init?.body ? JSON.parse(String(init.body)) : null,
        auth: new Headers(init?.headers as Record<string, string>).get('authorization') ?? undefined,
      });
      if (reply instanceof Error) return new Response('model exploded', { status: opts.status ?? 500 });
      const text = typeof reply === 'function' ? reply(seen.at(-1)!.body) : reply;
      const body =
        opts.body ??
        (opts.shape === 'openai'
          ? { choices: [{ message: { role: 'assistant', content: text } }] }
          : { model: 'test', message: { role: 'assistant', content: text }, done: true });
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    return { seen, restore: () => void (globalThis.fetch = real) };
  }

  const admin = async () => {
    const { hashPassword } = await import('../../src/lib/tokens.js');
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO admins (id, username, password_hash, display_name, role)
      VALUES (${(await import('../../src/lib/ids.js')).uuidv7()}, ${'ai-admin-' + Math.random().toString(36).slice(2, 8)},
              ${await hashPassword('x'.repeat(12))}, 'tester', 'superadmin')
      RETURNING id`;
    return row!.id;
  };

  test('the panel makes them in a batch, and they are ordinary profiles with a persona', async () => {
    const adminId = await admin();
    const { createBot, listBots, updateBot } = await import('../../src/modules/ai/service.js');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await createBot({ name: `نیلوفر ${i + 1}`, gender: 'female', age: 24 + i, bio: 'عاشق کتاب و قهوه', persona: 'خجالتی و مهربون' }, adminId));
    }
    assert.equal(new Set(ids).size, 3, 'three separate profiles');
    const [u] = await sql<{ is_ai: boolean; status: string; telegram_id: string | null; can_dm: boolean; name: string }[]>`
      SELECT is_ai, status, telegram_id::text AS telegram_id, can_dm, name FROM users WHERE id = ${ids[0]!}`;
    assert.deepEqual([u!.is_ai, u!.status, u!.telegram_id, u!.can_dm], [true, 'active', null, false], 'live, and nobody can log in as it');
    const bots = await listBots();
    assert.ok(bots.length >= 3);
    assert.equal(bots.find((b) => b.user_id === ids[0])!.persona, 'خجالتی و مهربون');

    // switching one off takes it out of discovery too
    const off = await updateBot(ids[2]!, { enabled: false });
    assert.deepEqual([off.enabled, off.discoverable], [false, false]);
  });

  test('a newcomer meets them first, and they answer when written to', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot(
      { name: 'ساحل', gender: 'female', age: 26, bio: 'اهل کوه و قهوه', persona: 'پرانرژی و شوخ', model: 'test-model:1b', style: TERSE },
      adminId,
    );

    const him = await login({ name: 'Newbie' });
    await onboard(him.token, 'male', 29);
    const deck = await call('GET', '/v1/discover?limit=10', him.token);
    assert.equal(deck.body.items[0]?.id, botId, 'the first card a newcomer sees is one of ours');

    const opened = await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام ساحل! کوه رو دوست داری؟' });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const matchId = opened.body.matchId as string;
    // booking the answer is fire-and-forget, like the Telegram push: give it a tick
    await new Promise((r) => setTimeout(r, 80));
    const [booked] = await sql<{ peer_id: string; reason: string; interest: number; wait: number }[]>`
      SELECT peer_id, due_reason AS reason, interest, extract(epoch FROM next_due_at - now())::int AS wait
      FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.ok(booked, 'writing to one opens a conversation on her side');
    assert.deepEqual([booked!.peer_id, booked!.reason], [him.me.id, 'reply']);
    assert.ok(booked!.interest > 50, 'a real question about her raised her interest');
    // a stranger's first message is answered in minutes, never in seconds (and up to twice as long
    // again if this is one of the hours she is at work)
    assert.ok(booked!.wait >= 110 && booked!.wait <= 40 * 60, `minutes away, not seconds: ${booked!.wait}s`);

    // the worker's side: ask the model, post the answer as her
    const fake = fakeLlm('سلام! 😊 عاشق کوهم، جمعه‌ها می‌رم. تو کدوم مسیرها رو رفتی؟');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      fake.restore();
    }
    // the model's answer carried an emoji and a full stop, which this profile never writes: she is
    // asked once more, and when the second try is no better the text is repaired rather than binned
    assert.equal(fake.seen.length, 2, 'asked again, once');
    assert.match(fake.seen[1]!.body.messages.at(-1).content, /دوباره بنویس/, 'and told what was wrong');
    assert.equal(fake.seen[0]!.url, 'https://llm.test/api/chat');
    assert.equal(fake.seen[0]!.auth, 'Bearer test-key');
    assert.equal(fake.seen[0]!.body.model, 'test-model:1b', 'her own model wins over the default');
    assert.equal(fake.seen[0]!.body.stream, false);
    assert.equal(fake.seen[0]!.body.think, false, 'a reasoning model must answer, not think');
    assert.ok(fake.seen[0]!.body.options.num_predict > 0, 'the answer is capped in tokens');
    assert.equal(fake.seen[0]!.body.messages[0].role, 'system');
    assert.match(fake.seen[0]!.body.messages[0].content, /ساحل/, 'the system prompt says who she is');
    assert.match(fake.seen[0]!.body.messages[0].content, /هوش مصنوعی/, 'and that she never admits to being one');
    assert.deepEqual(fake.seen[0]!.body.messages.at(-1), { role: 'user', content: 'سلام ساحل! کوه رو دوست داری؟' });

    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, him.token);
    assert.equal(msgs.body.items[0].senderId, botId, 'her answer is the newest message');
    assert.match(msgs.body.items[0].body, /عاشق کوهم/);
    assert.doesNotMatch(msgs.body.items[0].body, /\p{Extended_Pictographic}/u, 'the emoji she never writes is gone');
    assert.ok(
      msgs.body.items.some((m: { kind: string; body: string }) => m.kind === 'system' && /پروفایلت/.test(m.body)),
      'she looked at his profile before answering, and he is told so',
    );
    const [stat] = await sql<{ replies: number; last_error: string | null }[]>`SELECT replies, last_error FROM ai_bots WHERE user_id = ${botId}`;
    assert.deepEqual([stat!.replies, stat!.last_error], [1, null]);

    // she does not answer twice over the same message
    const again = fakeLlm('باید ساکت بمونم');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      again.restore();
    }
    assert.equal(again.seen.length, 0, 'the last word is already hers');
  });

  test('the first answer is told to stay cool, a later one may warm up, and both get the spoken-Persian rules', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'پریا', gender: 'female', age: 25, persona: 'مهربون ولی محتاط' }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 27);
    const say = (text: string) =>
      call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'c' + Math.random().toString(36).slice(2, 12) });
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام پریا!' })).body.matchId as string;

    const first = fakeLlm('سلام، ممنون. خودت چطوری؟');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      first.restore();
    }
    const opening = first.seen[0]!.body.messages[0].content as string;
    assert.match(opening, /اولین جواب تو به یک غریبه/, 'her very first answer is told not to gush');
    assert.match(opening, /عزیزم/, 'and which endearments are off limits');
    assert.match(opening, /خانمی که هر روز از غریبه‌ها پیام می‌گیری/, 'a woman\u2019s profile starts cooler still');
    // the language rules ride along with every answer
    assert.match(opening, /می‌رم.*نه.*می‌روم/);
    assert.match(opening, /می‌باشد/, 'the bookish words it must never write');
    assert.match(opening, /نیم‌فاصله/, 'and that the spelling has to be right');

    // four exchanges later she is allowed to be warmer
    for (let i = 0; i < 3; i++) {
      assert.equal((await say(`پیام ${i}`)).status, 200);
      const more = fakeLlm(`جواب ${i}`);
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        more.restore();
      }
    }
    assert.equal((await say('خب بگو از خودت')).status, 200);
    const later = fakeLlm('من که گفتم 😄');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      later.restore();
    }
    const grown = later.seen[0]!.body.messages[0].content as string;
    assert.match(grown, /راحت‌تر باشی/, 'by now she can relax');
    assert.doesNotMatch(grown, /اولین جواب تو به یک غریبه/);
  });

  test('an answer may arrive as two short messages, and a run of messages gets quoted', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'ترانه', gender: 'female', age: 26 }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 30);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
    const say = (text: string) =>
      call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'c' + Math.random().toString(36).slice(2, 12) });

    // her first answer, split in two by a blank line
    const two = fakeLlm('سلام\n\nخودت چیکار می‌کنی؟');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      two.restore();
    }
    let msgs = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as {
      senderId: string;
      body: string;
      kind: string;
      replyTo: string | null;
    }[];
    const hers = msgs.filter((m) => m.senderId === botId && m.kind === 'text');
    assert.equal(hers.length, 2, 'one answer, two messages');
    assert.deepEqual(
      hers.map((m) => m.body).sort(),
      ['خودت چیکار می‌کنی؟', 'سلام'].sort(),
    );

    // he fires off three in a row: her answer hangs under the first of them
    const firstOfRun = (await say('راستی'))!.body.id as string;
    await say('یه سؤال داشتم');
    await say('کجای تهرانی؟');
    const run = fakeLlm('نمی‌گم');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      run.restore();
    }
    msgs = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items;
    assert.equal(msgs[0]!.body, 'نمی‌گم');
    assert.equal(msgs[0]!.replyTo, firstOfRun, 'she quotes the message she is answering');
  });

  test('each profile is told how she herself writes, not one rule for all of them', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');

    /** The system prompt this profile is given on her first answer. */
    const promptFor = async (style: Record<string, unknown>, traits?: Record<string, unknown>) => {
      const botId = await createBot({ name: 'شیدا', gender: 'female', age: 24, style, traits }, adminId);
      const him = await login();
      await onboard(him.token, 'male', 26);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام شیدا' })).body.matchId as string;
      const fake = fakeLlm('سلام');
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
      }
      return fake.seen[0]!.body.messages[0].content as string;
    };

    const terse = await promptFor(TERSE, { city: 'کرج', work: 'دانشجوی گرافیک', dislikes: ['سوال تکراری'] });
    assert.match(terse, /ایموجی و شکلک هیچ‌وقت ننویس/);
    assert.match(terse, /علامت نگارشی تقریباً نگذار/);
    assert.match(terse, /۳ تا ۹ کلمه|3 تا 9 کلمه/, 'how long her messages run');
    assert.match(terse, /ساکن کرج/, 'her character sheet is in the prompt');
    assert.match(terse, /سوال تکراری/, 'including what annoys her');
    assert.match(terse, /نمونهٔ لحن/, 'with an example of the tone, which is what a small model copies');
    assert.match(terse, /اصلاً گرم نگیر/, 'a stranger does not get a warm first answer');
    assert.match(terse, /هوش مصنوعی/, 'and she never admits to being one');

    const warm = await promptFor({ emoji: 2, punctuation: 2, words: [8, 24], twoParts: 0.4, laugh: '😂' });
    assert.match(warm, /ایموجی راحت بنویس/, 'another profile writes emoji freely');
    assert.doesNotMatch(warm, /ایموجی و شکلک هیچ‌وقت ننویس/);
    assert.match(warm, /۸ تا ۲۴ کلمه|8 تا 24 کلمه/);
    assert.match(warm, /😂/, 'and laughs her own way');
  });

  test('it types first, drops the punctuation, and gives up after the message ceiling', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).ai;
    await saveSettings({ ai: { ...before, maxMessages: 2, presence: true } }, null);
    try {
      const botId = await createBot({ name: 'هستی', gender: 'female', age: 25, style: TERSE }, adminId);
      const him = await login();
      await onboard(him.token, 'male', 29);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
      const say = (text: string) =>
        call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'c' + Math.random().toString(36).slice(2, 12) });

      // «در حال نوشتن…» reaches him before the message does
      const typings: unknown[] = [];
      const { redisSub } = await import('../../src/lib/redis.js');
      const onEvent = (_ch: string, raw: string) => {
        const ev = JSON.parse(raw) as { type: string };
        if (ev.type === 'typing') typings.push(ev);
      };
      await redisSub.subscribe(`u:${him.me.id}`);
      redisSub.on('message', onEvent);

      const fake = fakeLlm('سلام. خوبم، ممنون! تو چطوری؟');
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
        redisSub.off('message', onEvent);
      }
      assert.ok(typings.length >= 1, 'he saw her typing');

      const msgs = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as { senderId: string; body: string }[];
      const hers = msgs.find((m) => m.senderId === botId)!;
      assert.doesNotMatch(hers.body, /[.،!؛…]/, 'no full stops, commas or exclamation marks');
      assert.match(hers.body, /چطوری؟$/u, 'a question mark is allowed to stay');

      // her second message is her last: the ceiling is two
      assert.equal((await say('هوی')).status, 200);
      const second = fakeLlm('بله');
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        second.restore();
      }
      assert.equal((await say('هنوز هستی؟')).status, 200);
      const third = fakeLlm('نباید جواب بدم');
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        third.restore();
      }
      assert.equal(third.seen.length, 0, 'past the ceiling she is simply done');
      const after = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as { senderId: string; kind: string }[];
      assert.equal(after.filter((m) => m.senderId === botId && m.kind === 'text').length, 2);
    } finally {
      await saveSettings({ ai: before }, null);
    }
  });

  test('an admin forwards a message and the sender becomes a profile, with their picture', async () => {
    const { offerFromForward, createFromForward, isAiAdmin } = await import('../../src/modules/ai/forward.js');
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).ai;
    await saveSettings({ ai: { ...before, telegramAdmins: ['777001'], defaultAge: 27 } }, null);

    // Telegram's side: a profile picture for the forwarded sender, and the file behind it
    const png = await sharp({ create: { width: 600, height: 800, channels: 3, background: '#8b5cf6' } }).png().toBuffer();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('/file/bot')) return new Response(png, { status: 200 });
      return realFetch(url as never, init);
    }) as typeof globalThis.fetch;
    const { botApi } = await import('../../src/modules/bot/sender.js');
    const api = botApi()!;
    const asked: unknown[] = [];
    const origGetPhotos = api.getUserProfilePhotos;
    const origGetFile = api.getFile;
    api.getUserProfilePhotos = (async (id: number) => {
      asked.push(id);
      return { total_count: 1, photos: [[{ file_id: 'small-1', file_unique_id: 'a', width: 160, height: 160 }, { file_id: 'big-1', file_unique_id: 'b', width: 640, height: 640 }]] };
    }) as typeof api.getUserProfilePhotos;
    api.getFile = (async (fileId: string) => ({ file_id: fileId, file_unique_id: 'u', file_path: 'photos/x.jpg' })) as typeof api.getFile;

    try {
      assert.equal(await isAiAdmin(777001), true);
      assert.equal(await isAiAdmin(999999), false, 'nobody else may do this');

      // what the bot said, and the button it offered
      const replies: { text: string; markup?: unknown }[] = [];
      let edited = '';
      const answers: unknown[] = [];
      const ctx = {
        from: { id: 777001 },
        message: {
          forward_origin: { type: 'user', date: 0, sender_user: { id: 424242, is_bot: false, first_name: 'ترانه' } },
        },
        reply: async (text: string, opts?: { reply_markup?: unknown }) => void replies.push({ text, markup: opts?.reply_markup }),
        answerCallbackQuery: async (o: unknown) => void answers.push(o),
        editMessageText: async (text: string) => void (edited = text),
      } as never;

      assert.equal(await offerFromForward(ctx), true, 'the forward is taken as a request to make a profile');
      assert.match(replies[0]!.text, /ترانه/);
      assert.match(replies[0]!.text, /جنسیت: زن/, 'these profiles are always women');
      assert.match(replies[0]!.text, /سن: 27/);
      assert.match(replies[0]!.text, /از پروفایل همین فرستنده/, 'it found her picture');
      assert.deepEqual(asked, [424242], 'asked Telegram for that very account');

      // the token the button carries, then the tap itself
      const keys = (await redis.keys('aifwd:*')) as string[];
      assert.equal(keys.length, 1);
      const token = keys[0]!.slice('aifwd:'.length);
      await createFromForward(ctx, token);
      assert.match(edited, /ساخته شد/);
      assert.match(edited, /عکس پروفایل گذاشته شد/);

      const [made] = await sql<{ id: string; gender: string; is_ai: boolean; photo_count: number; verified: boolean }[]>`
        SELECT id, gender, is_ai, photo_count, verified FROM users WHERE name = 'ترانه' AND is_ai ORDER BY created_at DESC LIMIT 1`;
      assert.ok(made, 'the profile exists');
      assert.deepEqual([made!.gender, made!.is_ai, made!.photo_count, made!.verified], ['female', true, 1, true]);
      assert.equal((await redis.get(`aifwd:${token}`)) ?? null, null, 'the candidate is used up');

      // the same token twice does nothing
      await createFromForward(ctx, token);
      assert.ok(answers.some((a) => typeof a === 'object' && a && /منقضی/.test((a as { text?: string }).text ?? '')));

      // a forward from a channel is not a person
      const fromChannel = {
        from: { id: 777001 },
        message: { forward_origin: { type: 'channel', date: 0, chat: { id: -100, type: 'channel', title: 'ch' }, message_id: 1 } },
        reply: async () => undefined,
      } as never;
      assert.equal(await offerFromForward(fromChannel), false, 'nothing to make a profile out of');
    } finally {
      api.getUserProfilePhotos = origGetPhotos;
      api.getFile = origGetFile;
      globalThis.fetch = realFetch;
      await saveSettings({ ai: before }, null);
    }
  });

  test('the Ollama adapter speaks its own wire format, and says so when a model only thinks', async () => {
    const { chat, listModels, LlmError } = await import('../../src/lib/llm.js');

    // an ordinary answer
    const ok = fakeLlm('سلام');
    try {
      assert.equal(await chat([{ role: 'user', content: 'سلام' }], { model: 'm:1b', maxTokens: 90, temperature: 0.7 }), 'سلام');
    } finally {
      ok.restore();
    }
    assert.equal(ok.seen[0]!.url, 'https://llm.test/api/chat');
    assert.deepEqual(ok.seen[0]!.body.options, { temperature: 0.7, top_p: 0.95, num_predict: 90 });
    assert.equal(ok.seen[0]!.body.think, false);
    assert.equal(ok.seen[0]!.body.max_tokens, undefined, 'max_tokens belongs to the other provider');

    // a reasoning model that spent the whole budget thinking
    const thinking = fakeLlm('', { body: { message: { role: 'assistant', content: '', thinking: 'hmm' } } });
    try {
      await assert.rejects(
        () => chat([{ role: 'user', content: 'سلام' }], { model: 'm:1b' }),
        (e: unknown) => e instanceof LlmError && /reasoning only/.test(e.message),
      );
    } finally {
      thinking.restore();
    }

    // /api/tags is empty or absent on the hosted API: an empty list, not an error
    const tags = fakeLlm('', { body: { models: [{ name: 'gemma4:31b' }, { model: 'qwen3:8b' }] } });
    try {
      assert.deepEqual(await listModels(), ['gemma4:31b', 'qwen3:8b']);
    } finally {
      tags.restore();
    }
    const missing = fakeLlm(new Error('nope'), { status: 404 });
    try {
      assert.deepEqual(await listModels(), [], 'a 404 from /api/tags is an empty list');
    } finally {
      missing.restore();
    }
  });

  test('she comes online, reads it and types before answering — and the dashboard numbers stay honest', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'نگار', gender: 'female', age: 26, model: 'test-model:1b', style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 29);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام نگار' })).body.matchId as string;
    await sql`UPDATE users SET last_active_at = now() - interval '3 hours' WHERE id = ${botId}`;
    await redis.del(`ai:seen:${botId}`);
    await redis.del(`online:${botId}`);

    published.length = 0;
    const fake = fakeLlm('سلام');
    await withAi({ presence: true, nightSleep: false }, async () => {
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
      }
    });

    // the green dot, for a while — and nothing that would show up in the admin's counts
    assert.equal(await redis.exists(`online:${botId}`), 1, 'she shows as online');
    assert.ok((await redis.ttl(`online:${botId}`)) > 0, 'and goes grey on her own, without being deleted');
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date());
    assert.equal(await redis.sismember(`dau:${day}`, botId), 0, 'she is not counted as an active user');
    const buckets = await redis.keys('onl:*');
    for (const b of buckets) assert.equal(await redis.sismember(b, botId), 0, '«online now» on the dashboard is not inflated');

    // his message turned read, and the receipt his app got says up to which one
    const [his] = await sql<{ id: string }[]>`
      SELECT max(id)::text AS id FROM messages
      WHERE match_id = ${matchId} AND sender_id = ${him.me.id} AND NOT ghost AND kind = 'text'`;
    const receipt = published.find((e) => e.type === 'message.read' && e.to === him.me.id);
    assert.ok(receipt, 'his ticks turned blue');
    assert.equal(receipt!.data.userId, botId);
    assert.ok(BigInt(receipt!.data.upTo as string) >= BigInt(his!.id), 'she read everything he had sent');

    // what reached his app, in order (the system notice about the profile visit is not a signal)
    const mine = published
      .filter((e) => e.to === him.me.id && (e.type !== 'message.new' || (e.data.senderId === botId && e.data.kind === 'text')))
      .map((e) => e.type);
    const read = mine.indexOf('message.read');
    const typing = mine.indexOf('typing');
    const sent = mine.indexOf('message.new');
    assert.ok(read >= 0 && typing >= 0 && sent >= 0, `all three signals reached him: ${mine.join(',')}`);
    assert.ok(read < typing && typing < sent, `read, then typing, then the message: ${mine.join(',')}`);
    assert.equal(published.find((e) => e.type === 'typing')!.data.userId, botId);

    const [seen] = await sql<{ fresh: boolean }[]>`
      SELECT last_active_at > now() - interval '2 minutes' AS fresh FROM users WHERE id = ${botId}`;
    assert.equal(seen!.fresh, true, '«آخرین بازدید» moved to just now');
  });

  test('a message at night is answered in the morning, not at three', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const { tehran } = await import('../../src/modules/ai/schedule.js');
    const botId = await createBot({ name: 'هستی', gender: 'female', age: 24 }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 28);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'بیداری؟' })).body.matchId as string;

    // she went to bed an hour ago, whatever the clock happens to say while this test runs
    // her own bedtime is spread up to an hour and a quarter around the setting, so leave room:
    // asleep since at least 75 minutes ago, awake again in at least two and a half hours
    const now = tehran().minutes;
    const sleepAt = (now - 150 + 1440) % 1440;
    const wakeAt = (now + 240) % 1440;
    await new Promise((r) => setTimeout(r, 80));
    // the ticker has claimed the turn — that is what clears the due time — and now the worker runs
    // it and finds her asleep
    await sql`UPDATE ai_threads SET next_due_at = NULL WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    const fake = fakeLlm('نباید الان جواب بدم');
    await withAi({ presence: true, nightSleep: true, sleepAt, wakeAt }, async () => {
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
      }
    });
    assert.equal(fake.seen.length, 0, 'the model is not even asked');
    assert.equal(await redis.exists(`online:${botId}`), 0, 'she does not come online in her sleep');
    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, him.token);
    assert.equal(msgs.body.items.filter((m: { senderId: string }) => m.senderId === botId).length, 0, 'she said nothing');

    const [again] = await sql<{ wait: number; reason: string }[]>`
      SELECT extract(epoch FROM next_due_at - now())::int AS wait, due_reason AS reason
      FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.ok(again?.wait, 'the answer is booked again, not thrown away');
    assert.equal(again!.reason, 'reply');
    // her hours put waking four hours out, and she gets to her phone 10–70 minutes after that
    assert.ok(again!.wait > 2 * 3600, `it waits for the morning, not for minutes: ${again!.wait}s`);
    assert.ok(again!.wait < 7 * 3600, `and not for a whole day: ${again!.wait}s`);
  });

  test('the clock these profiles live on is Tehran, and each of them keeps its own hours', async () => {
    const { asleepAt, busyAt, defaultSchedule, nextWake, tehran, tehranAt } = await import('../../src/modules/ai/schedule.js');
    const hours = { wake: 510, sleep: 1470, busy: [[600, 1020]] as [number, number][], off: [4, 5] };

    const night = tehranAt(new Date(), 0, 3 * 60);
    const noon = tehranAt(new Date(), 0, 12 * 60);
    assert.equal(tehran(night).minutes, 180, 'the wall clock is read in Tehran time');
    assert.equal(asleepAt(hours, night), true, '03:00 is the middle of her night');
    assert.equal(asleepAt(hours, noon), false);
    assert.equal(tehran(nextWake(hours, night)).minutes, 510, 'she wakes at 08:30, not at midnight');
    assert.ok(nextWake(hours, night).getTime() > night.getTime());
    assert.equal(nextWake(hours, noon).getTime(), noon.getTime(), 'already awake: now');
    assert.equal(busyAt(hours, noon), tehran(noon).day !== 4 && tehran(noon).day !== 5, 'at work, unless it is the weekend');

    // a night of zero length is how «no sleeping hours at all» is expressed
    assert.equal(asleepAt({ ...hours, wake: 0, sleep: 0 }, night), false);

    // the same profile keeps the same habits forever; two profiles do not share them
    const one = '11111111-1111-1111-1111-111111111111';
    assert.deepEqual(defaultSchedule(one), defaultSchedule(one), 'a restart does not change her hours');
    const wakes = new Set(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((x) => defaultSchedule(`${x}0000000-0000-0000-0000-000000000000`).wake),
    );
    assert.ok(wakes.size > 1, 'they do not all get up at the same minute');
    for (const w of wakes) assert.ok(w >= 435 && w <= 585, `each wakes somewhere around the hour the admin set: ${w}`);
  });

  test('a retry of the same booking cannot answer twice, and a message that lands mid-answer is not lost', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'ترانه', gender: 'female', age: 25, style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 30);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
    const say = (text: string) =>
      call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'mid' + Math.random().toString(36).slice(2, 12) });
    const hers = async () =>
      (
        await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM messages WHERE match_id = ${matchId} AND sender_id = ${botId} AND kind = 'text'`
      )[0]!.n;

    const first = fakeLlm('سلام چه خبر');
    try {
      await replyTurn(matchId, botId, him.me.id, 1_765_000_000_000);
    } finally {
      first.restore();
    }
    assert.equal(await hers(), 1);

    // he writes again while that answer is on its way, and the queue retries the same booking:
    // the client id comes from the booking, so the retry writes over the same row
    await say('بیداری؟');
    const retry = fakeLlm('هنوز همونم');
    try {
      await replyTurn(matchId, botId, him.me.id, 1_765_000_000_000);
    } finally {
      retry.restore();
    }
    assert.equal(await hers(), 1, 'a retry of one booking is one answer');

    // and his second message still gets its own answer — the old code saw that she had spoken last
    // and dropped it on the floor
    const next = fakeLlm('آره بیدارم');
    try {
      await replyTurn(matchId, botId, him.me.id, 1_765_000_600_000);
    } finally {
      next.restore();
    }
    assert.equal(await hers(), 2, 'nothing of his is left unanswered');
  });

  test('a phone number is cut out, and «I am a language model» is never sent at all', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const him = await login();
    await onboard(him.token, 'male', 31);

    const chatWith = async (name: string, reply: string) => {
      const botId = await createBot({ name, gender: 'female', age: 26, style: TERSE }, adminId);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
      const fake = fakeLlm(reply);
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
      }
      const items = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as { senderId: string; kind: string; body: string }[];
      const [row] = await sql<{ last_error: string | null }[]>`SELECT last_error FROM ai_bots WHERE user_id = ${botId}`;
      return { calls: fake.seen.length, said: items.filter((m) => m.senderId === botId && m.kind === 'text').map((m) => m.body), error: row!.last_error };
    };

    // a number she must not hand out: she is asked again, and what is left of the answer is sent
    const number = await chatWith('سمیرا', 'شمارم ۰۹۱۲۱۲۳۴۵۶۷ بهم زنگ بزن');
    assert.equal(number.calls, 2, 'asked again before anything was posted');
    assert.equal(number.said.length, 1);
    assert.doesNotMatch(number.said[0]!, /\d|[۰-۹]/u, 'no number reached him');
    assert.match(number.said[0]!, /زنگ بزن/, 'the rest of what she said did');

    // an admission cannot be patched up, so she says nothing and the panel is told why
    const reveal = await chatWith('نازی', 'من یک هوش مصنوعی هستم و نمی‌تونم کمکت کنم');
    assert.equal(reveal.said.length, 0, 'nothing was sent');
    assert.match(reveal.error ?? '', /آدم نیستی/, 'and the panel can see what happened');
  });

  test('now and then an answer comes as two messages, a moment apart', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    // twoParts = 1: this profile always sends the second thought separately
    const botId = await createBot(
      { name: 'لاله', gender: 'female', age: 27, style: { ...TERSE, punctuation: 1, words: [4, 20], twoParts: 1 } },
      adminId,
    );
    const him = await login();
    await onboard(him.token, 'male', 29);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
    const fake = fakeLlm('سلام خوبی؟ منم تازه رسیدم خونه');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      fake.restore();
    }
    const items = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as {
      senderId: string;
      kind: string;
      body: string;
      replyTo: unknown;
    }[];
    const hers = items.filter((m) => m.senderId === botId && m.kind === 'text').reverse();
    assert.equal(hers.length, 2, `two messages, not one: ${JSON.stringify(hers.map((m) => m.body))}`);
    assert.match(hers[0]!.body, /^سلام خوبی؟$/);
    assert.match(hers[1]!.body, /تازه رسیدم خونه/);
    assert.equal(hers[1]!.replyTo, null, 'her own second message is not a reply to him');
  });

  test('how long she takes depends on how the conversation is going', async () => {
    const { nextReplyAt, shouldIgnore, scoreMessage, nextState } = await import('../../src/modules/ai/behaviour.js');
    // a profile with no night and no working hours, so only the conversation decides
    const always = { wake: 0, sleep: 0, busy: [] as [number, number][], off: [] as number[] };
    const mid = () => 0.5;
    const bucket = (interest: number, over: Record<string, unknown> = {}) =>
      nextReplyAt(always, { interest, firstReply: false, peerGapMs: 30_000, rand: mid, ...over }).bucket;

    assert.equal(bucket(80), 'instant', 'he answered in seconds and she is interested');
    assert.equal(bucket(80, { firstReply: true }), 'normal', 'but her very first word is never instant');
    assert.equal(bucket(80, { peerGapMs: 20 * 60_000 }), 'quick', 'he took twenty minutes, so she will not answer in ten seconds');
    assert.equal(bucket(55), 'quick');
    assert.equal(bucket(35), 'normal');
    assert.equal(bucket(10), 'slow');

    // nothing ever waits more than six hours, however badly it is going
    const worst = nextReplyAt(always, { interest: 0, firstReply: false, peerGapMs: 5 * 3_600_000, rand: () => 0.999 });
    assert.ok(worst.at.getTime() - Date.now() <= 6 * 3_600_000 + 2000, 'six hours is the ceiling');

    // whether she answers at all
    assert.equal(shouldIgnore({ interest: 70, firstMessage: false, ignoredInARow: 0, rand: () => 0 }), false, 'a good conversation always gets an answer');
    assert.equal(shouldIgnore({ interest: 20, firstMessage: false, ignoredInARow: 0, rand: () => 0.1 }), true, 'a dull one does not always');
    assert.equal(shouldIgnore({ interest: 20, firstMessage: true, ignoredInARow: 0, rand: () => 0 }), false, 'never the first message');
    assert.equal(shouldIgnore({ interest: 20, firstMessage: false, ignoredInARow: 1, rand: () => 0 }), false, 'and never twice running');

    // what a message is worth
    assert.ok(scoreMessage('تو کجا زندگی میکنی؟ منم تهرانم و کار میکنم', {}) > 0, 'a real question about her');
    assert.ok(scoreMessage('سلام', {}) < 0, '«سلام» again, and nothing else');
    assert.ok(scoreMessage('شمارتو بده', { asksForContact: true }) <= -15, 'asking for her number');
    assert.ok(scoreMessage('***', { rude: true }) <= -25, 'an insult');
    assert.ok(scoreMessage('خوبی؟', { silentDays: 9 }) < scoreMessage('خوبی؟', { silentDays: 0 }), 'a week of silence costs him');

    // and where the conversation stands
    assert.equal(nextState(60, 0, 'active'), 'active');
    assert.equal(nextState(10, 0, 'active'), 'fading', 'nearly out of interest');
    assert.equal(nextState(20, 0, 'fading'), 'fading', 'and it takes a real recovery to come back');
    assert.equal(nextState(30, 0, 'fading'), 'active');
    assert.equal(nextState(0, 0, 'fading'), 'done');
    assert.equal(nextState(80, 5, 'active'), 'done', 'five unanswered in a row and she has left');
    assert.equal(nextState(80, 0, 'blocked'), 'blocked', 'a closed conversation stays closed');
  });

  test('two ticks at the same moment never take the same turn', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { claimDue } = await import('../../src/modules/ai/memory.js');
    const botId = await createBot({ name: 'ویدا', gender: 'female', age: 28, style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 30);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام ویدا' })).body.matchId as string;
    await new Promise((r) => setTimeout(r, 80));
    await sql`UPDATE ai_threads SET next_due_at = now() - interval '1 minute' WHERE match_id = ${matchId} AND bot_id = ${botId}`;

    const [a, b] = await Promise.all([claimDue(50), claimDue(50)]);
    const mine = [...a, ...b].filter((c) => c.match_id === matchId);
    assert.equal(mine.length, 1, 'exactly one tick got the turn');
    assert.deepEqual([mine[0]!.bot_id, mine[0]!.peer_id, mine[0]!.due_reason], [botId, him.me.id, 'reply']);
    const [row] = await sql<{ due: Date | null }[]>`
      SELECT next_due_at AS due FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.equal(row!.due, null, 'and the conversation is no longer owed anything');
  });

  test('an insult ends it: she stops answering that conversation for good', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const words = (await getSettings()).bannedWords;
    await saveSettings({ bannedWords: [...words, 'خفه'] }, null);
    try {
      const botId = await createBot({ name: 'رزا', gender: 'female', age: 26, style: TERSE }, adminId);
      const him = await login();
      await onboard(him.token, 'male', 33);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام رزا' })).body.matchId as string;
      await new Promise((r) => setTimeout(r, 80));

      const say = (text: string) =>
        call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'r' + Math.random().toString(36).slice(2, 12) });
      // the app stars the word out, which is also how she knows what she was called
      for (let i = 0; i < 3; i++) {
        await say('خفه شو دیگه');
        await new Promise((r) => setTimeout(r, 80));
      }
      const [thread] = await sql<{ state: string; interest: number; due: Date | null }[]>`
        SELECT state, interest, next_due_at AS due FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
      assert.equal(thread!.interest, 0, 'there is nothing left of her interest');
      assert.equal(thread!.state, 'done');
      assert.equal(thread!.due, null, 'and nothing is owed: she does not answer this one again');
    } finally {
      await saveSettings({ bannedWords: words }, null);
    }
  });

  test('she comes back once to someone who never answered, and only once', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { followupTurn, replyTurn, sweepFollowups } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'بهار', gender: 'female', age: 27, style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 30);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام بهار خوبی؟' })).body.matchId as string;
    await new Promise((r) => setTimeout(r, 80));

    // she answered, and he never came back
    const first = fakeLlm('سلام ممنون');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      first.restore();
    }
    await sql`UPDATE ai_threads SET interest = 70 WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.equal(await sweepFollowups(), 0, 'nobody writes again after one minute');

    // nine hours of silence later
    await sql`UPDATE matches SET last_message_at = now() - interval '9 hours' WHERE id = ${matchId}`;
    assert.equal(await sweepFollowups(), 1, 'now she might');
    const [booked] = await sql<{ reason: string; times: number; wait: number }[]>`
      SELECT due_reason AS reason, followed_up AS times, extract(epoch FROM next_due_at - now())::int AS wait
      FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.deepEqual([booked!.reason, booked!.times], ['followup', 1]);
    assert.ok(booked!.wait > 60, 'and not this very second');

    const nudge = fakeLlm('راستی اون آهنگ رو گوش دادی');
    try {
      await followupTurn(matchId, botId, him.me.id);
    } finally {
      nudge.restore();
    }
    const ask = nudge.seen[0]!.body.messages.at(-1).content as string;
    assert.match(ask, /دلخور و طلبکار نباش/, 'the one thing a model gets wrong here');
    const items = (await call('GET', `/v1/conversations/${matchId}/messages`, him.token)).body.items as { senderId: string; body: string; kind: string }[];
    assert.match(items[0]!.body, /آهنگ/, 'she wrote again');
    assert.equal(items[0]!.senderId, botId);

    // and that is her one go: she does not keep knocking
    await sql`UPDATE matches SET last_message_at = now() - interval '30 hours' WHERE id = ${matchId}`;
    assert.equal(await sweepFollowups(), 0, 'once is all she does');

    // nor does a conversation she has lost interest in get one at all
    const [other] = await sql<{ id: string }[]>`SELECT ${matchId}::uuid AS id`;
    await sql`UPDATE ai_threads SET followed_up = 0, interest = 40 WHERE match_id = ${other!.id} AND bot_id = ${botId}`;
    assert.equal(await sweepFollowups(), 0, 'and not one she had stopped caring about');
  });

  test('she writes first only if an admin turns it on, once per person and never twice', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { openTurn, sweepOpeners } = await import('../../src/modules/ai/reply.js');
    const him = await login();
    await onboard(him.token, 'male', 28);

    // off unless an admin says otherwise: it is the one thing here that reaches someone who did
    // not ask for it
    assert.equal(await sweepOpeners(), 0, 'nobody is written to by default');

    await withAi({ openersPerDay: 1, nightSleep: false, presence: false }, async () => {
      assert.ok((await sweepOpeners()) >= 1, 'switched on, she picks someone');
      const mine = await sql<{ bot_id: string }[]>`SELECT bot_id FROM ai_openers WHERE user_id = ${him.me.id}`;
      assert.equal(mine.length, 1, 'he hears from exactly one of them');
      await sweepOpeners();
      const after = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_openers WHERE user_id = ${him.me.id}`;
      assert.equal(after[0]!.n, 1, 'and not from a second one a minute later');

      // the turn itself: it is the message that creates the conversation, so nobody is ever shown
      // an empty chat waiting for her
      const botId = await createBot({ name: 'ملیکا', gender: 'female', age: 25, style: TERSE }, adminId);
      const other = await login();
      await onboard(other.token, 'male', 31);
      const open = fakeLlm('سلام منم تازه اینجا اومدم');
      try {
        await openTurn(botId, other.me.id);
      } finally {
        open.restore();
      }
      assert.match(open.seen[0]!.body.messages.at(-1).content, /اولین پیام/, 'the model is told this is a first message');
      const convos = await call('GET', '/v1/conversations', other.token);
      const hers = (convos.body.items as { peer: { id: string }; lastMessage: { preview: string } | null }[]).find((c) => c.peer.id === botId);
      assert.ok(hers, 'he has a conversation with her now');
      assert.match(hers!.lastMessage?.preview ?? '', /تازه اینجا اومدم/, 'which starts with what she wrote');

      // her day's allowance is spent, so the second person hears nothing
      const third = await login();
      await onboard(third.token, 'male', 29);
      const again = fakeLlm('سلام');
      try {
        await openTurn(botId, third.me.id);
      } finally {
        again.restore();
      }
      assert.equal(again.seen.length, 0, 'one a day is one a day');
    });
  });

  test('every dozen answers she writes the conversation down, so she still knows it next week', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'سوگند', gender: 'female', age: 26, style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 29);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام من معلمم' })).body.matchId as string;
    await new Promise((r) => setTimeout(r, 80));

    // summaryEvery = 1: she writes it down after this one answer
    const fake = fakeLlm((body: any) =>
      String(body.messages.at(-1).content).includes('خلاصه کن')
        ? 'خلاصه: دربارهٔ کوه و قهوه حرف زدند و قرار شد آخر هفته حرف بزنند\nنکته: شغلش = معلم'
        : 'سلام منم تازه رسیدم',
    );
    await withAi({ summaryEvery: 1 }, async () => {
      try {
        await replyTurn(matchId, botId, him.me.id);
      } finally {
        fake.restore();
      }
    });

    const [thread] = await sql<{ summary: string; facts: Record<string, string>; summarised_at: string }[]>`
      SELECT summary, facts, summarised_at::text AS summarised_at FROM ai_threads WHERE match_id = ${matchId} AND bot_id = ${botId}`;
    assert.match(thread!.summary, /کوه و قهوه/, 'what the conversation was about');
    assert.equal(thread!.facts['شغلش'], 'معلم', 'and the thing worth remembering about him');
    assert.ok(Number(thread!.summarised_at) > 0, 'up to the message it covers');
    const [logged] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ai_turns WHERE bot_id = ${botId} AND kind = 'summary'`;
    assert.equal(logged!.n, 1, 'and the panel can see it happened');

    // the next answer is given the summary, not sixteen messages and a guess
    const next = fakeLlm('باشه');
    try {
      await call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text: 'یادت هست چی گفتم؟', clientId: 'memo1234abcd' });
      await new Promise((r) => setTimeout(r, 80));
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      next.restore();
    }
    const prompt = next.seen[0]!.body.messages[0].content as string;
    assert.match(prompt, /کوه و قهوه/, 'she remembers the conversation');
    assert.match(prompt, /شغلش/, 'and what she knows about him');
  });

  test('the hourly ceiling makes them wait instead of running up a bill', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const { usage } = await import('../../src/modules/ai/budget.js');
    for (const key of await redis.keys('aicalls:*')) await redis.del(key);

    const botId = await createBot({ name: 'یاسمن', gender: 'female', age: 24, style: TERSE }, adminId);
    const one = await login();
    await onboard(one.token, 'male', 27);
    const two = await login();
    await onboard(two.token, 'male', 28);
    const first = (await call('POST', '/v1/discover/chat', one.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
    const second = (await call('POST', '/v1/discover/chat', two.token, { targetId: botId, text: 'سلام' })).body.matchId as string;
    await new Promise((r) => setTimeout(r, 80));
    // the ticker claims a turn before running it, which is what clears the due time
    await sql`UPDATE ai_threads SET next_due_at = NULL WHERE bot_id = ${botId}`;

    await withAi({ callsPerHour: 1, summaryEvery: 0 }, async () => {
      const fake = fakeLlm('سلام');
      try {
        await replyTurn(first, botId, one.me.id);
        assert.equal(fake.seen.length, 1, 'the first answer costs one call');
        // the hour's allowance is spent: the second conversation waits rather than failing
        await replyTurn(second, botId, two.me.id);
        assert.equal(fake.seen.length, 1, 'and the second asks nothing');
      } finally {
        fake.restore();
      }
      const now = await usage();
      assert.deepEqual([now.hour, now.perHour], [1, 1]);
      const [waiting] = await sql<{ wait: number; reason: string }[]>`
        SELECT extract(epoch FROM next_due_at - now())::int AS wait, due_reason AS reason
        FROM ai_threads WHERE match_id = ${second} AND bot_id = ${botId}`;
      assert.equal(waiting!.reason, 'reply');
      assert.ok(waiting!.wait > 10 * 60 && waiting!.wait <= 15 * 60, `it comes back in a quarter of an hour: ${waiting!.wait}s`);
      const said = (await call('GET', `/v1/conversations/${second}/messages`, two.token)).body.items as { senderId: string }[];
      assert.equal(said.filter((m) => m.senderId === botId).length, 0, 'and says nothing meanwhile');
    });
    for (const key of await redis.keys('aicalls:*')) await redis.del(key);
  });

  test('the panel can try a message on a profile without anyone on the other side', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { dryRun } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'دلارام', gender: 'female', age: 25, style: TERSE, traits: { city: 'اصفهان' } }, adminId);
    const fake = fakeLlm('سلام خوبم');
    let tried;
    try {
      tried = await dryRun(botId, 'سلام کجایی؟');
    } finally {
      fake.restore();
    }
    assert.deepEqual(tried!.parts, ['سلام خوبم']);
    assert.match(tried!.prompt, /ساکن اصفهان/, 'the prompt comes back too, which is what an admin needs to see');
    const posted = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM messages WHERE sender_id = ${botId}`;
    assert.equal(posted[0]!.n, 0, 'and nothing was sent to anybody');
  });

  test('they learn the register from real users here, not from a guess at it', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const { forgetVoiceSamples, voiceSamples } = await import('../../src/modules/ai/voice.js');

    // real women, writing the way people actually write here
    const said = [
      'خوبی؟ منم تازه بیدار شدم',
      'وای چه باحال، منم عاشق کوهم',
      'نه بابا کجا بودی تو',
      'امروز سر کار بودم خسته‌ام',
      'اره دقیقا منم همین حس رو دارم',
      'چه عکس قشنگی گرفتی',
      'شب بخیر فردا حرف میزنیم',
      // these must never become samples
      'شمارم ۰۹۱۲۳۴۵۶۷۸۹',
      'به اینستام پیام بده @someone',
    ];
    const man = await login();
    await onboard(man.token, 'male', 30);
    for (const text of said) {
      const her = await login();
      await onboard(her.token, 'female', 26);
      const matchId = (await call('POST', '/v1/discover/chat', her.token, { targetId: man.me.id, text: 'سلام' })).body.matchId as string;
      await call('POST', `/v1/conversations/${matchId}/messages`, her.token, { text, clientId: 'v' + Math.random().toString(36).slice(2, 12) });
    }

    await forgetVoiceSamples();
    const lines = await voiceSamples(14);
    assert.ok(lines.length >= 6, `enough to be worth showing: ${lines.length}`);
    assert.ok(lines.includes('خوبی؟ منم تازه بیدار شدم'), `a real line is in there: ${JSON.stringify(lines)}`);
    assert.ok(
      !lines.some((l) => /\d|[۰-۹]|@/.test(l)),
      `nothing that could point at anybody: ${JSON.stringify(lines)}`,
    );

    // and that is what the model is shown
    const botId = await createBot({ name: 'رویا', gender: 'female', age: 26 }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 28);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام رویا' })).body.matchId as string;
    const fake = fakeLlm('سلام');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      fake.restore();
    }
    const prompt = fake.seen[0]!.body.messages[0].content as string;
    assert.match(prompt, /پیام‌های واقعی/, 'the prompt says where these came from');
    assert.match(prompt, /تازه بیدار شدم/, 'and carries them');
  });

  test('a name prefix, quotes and a stage direction are stripped off the answer', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'آیدا', gender: 'female', age: 25, persona: 'آرام', style: TERSE }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 31);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام!' })).body.matchId as string;

    const fake = fakeLlm('آیدا: *لبخند می‌زند* «سلام! چه خبر؟»');
    try {
      await replyTurn(matchId, botId, him.me.id);
    } finally {
      fake.restore();
    }
    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, him.token);
    assert.equal(msgs.body.items[0].body, 'سلام چه خبر؟');
  });

  test('when the model fails, nothing is posted and the error is kept for the panel', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const { replyTurn } = await import('../../src/modules/ai/reply.js');
    const botId = await createBot({ name: 'مهتاب', gender: 'female', age: 27 }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 28);
    const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: botId, text: 'سلام مهتاب' })).body.matchId as string;

    const fake = fakeLlm(new Error('boom'));
    try {
      await assert.rejects(() => replyTurn(matchId, botId, him.me.id));
    } finally {
      fake.restore();
    }
    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, him.token);
    assert.equal(
      msgs.body.items.filter((m: { senderId: string; kind: string }) => m.senderId === botId && m.kind === 'text').length,
      0,
      'she said nothing (looking at his profile is not a message from her)',
    );
    const [stat] = await sql<{ last_error: string | null }[]>`SELECT last_error FROM ai_bots WHERE user_id = ${botId}`;
    assert.match(stat!.last_error ?? '', /500/, 'the panel can show why');
  });

  test('a man who is no longer new still meets them first, until he skips or writes', async () => {
    const adminId = await admin();
    const { createBot } = await import('../../src/modules/ai/service.js');
    const botId = await createBot({ name: 'رها', gender: 'female', age: 24 }, adminId);
    const him = await login();
    await onboard(him.token, 'male', 30);
    await sql`UPDATE users SET activated_at = now() - interval '30 days' WHERE id = ${him.me.id}`;
    await call('POST', '/v1/discover/reset', him.token, {});
    const deck = await call('GET', '/v1/discover?limit=30', him.token);
    const aiIds = new Set(
      (await sql<{ id: string }[]>`SELECT user_id AS id FROM ai_bots WHERE enabled`).map((r) => r.id),
    );
    const seen = (deck.body.items as { id: string }[]).map((c) => c.id);
    const firstReal = seen.findIndex((id) => !aiIds.has(id));
    const lead = firstReal === -1 ? seen : seen.slice(0, firstReal);
    assert.ok(lead.includes(botId), 'an old account still sees her before everyone else');
    assert.ok(lead.every((id) => aiIds.has(id)));

    const her = await login();
    await onboard(her.token, 'female', 26);
    const hers = await call('GET', '/v1/discover?limit=30', her.token);
    assert.equal(hers.body.items.some((c: { id: string }) => c.id === botId), false, 'women are not led by these profiles');

    await call('POST', '/v1/discover/skip', him.token, { targetId: botId });
    await call('POST', '/v1/discover/reset', him.token, {});
    const after = await call('GET', '/v1/discover?limit=30', him.token);
    assert.equal(after.body.items.some((c: { id: string }) => c.id === botId), false, 'a skip takes her out of his deck');
  });
});

describe('«تأیید حساب»', () => {
  /** The guard caches each account for a minute; these tests change rows underneath it. */
  const invalidate = async (id: string) => void (await redis.del(`ust:${id}`, `card:${id}`));

  /** Signs up without the helper's «and verify them» step. */
  async function raw(gender: 'male' | 'female') {
    const u = await login();
    assert.equal((await call('PATCH', '/v1/me', u.token, { gender, age: 28, name: 'تست' })).status, 200);
    await uploadPhoto(u.token);
    const me = (await call('POST', '/v1/me/complete', u.token, {})).body;
    return { ...u, me };
  }

  test('a man starts unverified and a woman does not', async () => {
    const him = await raw('male');
    assert.equal(him.me.verified, false, 'every man starts unverified');
    const her = await raw('female');
    assert.equal(her.me.verified, true, 'women are verified from the start');
    const [bot] = await sql<{ verified: boolean }[]>`SELECT verified FROM users WHERE is_ai LIMIT 1`;
    if (bot) assert.equal(bot.verified, true, 'and so are the profiles the app runs');
  });

  test('a broken Telegram session shuts the app until they verify again', async () => {
    const { auditDueSessions } = await import('../../src/modules/verification/sessionAudit.js');
    const him = await raw('male');
    // verified with Telegram, the way the phone login leaves an account
    await sql`
      UPDATE users
      SET verified = true, verified_at = now(), verified_via_phone = true, verified_phone = '+989120000000',
          telegram_mtproto_session = 'not-a-real-session', session_checked_at = null
      WHERE id = ${him.me.id}`;
    await invalidate(him.me.id);
    assert.equal((await call('GET', '/v1/discover?limit=5', him.token)).status, 200, 'verified: the app works');

    // the five-minute sweep tries the session; this one cannot even be parsed, so it is gone
    const run = await auditDueSessions({ staleMinutes: 1, limit: 5 });
    assert.ok(run.expired >= 1, `the broken session was noticed: ${JSON.stringify(run)}`);
    const [row] = await sql<{ verified: boolean; reverify: boolean; session: string | null; checked: Date | null }[]>`
      SELECT verified, reverify_required AS reverify, telegram_mtproto_session AS session, session_checked_at AS checked
      FROM users WHERE id = ${him.me.id}`;
    assert.deepEqual([row!.verified, row!.reverify, row!.session], [false, true, null], 'unverified, locked, and nothing kept');
    assert.ok(row!.checked, 'and the check is dated');

    // every ordinary endpoint is shut, with a code the app knows
    for (const [method, path] of [
      ['GET', '/v1/discover?limit=5'],
      ['GET', '/v1/conversations'],
      ['GET', '/v1/wall'],
      ['PATCH', '/v1/me'],
    ] as const) {
      const res = await call(method, path, him.token, method === 'PATCH' ? { bio: 'x' } : undefined);
      assert.equal(res.status, 403, `${method} ${path} is shut`);
      assert.equal(res.body.code, 'reverify_required', `${method} ${path} says why`);
    }

    // except the two things the wall itself needs
    const me = await call('GET', '/v1/me', him.token);
    assert.equal(me.status, 200, 'his own profile still answers');
    assert.equal(me.body.reverifyRequired, true, 'and says the app is shut');
    assert.equal((await call('GET', '/v1/verification/telegram', him.token)).status, 200, 'and the verification flow is open');

    // an admin verifying by hand is the end of it
    await sql`UPDATE users SET verified = true, reverify_required = false WHERE id = ${him.me.id}`;
    await invalidate(him.me.id);
    assert.equal((await call('GET', '/v1/discover?limit=5', him.token)).status, 200, 'and then the app opens again');
  });

  test('the bot explains the first time, warns the second, and the third is a block with one way back', async () => {
    const { auditDueSessions, takeLastChance } = await import('../../src/modules/verification/sessionAudit.js');
    const him = await raw('male');
    /** Verified with Telegram, with a session string that cannot survive a probe. */
    const verifyWithTelegram = async () => {
      await sql`
        UPDATE users
        SET verified = true, verified_at = now(), verified_via_phone = true, can_dm = true,
            telegram_mtproto_session = 'not-a-real-session', reverify_required = false, session_checked_at = null
        WHERE id = ${him.me.id}`;
      await invalidate(him.me.id);
    };
    const mine = () => botMessages.filter((m) => m.userId === him.me.id).map((m) => m.text);

    // first time: an explanation, and nothing worse
    botMessages.length = 0;
    await verifyWithTelegram();
    await auditDueSessions({ staleMinutes: 1, limit: 5 });
    assert.equal(mine().length, 1, 'the bot said something');
    assert.match(mine()[0]!, /باید دوباره تأیید شود/);
    assert.match(mine()[0]!, /اکانت‌های جعلی/, 'and says why verification exists');
    assert.doesNotMatch(mine()[0]!, /مسدود/, 'the first time is not a threat');

    // second time: the warning that says what happens next
    botMessages.length = 0;
    await verifyWithTelegram();
    await auditDueSessions({ staleMinutes: 1, limit: 5 });
    assert.equal(mine().length, 1);
    assert.match(mine()[0]!, /دومین بار/);
    assert.match(mine()[0]!, /مسدود می‌شود/, 'and warns about the next one');
    const [two] = await sql<{ breaks: number; status: string }[]>`
      SELECT session_breaks AS breaks, status FROM users WHERE id = ${him.me.id}`;
    assert.deepEqual([two!.breaks, two!.status], [2, 'active'], 'still an account, with two strikes');

    // third time: the promise is kept
    botMessages.length = 0;
    await verifyWithTelegram();
    await auditDueSessions({ staleMinutes: 1, limit: 5 });
    assert.equal(mine().length, 1);
    assert.match(mine()[0]!, /مسدود شد/, 'told, before being blocked');
    const [three] = await sql<{ breaks: number; status: string; reason: string | null }[]>`
      SELECT session_breaks AS breaks, status, ban_reason AS reason FROM users WHERE id = ${him.me.id}`;
    assert.equal(three!.breaks, 3);
    assert.equal(three!.status, 'banned');
    assert.match(three!.reason ?? '', /اکانت جعلی/, 'and the panel can see why');
    assert.equal((await call('GET', '/v1/me', him.token)).status, 403, 'his session is gone with the account');
    assert.match(mine()[0]!, /یک فرصت آخر/, 'but he is offered one way back');

    // «یک فرصت آخر»: the account comes back, straight behind verification
    botMessages.length = 0;
    assert.equal(await takeLastChance(him.tgId), 'given');
    const [back] = await sql<{ status: string; reverify: boolean; chance: Date | null; reason: string | null }[]>`
      SELECT status, reverify_required AS reverify, session_chance_used_at AS chance, ban_reason AS reason
      FROM users WHERE id = ${him.me.id}`;
    assert.equal(back!.status, 'active', 'not blocked any more');
    assert.equal(back!.reverify, true, 'but nothing opens until he verifies');
    assert.equal(back!.reason, null);
    assert.ok(back!.chance, 'and the chance is spent');
    assert.match(mine()[0] ?? '', /حسابت برگشت/, 'and he is told, with what to do next');

    // once, ever
    assert.equal(await takeLastChance(him.tgId), 'already_used', 'the button gives nothing a second time');

    // and the next break is the end of it
    botMessages.length = 0;
    await verifyWithTelegram();
    await auditDueSessions({ staleMinutes: 1, limit: 5 });
    const [done] = await sql<{ status: string; breaks: number }[]>`
      SELECT status, session_breaks AS breaks FROM users WHERE id = ${him.me.id}`;
    assert.deepEqual([done!.status, done!.breaks], ['banned', 4]);
    assert.match(mine()[0]!, /برای همیشه/, 'and the last message says so');
    assert.doesNotMatch(mine()[0]!, /فرصت آخر می‌خواهم/, 'with nothing left to press');
    assert.equal(await takeLastChance(him.tgId), 'already_used');
  });

  test('a man who never verified is not locked out — he just runs out of free messages', async () => {
    const { auditDueSessions } = await import('../../src/modules/verification/sessionAudit.js');
    const him = await raw('male');
    const before = await auditDueSessions({ staleMinutes: 1, limit: 20 });
    const [row] = await sql<{ reverify: boolean }[]>`SELECT reverify_required AS reverify FROM users WHERE id = ${him.me.id}`;
    assert.equal(row!.reverify, false, 'nothing to break, nothing to re-verify');
    assert.equal((await call('GET', '/v1/discover?limit=5', him.token)).status, 200, 'the app is open to him');
    assert.ok(before.checked >= 0);
  });

  test('he gets three messages per conversation, then the gate, and verifying lifts it', async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).verification;
    const matching = (await getSettings()).matching;
    await saveSettings(
      { verification: { enabled: true, freeMessages: 3, sessionCheckMinutes: 0, banAfterSessionBreaks: 3 }, matching: { ...matching, maxUnanswered: 0 } },
      null,
    );
    try {
      const him = await raw('male');
      const she = await login();
      const her = await onboard(she.token, 'female', 26);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: her.id, text: 'سلام' })).body.matchId as string;
      const say = (text: string) =>
        call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text, clientId: 'c' + Math.random().toString(36).slice(2, 12) });

      // the first message was the one that opened the conversation, so two more are left
      assert.equal((await say('خوبی؟')).status, 200);
      assert.equal((await say('کجایی؟')).status, 200);
      const blocked = await say('چرا جواب نمی‌دی');
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.code, 'verification_required');
      assert.match(blocked.body.message, /تأیید/);

      // a second conversation has its own allowance: the gate is per conversation
      const other = await login();
      const them = await onboard(other.token, 'female', 24);
      const second = (await call('POST', '/v1/discover/chat', him.token, { targetId: them.id, text: 'سلام' })).body.matchId as string;
      assert.equal(
        (await call('POST', `/v1/conversations/${second}/messages`, him.token, { text: 'خوبی', clientId: 'c-second-01' })).status,
        200,
      );

      // she is verified, so nothing stops her
      for (let i = 0; i < 6; i++) {
        const r = await call('POST', `/v1/conversations/${matchId}/messages`, she.token, { text: `جواب ${i}`, clientId: 'her-reply-' + i });
        assert.equal(r.status, 200, 'a verified account writes as much as it likes');
      }

      await verify(him.me.id);
      assert.equal((await say('حالا می‌تونم')).status, 200, 'once verified, the gate is gone');

      // she meets no gate at all: as many messages as she likes, unverified or not
      const woman = await raw('female');
      const peer = await onboard((await login()).token, 'male', 27);
      const hers = (await call('POST', '/v1/discover/chat', woman.token, { targetId: peer.id, text: 'سلام' })).body.matchId as string;
      const sheSays = (text: string) =>
        call('POST', `/v1/conversations/${hers}/messages`, woman.token, { text, clientId: 'w' + Math.random().toString(36).slice(2, 12) });
      for (const text of ['خوبی؟', 'کجایی؟', 'چرا جواب نمی‌دی', 'هوی']) {
        assert.equal((await sheSays(text)).status, 200, `a woman is never gated: «${text}»`);
      }
    } finally {
      await saveSettings({ verification: before, matching }, null);
    }
  });

  test('the gate can be switched off altogether', async () => {
    const { saveSettings, getSettings } = await import('../../src/modules/settings/settings.js');
    const before = (await getSettings()).verification;
    const matching = (await getSettings()).matching;
    await saveSettings(
      { verification: { enabled: false, freeMessages: 3, sessionCheckMinutes: 0, banAfterSessionBreaks: 3 }, matching: { ...matching, maxUnanswered: 0 } },
      null,
    );
    try {
      const him = await raw('male');
      const she = await login();
      const her = await onboard(she.token, 'female', 27);
      const matchId = (await call('POST', '/v1/discover/chat', him.token, { targetId: her.id, text: 'سلام' })).body.matchId as string;
      for (let i = 0; i < 5; i++) {
        const r = await call('POST', `/v1/conversations/${matchId}/messages`, him.token, { text: `پیام ${i}`, clientId: 'gate-off-' + i });
        assert.equal(r.status, 200);
      }
    } finally {
      await saveSettings({ verification: before, matching }, null);
    }
  });
});

describe('inviting contacts into a group', () => {
  /** An active order plus a queued run per account, as the panel's «در صف بگذار» leaves them. */
  async function order(opts: { auto?: boolean; accounts: string[] }) {
    const { uuidv7 } = await import('../../src/lib/ids.js');
    const id = uuidv7();
    await sql`
      INSERT INTO tg_group_orders (id, title, group_target, status, delay_ms, batch_size, auto_on_login, created_by)
      VALUES (${id}, ${'تست'}, ${'@group'}, 'active', 500, 5, ${opts.auto ?? false}, null)`;
    for (const userId of opts.accounts) {
      await sql`
        INSERT INTO tg_group_order_runs (id, order_id, user_id, status)
        VALUES (${uuidv7()}, ${id}, ${userId}, 'queued')`;
    }
    return id;
  }

  const statuses = async (orderId: string) =>
    (
      await sql<{ status: string }[]>`
        SELECT status FROM tg_group_order_runs WHERE order_id = ${orderId} ORDER BY created_at`
    ).map((r) => r.status);

  test('the driver takes every account in turn, and only one driver ever runs', async () => {
    const { driveGroupInvites } = await import('../../src/modules/verification/groupInvite.js');
    const accounts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const u = await login();
      await onboard(u.token, 'male', 30);
      accounts.push(u.me.id);
    }
    const orderId = await order({ accounts });
    assert.deepEqual(await statuses(orderId), ['queued', 'queued', 'queued']);

    // none of them has a Telegram session, so every turn ends immediately — what matters is that
    // one call works through all three rather than leaving two behind
    const turns = await driveGroupInvites();
    assert.equal(turns, 3, 'three turns, one after another');
    assert.deepEqual(await statuses(orderId), ['skipped', 'skipped', 'skipped']);
    const [run] = await sql<{ error: string | null }[]>`
      SELECT error FROM tg_group_order_runs WHERE order_id = ${orderId} LIMIT 1`;
    assert.match(run!.error ?? '', /نشست تلگرام ندارد/, 'and each says why its turn was short');

    // a second driver while one holds the floor does nothing at all
    const again = await order({ accounts });
    const [a, b] = await Promise.all([driveGroupInvites(), driveGroupInvites()]);
    assert.deepEqual([a + b, Math.min(a, b)], [3, 0], 'one of the two did all the work, the other none');
    assert.deepEqual(await statuses(again), ['skipped', 'skipped', 'skipped']);
  });

  test('the after-login invite goes before a manual order, and leaves the group when it is done', async () => {
    const { driveGroupInvites } = await import('../../src/modules/verification/groupInvite.js');
    const slow = await login();
    await onboard(slow.token, 'male', 29);
    const quick = await login();
    await onboard(quick.token, 'male', 31);

    const manual = await order({ accounts: [slow.me.id] });
    const auto = await order({ auto: true, accounts: [quick.me.id] });
    const [autoOrder] = await sql<{ leave: boolean }[]>`SELECT leave_after AS leave FROM tg_group_orders WHERE id = ${auto}`;
    assert.equal(autoOrder!.leave, true, 'the after-login invite joins, adds, and gets out again');

    const started: string[] = [];
    // the order the driver picks them up in is visible in started_at
    await driveGroupInvites();
    const rows = await sql<{ order_id: string; started: Date }[]>`
      SELECT order_id, started_at AS started FROM tg_group_order_runs
      WHERE order_id IN (${manual}, ${auto}) ORDER BY started_at`;
    started.push(...rows.map((r) => r.order_id));
    assert.deepEqual(started, [auto, manual], 'a fresh login does not wait behind a long manual order');
  });
});

describe('«محرم» and the tick', () => {
  test('a verified account carries a tick on its card; an unverified one does not', async () => {
    const her = await login();
    const she = await onboard(her.token, 'female', 26);
    const him = await login();
    assert.equal((await call('PATCH', '/v1/me', him.token, { gender: 'male', age: 30, name: 'ناشناس' })).status, 200);
    await uploadPhoto(him.token);
    await call('POST', '/v1/me/complete', him.token, {});

    const hers = (await call('GET', `/v1/users/${she.id}`, him.token)).body;
    assert.equal(hers.verified, true, 'she is verified, so her card says so');
    const his = (await call('GET', `/v1/users/${him.me.id}`, her.token)).body;
    assert.equal(his.verified, false, 'he is not');
  });

  test('only a «محرم» may filter the deck down to unverified accounts', async () => {
    const seeker = await login();
    const me = await onboard(seeker.token, 'male', 31);
    // one verified woman, one not
    const a = await login();
    const verifiedHer = await onboard(a.token, 'female', 27);
    const b = await login();
    assert.equal((await call('PATCH', '/v1/me', b.token, { gender: 'female', age: 28, name: 'نسیم' })).status, 200);
    await uploadPhoto(b.token);
    const unverifiedHer = (await call('POST', '/v1/me/complete', b.token, {})).body;
    await sql`UPDATE users SET verified = false, verified_at = NULL WHERE id = ${unverifiedHer.id}`;

    // not trusted: the filter is refused
    const refused = await call('PATCH', '/v1/me/preferences', seeker.token, { verified: 'unverified' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'not_mahram');
    assert.equal((await call('PATCH', '/v1/me/preferences', seeker.token, { verified: 'all' })).status, 200, '«all» needs no privilege');

    const deck = async (token: string) => {
      await call('POST', '/v1/discover/reset', token, {});
      return ((await call('GET', '/v1/discover?limit=30', token)).body.items as { id: string }[]).map((c) => c.id);
    };
    /** How many of these cards are verified, and how many are not. */
    const kinds = async (ids: string[]) => {
      if (!ids.length) return { verified: 0, unverified: 0 };
      const rows = await sql<{ verified: boolean }[]>`SELECT verified FROM users WHERE id = ANY(${ids}::uuid[])`;
      return { verified: rows.filter((r) => r.verified).length, unverified: rows.filter((r) => !r.verified).length };
    };

    // an admin makes him «محرم»
    await sql`UPDATE users SET mahram = true WHERE id = ${me.id}`;
    await redis.del(`ust:${me.id}`);
    assert.equal((await call('GET', '/v1/me', seeker.token)).body.mahram, true, 'the app is told, so it can show the control');

    assert.equal((await call('PATCH', '/v1/me/preferences', seeker.token, { verified: 'unverified' })).status, 200);
    const onlyUnverified = await deck(seeker.token);
    assert.ok(onlyUnverified.includes(unverifiedHer.id), 'she is the one unverified woman, so she is there');
    assert.equal((await kinds(onlyUnverified)).verified, 0, 'and not one verified card came with her');

    assert.equal((await call('PATCH', '/v1/me/preferences', seeker.token, { verified: 'verified' })).status, 200);
    const onlyVerified = await deck(seeker.token);
    assert.ok(onlyVerified.length > 0);
    assert.equal((await kinds(onlyVerified)).unverified, 0, 'the other way round, the same way');
    assert.equal(onlyVerified.includes(unverifiedHer.id), false);

    // back to «all»: both kinds may turn up again
    assert.equal((await call('PATCH', '/v1/me/preferences', seeker.token, { verified: 'all' })).status, 200);
    const [pref] = await sql<{ pref_verified: string }[]>`SELECT pref_verified FROM users WHERE id = ${me.id}`;
    assert.equal(pref!.pref_verified, 'all');
    const back = await deck(seeker.token);
    assert.ok(back.length > 0, 'and the deck is not empty');
  });
});

describe('profile photos', () => {
  /** Sends one image to `url` as multipart, the way the app does. */
  async function sendPhoto(method: 'POST' | 'PUT', url: string, token: string, color: string) {
    const body = await sharp({ create: { width: 600, height: 800, channels: 3, background: color } }).jpeg().toBuffer();
    const boundary = '----vibe' + Math.random().toString(16).slice(2);
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      body,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  }

  test('the only photo can be replaced in place, keeping its id and its place', async () => {
    const u = await login();
    const me = await onboard(u.token, 'female', 27);
    const [only] = me.photos;
    assert.equal(me.photos.length, 1);

    // deleting it is refused — which is exactly why replacing must work
    const gone = await call('DELETE', `/v1/me/photos/${only.id}`, u.token);
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, 'last_photo');

    const replaced = await sendPhoto('PUT', `/v1/me/photos/${only.id}`, u.token, '#38bdf8');
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.photos.length, 1, 'still one photo, not two');
    assert.equal(replaced.body.photos[0].id, only.id, 'the same photo, a new picture');
    assert.notEqual(replaced.body.photos[0].url, only.url, 'the picture really changed');
    assert.equal(replaced.body.photos[0].visible, true);
    const [row] = await sql<{ photo_count: number }[]>`SELECT photo_count FROM users WHERE id = ${u.me.id}`;
    assert.equal(row!.photo_count, 1);
  });

  test('replacing a photo that reports had hidden puts it back on show', async () => {
    const u = await login();
    const me = await onboard(u.token, 'male', 29);
    const [only] = me.photos;
    // what several «bad photo» reports do
    await sql`UPDATE photos SET status = 'pending', flagged = true WHERE id = ${only.id}`;
    const { refreshPhotoCount } = await import('../../src/modules/profile/service.js');
    await refreshPhotoCount(u.me.id);
    await redis.del(`ust:${u.me.id}`, `card:${u.me.id}`);
    const hidden = await call('GET', '/v1/me', u.token);
    assert.equal(hidden.body.photos[0].visible, false);

    const replaced = await sendPhoto('PUT', `/v1/me/photos/${only.id}`, u.token, '#2ee59d');
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.photos[0].visible, true, 'a new picture starts over');
    const [row] = await sql<{ status: string; flagged: boolean; photo_count: number }[]>`
      SELECT p.status, p.flagged, u.photo_count FROM photos p JOIN users u ON u.id = p.user_id WHERE p.id = ${only.id}`;
    assert.equal(row!.status, 'approved');
    assert.equal(row!.flagged, false);
    assert.equal(row!.photo_count, 1);
  });

  test('photos keep the order they are given, and a replace does not disturb it', async () => {
    const u = await login();
    await onboard(u.token, 'female', 24);
    await sendPhoto('POST', '/v1/me/photos', u.token, '#8b5cf6');
    const three = await sendPhoto('POST', '/v1/me/photos', u.token, '#ffc542');
    assert.equal(three.body.photos.length, 3);
    const [a, b, c] = three.body.photos as { id: string }[];

    // the middle one becomes the main photo
    const ordered = await call('PUT', '/v1/me/photos/order', u.token, { ids: [b!.id, a!.id, c!.id] });
    assert.deepEqual(ordered.body.photos.map((p: { id: string }) => p.id), [b!.id, a!.id, c!.id]);

    const replaced = await sendPhoto('PUT', `/v1/me/photos/${a!.id}`, u.token, '#f43f5e');
    assert.deepEqual(replaced.body.photos.map((p: { id: string }) => p.id), [b!.id, a!.id, c!.id], 'order survives a replace');

    assert.equal((await call('DELETE', `/v1/me/photos/${c!.id}`, u.token)).status, 200, 'with others left, deleting is fine');
    assert.equal((await call('GET', '/v1/me', u.token)).body.photos.length, 2);
  });

  test('someone else cannot replace my photo', async () => {
    const mine = await login();
    const me = await onboard(mine.token, 'female', 26);
    const other = await login();
    await onboard(other.token, 'male', 28);
    const r = await sendPhoto('PUT', `/v1/me/photos/${me.photos[0].id}`, other.token, '#000000');
    assert.equal(r.status, 404);
  });
});

describe('where a chat started, and who looked', () => {
  async function two() {
    const he = await login({ name: 'Kian' });
    const she = await login({ name: 'Sahar' });
    await onboard(he.token, 'male', 29, 'کیان');
    await onboard(she.token, 'female', 27, 'سحر');
    return { he, she };
  }
  const write = (token: string, targetId: string, text = 'سلام! 👋') => call('POST', '/v1/discover/chat', token, { targetId, text });

  test('a conversation says who wrote first', async () => {
    const { he, she } = await two();
    const r = await write(he.token, she.me.id);
    assert.equal(r.status, 200);
    for (const token of [he.token, she.token]) {
      const c = (await call('GET', `/v1/conversations/${r.body.matchId}`, token)).body;
      assert.deepEqual(c.origin, { kind: 'message', by: he.me.id });
    }
  });

  test('the first look at a profile is told once, in the chat, to the one looked at', async () => {
    const { he, she } = await two();
    const matchId = (await write(he.token, she.me.id)).body.matchId as string;

    assert.equal((await call('POST', `/v1/users/${he.me.id}/viewed`, she.token, {})).status, 200);
    assert.equal((await call('POST', `/v1/users/${he.me.id}/viewed`, she.token, {})).status, 200, 'telling twice is harmless');
    const msgs = await call('GET', `/v1/conversations/${matchId}/messages`, he.token);
    const looks = msgs.body.items.filter((m: { kind: string }) => m.kind === 'system');
    assert.equal(looks.length, 1, 'he is told once that she looked');
    const hers = await call('GET', `/v1/conversations/${matchId}/messages`, she.token);
    assert.equal(hers.body.items.filter((m: { kind: string }) => m.kind === 'system').length, 0, 'she is not told that she looked');
  });

  test('looking at someone you are not talking to tells nobody', async () => {
    const { he, she } = await two();
    assert.equal((await call('POST', `/v1/users/${he.me.id}/viewed`, she.token, {})).status, 200);
    const convs = await call('GET', '/v1/conversations', he.token);
    assert.equal(convs.body.items.length, 0, 'no conversation, so nothing to tell him in');
  });
});
