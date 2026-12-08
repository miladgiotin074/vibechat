/**
 * Checking an answer instead of carving it up.
 *
 * The old code ran every reply through four regexes: emoji out, full stops out, commas out, name
 * prefix out. It made the text look like chat and read like a telegram — words with their joints
 * removed. What a person actually does, when what they typed is wrong, is type it again.
 *
 * So: the answer is checked, and if something is wrong the model is asked once more with a short
 * note about what. Only if the second try is wrong too is the text touched, and then as little as
 * possible. Two kinds of problem are never posted whatever happens — a phone number or a Telegram
 * id, and admitting to being a machine.
 */
import { normalizeText } from '../../lib/text.js';
import type { Style } from './character.js';

/** Pictographs, and the modifiers that dress one up. U+200C — the half-space — is not in here. */
const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}️⃣]/gu;

const CONTACT: [RegExp, string][] = [
  [/\b(?:0|\+?98)9\d{9}\b/g, 'شماره موبایل'],
  [/\b\d{7,}\b/g, 'یک عدد طولانی که شبیه شماره است'],
  [/@[A-Za-z0-9_]{4,}/g, 'آیدی تلگرام'],
  [/(?:https?:\/\/|www\.)\S+/gi, 'لینک'],
  [/\b(?:t|telegram)\.me\/\S*/gi, 'لینک تلگرام'],
  [/[A-Za-z0-9._%-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'ایمیل'],
];

const REVEALS = /هوش مصنوعی|مدل زبانی|زبانی بزرگ|دستیار هوشمند|من (?:یک )?ربات|ربات هستم|chat\s?gpt|openai|ollama|llm/i;

const BOOKISH = /می‌?باشد|بنده|لذا|جهت |نمایید|بدین‌?وسیله|فرمودید|خواهشمند|عرض کنم/;

/**
 * Punctuation she would not type. A question mark always stays — it carries meaning — but a profile
 * who writes the way people write on a phone does not end messages with a full stop, and nobody at
 * all writes a semicolon in a chat.
 */
const PUNCT = [/[.،,؛…!]/, /[؛…]|!{2,}/, /$^/];

/** Persian and Arabic digits, so a phone number written in Persian numerals is still a phone number. */
function asciiDigits(text: string): string {
  return text.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

export interface Verdict {
  /** Never post this, not even repaired, unless the offending part can be cut out. */
  hard: string[];
  /** Worth one more attempt; repaired if the second attempt is no better. */
  soft: string[];
}

export const ok = (v: Verdict) => v.hard.length === 0 && v.soft.length === 0;

/** How many emoji this profile is allowed in one message. */
const emojiBudget = (style: Style) => [0, 1, 2][style.emoji]!;

/** How long one of her messages may run, in characters. */
export const maxChars = (style: Style) => Math.min(700, 30 + style.words[1] * 16);

export function verify(text: string, opts: { style: Style; name?: string | null; lastOwn?: string | null }): Verdict {
  const hard: string[] = [];
  const soft: string[] = [];
  const body = text.trim();
  if (!body) return { hard: [], soft: ['خالی بود'] };

  const digits = asciiDigits(body);
  // match(), not test(): these patterns are global, and a global regex's test() carries lastIndex
  // over from the previous call — which quietly let the second look at the same text come back clean
  for (const [re, what] of CONTACT) if (digits.match(re)) hard.push(`${what} در متن بود`);
  if (REVEALS.test(body)) hard.push('گفته بودی که آدم نیستی');

  const emoji = body.match(EMOJI)?.length ?? 0;
  if (emoji > emojiBudget(opts.style)) {
    soft.push(opts.style.emoji === 0 ? 'ایموجی داشت و تو ایموجی نمی‌نویسی' : 'ایموجی‌هایش زیاد بود');
  }
  if (body.length > maxChars(opts.style)) soft.push('خیلی بلند بود');
  if (PUNCT[opts.style.punctuation]!.test(body)) {
    soft.push(opts.style.punctuation === 0 ? 'نقطه و ویرگول داشت و تو تقریباً نمی‌گذاری' : 'علامت‌های نگارشی‌اش زیاد بود');
  }
  if (BOOKISH.test(body)) soft.push('لحنش کتابی بود');
  if (/[A-Za-z]{4,}/.test(body)) soft.push('حرف لاتین و فینگلیش داشت');
  if (opts.name && new RegExp(`^\\s*${opts.name}\\s*[:：]`).test(body)) soft.push('اسم خودت را اول پیام نوشته بودی');
  if (/^\s*\*|\*\s*$/.test(body)) soft.push('توضیح صحنه بین ستاره داشت');
  if (opts.lastOwn && normalizeText(body) === normalizeText(opts.lastOwn)) soft.push('همان پیام قبلی خودت بود');

  return { hard, soft };
}

/**
 * Models like to add a name prefix, wrapping quotes or a stage direction; the chat wants just the
 * message. Stripping one layer exposes the next («اسم: *می‌خندد* «متن»»), so this runs until stable.
 * This much always happens: it is removing packaging, not editing what she said.
 */
export function unwrap(raw: string): string {
  let text = raw.trim();
  for (let pass = 0; pass < 4; pass++) {
    const before = text;
    text = text
      .replace(/^[^\n:]{1,20}[:：]\s*/u, '')
      .replace(/^\*[^*]{1,80}\*\s*/u, '')
      .replace(/\s*\*[^*]{1,80}\*$/u, '')
      .replace(/^["'«“](.*)["'»”]$/su, '$1')
      .trim();
    if (text === before) break;
  }
  return normalizeText(text);
}

/** Cuts the text at the last sentence end, or failing that the last space, inside `limit`. */
function trimTo(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const sentence = Math.max(head.lastIndexOf('؟'), head.lastIndexOf('?'), head.lastIndexOf('.'), head.lastIndexOf('!'));
  if (sentence > limit * 0.4) return head.slice(0, sentence + 1).trim();
  const space = head.lastIndexOf(' ');
  return (space > limit * 0.4 ? head.slice(0, space) : head).trim();
}

/**
 * The last resort, after the second attempt was no better: the smallest change that makes the
 * message postable. Anything that must never be sent is cut out; the rest is left as she wrote it.
 */
export function repair(raw: string, style: Style): string {
  let text = unwrap(raw);
  for (const [re] of CONTACT) text = text.replace(re, ' ');
  // a number in Persian numerals survived the ASCII check: take the long ones out too
  text = text.replace(/[۰-۹٠-٩]{7,}/g, ' ');
  // «I am a language model» is deliberately not repaired: cutting the words out leaves a sentence
  // with a hole in it, and the answer is not worth saving. verify() still reports it, and she says
  // nothing at all.
  if (style.punctuation === 0) {
    text = text
      .replace(/[؛…]+/g, ' ')
      .replace(/!+/g, '')
      .replace(/[،,]+/g, ' ')
      // a full stop between words becomes a space; one at the very end just goes
      .replace(/\.+(?=\s|$)/g, ' ');
  }
  const budget = emojiBudget(style);
  if (budget === 0) {
    text = text.replace(EMOJI, '');
  } else {
    let kept = 0;
    text = text.replace(EMOJI, (e) => (++kept <= budget ? e : ''));
  }
  return normalizeText(trimTo(text.replace(/[ \t]{2,}/g, ' ').trim(), maxChars(style)));
}

/**
 * One message, or the two she sends when a thought arrives after the first. How often that happens
 * is part of her style; where it splits is the first sentence end. A model that left a blank line
 * itself is taken at its word.
 */
export function splitMessages(text: string, style: Style, rand: () => number = Math.random): string[] {
  const blank = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (blank.length > 1) return [blank[0]!, blank.slice(1).join(' ')];

  const one = text.replace(/\n+/g, ' ').trim();
  if (!one) return [];
  if (rand() >= style.twoParts) return [one];
  const cut = /[^؟?!.…]+[؟?!.…]+\s+/.exec(one);
  if (!cut || cut[0].trim().length < 6 || one.length - cut[0].length < 6) return [one];
  return [cut[0].trim(), one.slice(cut[0].length).trim()];
}
