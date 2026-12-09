/** The panel's side of the AI profiles: make them, dress them, switch them off, delete them. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MARITAL_IDS } from '../../data/catalog.js';
import { badRequest } from '../../lib/errors.js';
import { hasLlmKey, listModels, llmBase, LlmError, llmProvider } from '../../lib/llm.js';
import { parse, zUuid } from '../../lib/validate.js';
import { allow, audit, requireAdmin } from './../admin/guard.js';
import { savePhotoFor } from '../profile/routes.js';
import { getSettings } from '../settings/settings.js';
import { inventCharacter } from './character.js';
import { normalizeSchedule } from './schedule.js';
import { usage } from './budget.js';
import { setState, threadsOf, turnsOf } from './memory.js';
import { dryRun, styleOf } from './reply.js';
import { forgetVoiceSamples, voiceSamples } from './voice.js';
import { createBot, deleteBot, getBot, listBots, testModel, updateBot } from './service.js';

/**
 * What the panel sees. `style` and `schedule` are the values actually in use — her own where she has
 * them, derived from her seed and the settings where she has not — so the panel never shows an empty
 * box for hours she is in fact keeping. Saving them back pins them.
 */
const dto = (b: Awaited<ReturnType<typeof getBot>>, ai: { wakeAt: number; sleepAt: number }) => ({
  id: b.user_id,
  name: b.name,
  gender: b.gender,
  birthdate: b.birthdate,
  interestedIn: b.interested_in,
  bio: b.bio,
  maritalStatus: b.marital_status,
  persona: b.persona,
  traits: b.traits ?? {},
  style: styleOf(b),
  schedule: normalizeSchedule(b.user_id, b.schedule, { wake: ai.wakeAt, sleep: ai.sleepAt }),
  model: b.model,
  enabled: b.enabled,
  discoverable: b.discoverable,
  photoCount: b.photo_count,
  replies: b.replies,
  lastReplyAt: b.last_reply_at,
  lastError: b.last_error,
  status: b.status,
  createdAt: b.created_at,
});

const Traits = z.object({
  city: z.string().max(120).optional(),
  work: z.string().max(120).optional(),
  lives: z.string().max(120).optional(),
  likes: z.array(z.string().max(60)).max(4).optional(),
  dislikes: z.array(z.string().max(60)).max(3).optional(),
  avoid: z.array(z.string().max(60)).max(4).optional(),
  phone: z.string().max(120).optional(),
});

/** 0 none, 1 a little, 2 freely. */
const level = z.union([z.literal(0), z.literal(1), z.literal(2)]);

const Style = z.object({
  emoji: level.optional(),
  punctuation: level.optional(),
  words: z.tuple([z.number().int().min(1).max(40), z.number().int().min(2).max(60)]).optional(),
  twoParts: z.number().min(0).max(1).optional(),
  laugh: z.string().max(12).optional(),
});

/** Minutes past Tehran midnight; a bedtime over 1440 is after midnight. */
const Hours = z.object({
  wake: z.number().int().min(0).max(1439).optional(),
  sleep: z.number().int().min(0).max(2879).optional(),
  busy: z.array(z.tuple([z.number().int().min(0).max(1440), z.number().int().min(0).max(2880)])).max(3).optional(),
  off: z.array(z.number().int().min(0).max(6)).max(4).optional(),
});

const Profile = {
  name: z.string().min(2).max(30),
  gender: z.enum(['male', 'female']),
  age: z.number().int().min(18).max(80),
  interestedIn: z.enum(['male', 'female', 'everyone']).optional(),
  bio: z.string().max(500).nullable().optional(),
  maritalStatus: z.enum(MARITAL_IDS).nullable().optional(),
  persona: z.string().max(4000).optional(),
  traits: Traits.optional(),
  style: Style.optional(),
  schedule: Hours.optional(),
  model: z.string().max(120).optional(),
  enabled: z.boolean().optional(),
};

/** data:image/png|jpeg|webp;base64,… — the same shape the announcement picture uses. */
const IMAGE = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/;

function decodeImage(value: string): Buffer {
  const m = IMAGE.exec(value);
  if (!m) throw badRequest('فرمت عکس پشتیبانی نمی‌شود (png، jpg یا webp)');
  const bytes = Buffer.from(m[2]!, 'base64');
  if (!bytes.length) throw badRequest('عکس خالی است');
  return bytes;
}

export async function aiRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  /** Everything the panel's page needs in one call: the profiles, and whether replying can work. */
  app.get('/admin/v1/ai', { preHandler: allow() }, async () => {
    const settings = await getSettings();
    const bots = await listBots();
    return {
      items: bots.map((b) => dto(b, settings.ai)),
      config: {
        enabled: settings.ai.enabled,
        model: settings.ai.model,
        keySet: hasLlmKey(),
        base: llmBase(),
        provider: llmProvider(),
        usage: await usage(),
      },
    };
  });

  /** The model ids this account may use. Empty list (with a reason) when the key is missing. */
  app.get('/admin/v1/ai/models', { preHandler: allow() }, async () => {
    if (!hasLlmKey() && !/localhost|127\.0\.0\.1/.test(llmBase())) {
      return { items: [], error: 'کلید هوش مصنوعی روی سرور تنظیم نشده (LLM_API_KEY)' };
    }
    try {
      return { items: await listModels(), error: null };
    } catch (e) {
      return { items: [], error: e instanceof LlmError ? e.message : 'فهرست مدل‌ها دریافت نشد' };
    }
  });

  app.post('/admin/v1/ai', { preHandler: allow(), bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const body = parse(
      z.object({
        ...Profile,
        /** How many profiles to make from this one description (names get a number appended). */
        count: z.number().int().min(1).max(50).default(1),
        photo: z.string().max(12 * 1024 * 1024).nullable().optional(),
      }),
      req.body,
    );
    const image = body.photo ? decodeImage(body.photo) : null;
    const ids: string[] = [];
    for (let i = 0; i < body.count; i++) {
      const name = body.count > 1 ? `${body.name} ${i + 1}` : body.name;
      const id = await createBot({ ...body, name }, req.admin.id);
      // a little spread in age, so a batch doesn't look like one person copied
      if (image) await savePhotoFor(id, image);
      ids.push(id);
    }
    await audit(req.admin.id, 'ai.create', 'ai', ids[0]!, { count: body.count, name: body.name, model: body.model });
    const { ai } = await getSettings();
    return { ids, items: await Promise.all(ids.map(async (id) => dto(await getBot(id), ai))) };
  });

  app.get('/admin/v1/ai/:id', { preHandler: allow() }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const { ai } = await getSettings();
    return dto(await getBot(id), ai);
  });

  app.patch('/admin/v1/ai/:id', { preHandler: allow() }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const body = parse(
      z.object({
        name: Profile.name.optional(),
        gender: Profile.gender.optional(),
        age: Profile.age.optional(),
        interestedIn: Profile.interestedIn,
        bio: Profile.bio,
        maritalStatus: Profile.maritalStatus,
        persona: Profile.persona,
        traits: Profile.traits,
        style: Profile.style,
        schedule: Profile.schedule,
        model: Profile.model,
        enabled: Profile.enabled,
        discoverable: z.boolean().optional(),
      }),
      req.body,
    );
    const updated = await updateBot(id, body);
    await audit(req.admin.id, 'ai.update', 'ai', id, { ...body, traits: undefined });
    const { ai } = await getSettings();
    return dto(updated, ai);
  });

  /** Adds one more picture to an AI profile (the first one is its main photo). */
  app.put('/admin/v1/ai/:id/photo', { preHandler: allow(), bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const { photo } = parse(z.object({ photo: z.string().max(12 * 1024 * 1024) }), req.body);
    await getBot(id);
    await savePhotoFor(id, decodeImage(photo));
    await audit(req.admin.id, 'ai.photo', 'ai', id);
    const { ai } = await getSettings();
    return dto(await getBot(id), ai);
  });

  app.delete('/admin/v1/ai/:id', { preHandler: allow() }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    await deleteBot(id);
    await audit(req.admin.id, 'ai.delete', 'ai', id);
    return { ok: true };
  });

  /** «نوشتن خودکار»: the model invents the whole person from a name and an age. */
  app.post('/admin/v1/ai/invent', { preHandler: allow(), config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req) => {
    const b = parse(
      z.object({
        name: z.string().min(2).max(30),
        age: z.number().int().min(18).max(80),
        gender: z.enum(['male', 'female']).default('female'),
        model: z.string().max(120).optional(),
      }),
      req.body,
    );
    return inventCharacter(b);
  });

  /**
   * The real lines these profiles learn their register from, and a way to take a fresh sample.
   * Worth showing: if they start sounding odd, this is usually where to look first.
   */
  app.get('/admin/v1/ai/voice', { preHandler: allow() }, async () => ({ items: await voiceSamples(20) }));

  app.post('/admin/v1/ai/voice/refresh', { preHandler: allow() }, async () => {
    await forgetVoiceSamples();
    return { items: await voiceSamples(20) };
  });

  /** Her conversations: how each is going, and what she owes it. */
  app.get('/admin/v1/ai/:id/threads', { preHandler: allow() }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    await getBot(id);
    return { items: await threadsOf(id, 60) };
  });

  /**
   * The off switch for one conversation: she stops answering it, whatever her interest says. Putting
   * it back to active books nothing — she answers again when he next writes.
   */
  app.post('/admin/v1/ai/:id/threads/:matchId', { preHandler: allow() }, async (req) => {
    const { id, matchId } = parse(z.object({ id: zUuid, matchId: zUuid }), req.params);
    const { state } = parse(z.object({ state: z.enum(['active', 'done']) }), req.body);
    await getBot(id);
    await setState(matchId, id, state);
    await audit(req.admin.id, 'ai.thread', 'ai', id, { matchId, state });
    return { ok: true };
  });

  /** The last requests this profile made: the prompt, the answer, how long it took, what failed. */
  app.get('/admin/v1/ai/:id/turns', { preHandler: allow() }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(40) }), req.query);
    await getBot(id);
    return { items: await turnsOf(id, limit) };
  });

  /** «گفتگوی آزمایشی»: what she would answer, with nobody on the other side and nothing posted. */
  app.post('/admin/v1/ai/:id/dry-run', { preHandler: allow(), config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const { text } = parse(z.object({ text: z.string().min(1).max(500) }), req.body);
    try {
      return { ok: true, ...(await dryRun(id, text)), error: null };
    } catch (e) {
      return { ok: false, prompt: '', parts: [], error: e instanceof Error ? e.message : 'آزمایش ناموفق بود' };
    }
  });

  /** «Does it answer?» — one real call to the model, shown back in the panel. */
  app.post('/admin/v1/ai/test', { preHandler: allow(), config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => {
    const { model } = parse(z.object({ model: z.string().max(120).optional() }), req.body ?? {});
    const settings = await getSettings();
    try {
      return { ok: true, reply: await testModel(model || settings.ai.model), error: null };
    } catch (e) {
      return { ok: false, reply: null, error: e instanceof Error ? e.message : 'تست ناموفق بود' };
    }
  });
}
