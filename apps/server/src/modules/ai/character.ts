/**
 * Who a profile is, and how she writes.
 *
 * Every profile used to share one prompt, so every profile was the same person with a different
 * photograph: the same length of sentence, the same ban on emoji, the same opinions. What makes a
 * chat read as human is not politeness, it is being *particular* — this one lives in Karaj and
 * answers in four words, that one writes a paragraph and three 😂 in a row.
 *
 * So each profile gets a character sheet (`ai_bots.traits`) and a way of writing (`ai_bots.style`).
 * Her way of writing comes out of her own seed rather than the model, because it has to be the same
 * tomorrow as it was today; her facts come from the model, which is good at inventing a plausible
 * person and bad at remembering one.
 */
import { chat, hasLlmKey } from '../../lib/llm.js';
import { normalizeText } from '../../lib/text.js';
import { getSettings } from '../settings/settings.js';

export interface Traits {
  /** The city she lives in. */
  city?: string;
  /** Her job or what she studies. */
  work?: string;
  /** Who she lives with. */
  lives?: string;
  /** Two to four things she likes. */
  likes?: string[];
  /** What bores or annoys her — the other half of a personality, and usually the missing half. */
  dislikes?: string[];
  /** Subjects she will not be drawn on. */
  avoid?: string[];
  /** When she is usually on her phone, in her own words. */
  phone?: string;
}

export interface Style {
  /** 0 never, 1 now and then, 2 freely. */
  emoji: 0 | 1 | 2;
  /** 0 almost none, 1 some, 2 writes properly. */
  punctuation: 0 | 1 | 2;
  /** How long her messages run, in words. */
  words: [number, number];
  /** How often an answer comes as two messages instead of one (0–1). */
  twoParts: number;
  /** How she laughs, if she does. */
  laugh: string;
}

// ---- her way of writing: hers, and the same every day -----------------------------------------

/** mulberry32 again (schedule.ts has the twin): one seed, one sequence, forever. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

/** Weighted choice over 0, 1, 2 — most profiles are sparse, a few are not. */
function weighted(r: () => number, w: readonly [number, number, number]): 0 | 1 | 2 {
  const x = r() * (w[0] + w[1] + w[2]);
  return (x < w[0] ? 0 : x < w[0] + w[1] ? 1 : 2) as 0 | 1 | 2;
}

export function styleFor(seed: number): Style {
  const r = prng(seed || 1);
  // Most people on this app write a few words with the odd emoji and some punctuation. The old
  // weights made «no emoji at all, almost no punctuation» the common case, and that reads clipped —
  // and had the model rewritten on nearly every turn for breaking a rule nobody really follows.
  const emoji = weighted(r, [28, 47, 25]);
  const lengths: [number, number][] = [
    [3, 8],
    [4, 11],
    [5, 16],
    [7, 22],
  ];
  return {
    emoji,
    punctuation: weighted(r, [22, 52, 26]),
    words: pick(r, lengths),
    twoParts: 0.06 + r() * 0.24,
    // whoever never writes an emoji does not laugh in emoji either
    laugh: pick(r, emoji === 0 ? ['خخخ', 'هاها', 'هه', ''] : ['خخخ', 'هاها', '😂', '😅', '']),
  };
}

const int = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && v >= min && v <= max ? Math.round(v) : fallback;

const words = (v: unknown, max: number): string[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => normalizeText(x).slice(0, 60))
        .slice(0, max)
    : [];

/** Whatever is in the column, made safe to use — an empty object means «derive it». */
export function normalizeStyle(seed: number, stored: unknown): Style {
  const base = styleFor(seed);
  if (!stored || typeof stored !== 'object') return base;
  const s = stored as Partial<Style>;
  const span = Array.isArray(s.words) && s.words.length === 2 ? s.words : null;
  return {
    emoji: int(s.emoji, 0, 2, base.emoji) as 0 | 1 | 2,
    punctuation: int(s.punctuation, 0, 2, base.punctuation) as 0 | 1 | 2,
    words: span ? [int(span[0], 1, 40, base.words[0]), int(span[1], 2, 60, base.words[1])] : base.words,
    twoParts: typeof s.twoParts === 'number' && s.twoParts >= 0 && s.twoParts <= 1 ? s.twoParts : base.twoParts,
    laugh: typeof s.laugh === 'string' ? s.laugh.slice(0, 12) : base.laugh,
  };
}

export function normalizeTraits(stored: unknown): Traits {
  if (!stored || typeof stored !== 'object') return {};
  const t = stored as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? normalizeText(v).slice(0, 120) : undefined);
  const out: Traits = {
    city: text(t.city),
    work: text(t.work),
    lives: text(t.lives),
    phone: text(t.phone),
  };
  const likes = words(t.likes, 4);
  const dislikes = words(t.dislikes, 3);
  const avoid = words(t.avoid, 4);
  if (likes.length) out.likes = likes;
  if (dislikes.length) out.dislikes = dislikes;
  if (avoid.length) out.avoid = avoid;
  return out;
}

// ---- the prompt's view of her ----------------------------------------------------------------

/** Her facts, as the lines that go into the system prompt. Empty when the sheet is empty. */
export function describeTraits(t: Traits): string {
  const lines = [
    t.city ? `ساکن ${t.city}` : '',
    t.work ? `کار یا تحصیلش: ${t.work}` : '',
    t.lives ? `زندگی: ${t.lives}` : '',
    t.likes?.length ? `چیزهایی که دوست داره: ${t.likes.join('، ')}` : '',
    t.dislikes?.length ? `چیزهایی که حالش رو می‌گیره: ${t.dislikes.join('، ')}` : '',
    t.phone ? `بیشتر این موقع‌ها پای گوشیه: ${t.phone}` : '',
    t.avoid?.length ? `درباره‌ی این‌ها حرف نمی‌زنه: ${t.avoid.join('، ')}` : '',
  ].filter(Boolean);
  return lines.length ? `چند چیز درباره‌ی خودت:\n- ${lines.join('\n- ')}` : '';
}

/** How she writes, as rules — these replace the blanket ban every profile used to carry. */
export function describeStyle(s: Style): string {
  const emoji = [
    'ایموجی و شکلک هیچ‌وقت ننویس. حتی یکی.',
    'ایموجی خیلی کم: هر چند پیام یک‌بار، و فقط یکی.',
    'ایموجی راحت بنویس، ولی حداکثر دو تا در یک پیام.',
  ][s.emoji];
  const punctuation = [
    'علامت نگارشی تقریباً نگذار: نه نقطه، نه ویرگول، نه سه‌نقطه. علامت سؤال فقط وقتی واقعاً سؤال می‌پرسی.',
    'علامت نگارشی کم بگذار؛ آخر پیام نقطه نگذار.',
    'نقطه و ویرگول را مثل کسی که درست تایپ می‌کند بگذار، ولی آخر پیام کوتاه نقطه لازم نیست.',
  ][s.punctuation];
  const laugh = s.laugh ? `اگر چیزی خنده‌دار بود «${s.laugh}» می‌نویسی، نه چیز دیگری.` : 'به حرف کسی نمی‌خندی و «هاها» و «خخخ» نمی‌نویسی.';
  return [
    `طول پیام‌هایت معمولاً ${s.words[0]} تا ${s.words[1]} کلمه است. بلندتر از این تقریباً هیچ‌وقت.`,
    emoji,
    punctuation,
    laugh,
    'حرف‌ها را کشیده ننویس («سلااام») و فینگلیش و حرف لاتین تایپ نکن.',
  ].join('\n- ');
}

// ---- inventing one ---------------------------------------------------------------------------

/**
 * The tags the model is asked to fill in. Line-tagged text, not JSON: the hosted API cannot
 * constrain output to a schema, and a small model that is asked for JSON returns a broken brace far
 * more often than it misspells a Persian word at the start of a line.
 */
const TAGS: Record<string, keyof Traits | 'bio' | 'persona'> = {
  شهر: 'city',
  کار: 'work',
  زندگی: 'lives',
  علاقه: 'likes',
  بیزار: 'dislikes',
  نگو: 'avoid',
  گوشی: 'phone',
  بیو: 'bio',
  شخصیت: 'persona',
};

export interface InventedProfile {
  bio: string;
  persona: string;
  traits: Traits;
}

/** Splits «تگ: متن» lines into the fields, ignoring anything the model said around them. */
export function parseCharacter(raw: string): InventedProfile {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const at = line.indexOf(':');
    const alt = line.indexOf('：');
    const cut = at === -1 || (alt !== -1 && alt < at) ? alt : at;
    if (cut <= 0) continue;
    const tag = normalizeText(line.slice(0, cut))
      .replace(/^[-*•\d.\s]+/, '')
      .replace(/[‌\s]*(ها|هایت|ات|ت)$/, '') // «علاقه‌ها» and «علاقه» are the same tag
      .trim();
    const field = TAGS[tag];
    if (!field) continue;
    const value = normalizeText(line.slice(cut + 1));
    if (value) out[field] = value;
  }
  const list = (v: string | undefined, max: number) =>
    (v ?? '')
      .split(/[،,؛;/]| و /)
      .map((x) => normalizeText(x))
      .filter(Boolean)
      .slice(0, max);
  return {
    bio: (out.bio ?? '').slice(0, 400),
    persona: (out.persona ?? '').slice(0, 2000),
    traits: normalizeTraits({
      city: out.city,
      work: out.work,
      lives: out.lives,
      phone: out.phone,
      likes: list(out.likes, 4),
      dislikes: list(out.dislikes, 3),
      avoid: list(out.avoid, 4),
    }),
  };
}

/**
 * Invents a person: the bio users read, the free description an admin can edit, and the character
 * sheet the prompt is built from. Making a profile is then a name and a photograph.
 *
 * Never throws — an empty result means «write it in the panel», which is where it can be changed
 * anyway. Uses the profile's own model when it has one, because that is the model that will have to
 * play her.
 */
export async function inventCharacter(input: {
  name: string;
  age: number;
  gender?: 'male' | 'female';
  model?: string;
}): Promise<InventedProfile & { error: string | null }> {
  const settings = await getSettings();
  const model = input.model || settings.ai.model;
  const empty = { bio: '', persona: '', traits: {} as Traits };
  if (!settings.ai.enabled || !hasLlmKey() || !model) return { ...empty, error: 'هوش مصنوعی خاموش است یا مدلی انتخاب نشده' };
  const woman = (input.gender ?? 'female') === 'female';
  const ask = `یک آدم ایرانی باورپذیر بساز که کاربر یک اپ آشنایی است. اسمش «${input.name}»، ${woman ? 'خانم' : 'آقا'}، ${input.age} ساله.

دقیقاً همین خط‌ها را پر کن، هر کدام در یک خط، با همین برچسب‌های فارسی. هیچ توضیح دیگری ننویس:
شهر: (یک شهر ایران)
کار: (شغل یا رشته‌ی تحصیلی، کوتاه)
زندگی: (با خانواده / تنها / با هم‌خانه)
علاقه: (سه چیز، با ویرگول)
بیزار: (دو چیزی که حالش را می‌گیرد، با ویرگول)
نگو: (دو موضوعی که دربارهٔ آن‌ها حرف نمی‌زند)
گوشی: (معمولاً چه ساعت‌هایی پای گوشی است)
بیو: (یک یا دو جملهٔ کوتاه محاوره‌ای که خودش روی پروفایلش نوشته، حداکثر ۱۲۰ حرف، بدون ایموجی و بدون شماره و لینک)
شخصیت: (سه تا پنج جملهٔ ساده دربارهٔ خلق‌و‌خو و طرز حرف زدنش، برای استفاده‌ی داخلی)

فارسی محاوره‌ای بنویس. آدم معمولی باشد، نه شخصیت رمان و نه بی‌نقص.`;
  try {
    const raw = await chat([{ role: 'user', content: ask }], { model, temperature: 1, maxTokens: 600, timeoutMs: 60_000 });
    const parsed = parseCharacter(raw);
    if (!parsed.bio && !parsed.persona && !Object.keys(parsed.traits).length) {
      return { ...empty, error: 'مدل جوابی نداد که قابل خواندن باشد' };
    }
    return { ...parsed, error: null };
  } catch (e) {
    return { ...empty, error: e instanceof Error ? e.message.slice(0, 200) : 'نوشتن خودکار ناموفق بود' };
  }
}
