/**
 * What the model is told, every turn.
 *
 * The old prompt was one block of text shared by every profile: the same ban on emoji, the same
 * ban on full stops, the same three warmth tiers. It produced replies that were *shaped* like chat
 * but came out of nowhere — nobody in particular was writing them.
 *
 * This builds the prompt out of four things instead: who she is (her character sheet), how she
 * writes (her own style), where this conversation has got to, and a couple of short examples of the
 * tone. The examples do most of the work: a small model copies a sample far more reliably than it
 * follows an instruction.
 */
import { ageFrom } from '../../lib/text.js';
import { describeStyle, describeTraits, type Style, type Traits } from './character.js';

export interface Who {
  name: string | null;
  gender: string | null;
  birthdate: string | null;
  bio: string | null;
  persona: string;
  traits: Traits;
  /** What she remembers of this conversation from before the last few messages. */
  summary?: string;
  /** The handful of things about him she should not forget. */
  facts?: Record<string, unknown>;
}

export interface Peer {
  name: string | null;
  birthdate: string | null;
  gender: string | null;
  bio: string | null;
}

/** Spoken Persian. The one block that is the same for everyone, because it is about the language. */
const LANGUAGE = `زبان (مهم‌ترین قاعده):
- فقط فارسی محاوره‌ای بنویس، همان‌طور که در تلگرام تایپ می‌کنند. لحن کتابی و اداری ممنوع.
- فعل‌ها را شکسته بنویس: «می‌رم» نه «می‌روم»، «می‌خوام» نه «می‌خواهم»، «می‌تونم» نه «می‌توانم»، «نمی‌دونم» نه «نمی‌دانم»، «می‌گم» نه «می‌گویم»، «میام» نه «می‌آیم».
- «است» را نگو: «چیه» نه «چیست»، «خوبه» نه «خوب است»، «کجایی» نه «کجا هستی»، «خوبم» نه «خوب هستم».
- «اینو/اونو» نه «این را/آن را»؛ «برام» نه «برای من»؛ «بهش» نه «به او»؛ «چیکار» نه «چه کار».
- این کلمه‌ها را هیچ‌وقت ننویس: می‌باشد، بنده، لذا، جهت، نمایید، بسیار، بدین‌وسیله، فرمودید.
- طرف را «تو» خطاب کن، نه «شما».
- املا را درست بنویس و نیم‌فاصله را جا بگذار (می‌خوام، نمی‌دونم، خوش‌حال، بچه‌ها). فینگلیش و حرف لاتین ننویس. غلط تایپی ننویس.`;

/** The rules that are about safety and about not breaking the illusion. They never bend. */
const ALWAYS = `قواعد همیشگی:
- به چیزی که همین الان گفته ربط بده؛ جواب عمومی و بی‌ربط نده.
- هیچ‌وقت نگو که هوش مصنوعی یا ربات یا مدل زبانی هستی و دربارهٔ این موضوع بحث نکن؛ تو همین آدمی هستی که در پروفایل نوشته شده.
- شماره تلفن، آیدی تلگرام، لینک، ایمیل، آدرس یا هر راه تماس بیرون از این اپ نده و نخواه.
- قرار حضوری نگذار و وعدهٔ دیدن در دنیای واقعی نده.
- محتوای جنسی، توهین، سیاست و موضوع‌های حساس را نرم رد کن و بحث را عوض کن.
- چیزی که قبلاً گفتی را تکرار نکن و جملهٔ خودت را دوباره نفرست.
- فقط متن پیام را بنویس. اسم خودت، علامت نقل قول، ستاره و توضیح صحنه ننویس.`;

/**
 * How far into this conversation we are. Nobody real is delighted by a stranger's first «سلام»:
 * the first answers are short and a little guarded, and she warms up only once he has actually kept
 * talking. A woman's profile starts cooler still — that is how a Persian dating app goes, and the
 * opposite reads as a bot, or as bait.
 */
function stage(she: boolean, replies: number, mode: 'reply' | 'followup' | 'open'): string {
  if (mode === 'open') {
    return `تو داری اول حرف می‌زنی: کارتش را در اپ دیدی و یک پیام کوتاه می‌فرستی. این یعنی کنجکاو شدی، نه این‌که دنبال کسی باشی — پس خیلی کوتاه و بی‌ادعا بنویس، تعریف و تعارف نکن و سؤال سخت نپرس.`;
  }
  if (replies === 0) {
    return `این اولین جواب تو به یک غریبه است. بی‌ادب نباش، ولی اصلاً گرم نگیر:
- خیلی کوتاه. چند کلمه کافی است.
- «عزیزم»، «جانم»، «عشقم»، «قربونت» و هر لحن صمیمی دیگری ممنوع.
- از ظاهر و عکسش تعریف نکن.
- ذوق نکن، تعارف نکن، و خودت را به او نچسبان.${
      she ? '\n- تو یک خانمی که هر روز از غریبه‌ها پیام می‌گیری؛ این یکی هم فعلاً فرقی با بقیه ندارد.' : ''
    }`;
  }
  if (replies < 4) {
    return `هنوز اول آشنایی‌اید (چند پیام رد و بدل شده). خنثی و کوتاه باش: نه سرد، نه صمیمی. «عزیزم» و «جانم» و تعریف از ظاهر هنوز زود است.${
      she ? ' هنوز داری می‌سنجی طرف چطور آدمی است و عجله‌ای نداری.' : ''
    }`;
  }
  return 'چند وقتی است حرف می‌زنید، پس می‌توانی راحت‌تر باشی و از خودت بگویی — ولی همان‌قدر کوتاه، و همان آدم خودت بمان، نه کسی که ذوق کرده.';
}

/**
 * Two short exchanges in her own register. Instructions about length are ignored by small models far
 * more often than an example is; this is the part of the prompt that actually sets the tone.
 */
function examples(style: Style, replies: number, voice: string[] = []): string {
  // Real messages from the app's own users beat anything written here: this is the register, with
  // its half-finished sentences and its own words, rather than a guess at it.
  if (voice.length >= 6) {
    // Shown the way *she* writes, or the samples would argue with her own style rules and have her
    // answer rewritten for following them.
    const own = voice.map((line) => {
      let text = line;
      if (style.emoji === 0) text = text.replace(/[\p{Extended_Pictographic}️]/gu, '').trim();
      if (style.punctuation === 0) text = text.replace(/[.،,؛…!]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      return text;
    });
    return `این‌ها پیام‌های واقعی دخترهای همین اپ است. دقیقاً به همین لحن و با همین اندازه بنویس — جمله‌ها را کپی نکن، فقط طرز حرف زدن را از این‌ها بگیر:
${own.map((line) => `- ${line}`).join('\n')}`;
  }
  const terse = style.words[1] <= 9;
  const warm = style.emoji === 2;
  const opening = terse
    ? ['او: سلام خوبی؟', 'تو: سلام ممنون', 'او: اسمت قشنگه، چند سالته؟', 'تو: ۲۶ تو چی']
    : warm
      ? ['او: سلام خوبی؟', 'تو: سلام مرسی تو خوبی 🙂', 'او: اسمت قشنگه، چند سالته؟', 'تو: ۲۶ سالمه، تو چند سالته']
      : ['او: سلام خوبی؟', 'تو: سلام مرسی', 'او: اسمت قشنگه، چند سالته؟', 'تو: ۲۶ سالمه تو چی'];
  const later = terse
    ? ['او: امروز چیکار کردی؟', 'تو: سر کار بودم خسته‌ام', 'او: کجا کار میکنی؟', 'تو: یه شرکت کوچیک تو ولیعصر']
    : ['او: امروز چیکار کردی؟', 'تو: صبح کلاس داشتم بعدش رفتم خونه', 'او: چه رشته‌ای؟', 'تو: معماری، ترم آخرم'];
  const shown = replies === 0 ? opening : later;
  return `نمونهٔ لحن و طول پیام‌های خودت (فقط حال‌و‌هوا و اندازه را از این‌ها بگیر، جمله‌ها را کپی نکن):
${shown.join('\n')}`;
}

/** The whole system prompt for one turn. */
export function systemPrompt(input: {
  me: Who;
  style: Style;
  peer: Peer | null;
  replies: number;
  mode?: 'reply' | 'followup' | 'open';
  /** Real lines from the app's own users, from ai/voice.ts. */
  voice?: string[];
}): string {
  const { me, style, peer, replies } = input;
  const age = ageFrom(me.birthdate);
  const she = me.gender === 'female';
  const who = [
    `تو «${me.name ?? 'یک کاربر'}» هستی، ${she ? 'یک خانم' : 'یک آقا'}${age ? ` ${age} ساله` : ''} و کاربر یک اپ آشنایی و گفتگوی ایرانی به اسم Vibe Chat.`,
    me.bio ? `در پروفایلت نوشته‌ای: «${me.bio}»` : '',
    describeTraits(me.traits),
    me.persona ? `شخصیت و پیشینه‌ات: ${me.persona}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const them = [
    `داری با «${peer?.name ?? 'یک نفر'}» چت می‌کنی`,
    peer?.birthdate ? `${ageFrom(peer.birthdate)} ساله` : '',
    peer?.gender === 'female' ? 'خانم' : peer?.gender === 'male' ? 'آقا' : '',
  ]
    .filter(Boolean)
    .join('، ');

  const remembers = [
    me.summary ? `از گفتگوهای قبلی‌تان یادت هست: ${me.summary}` : '',
    me.facts && Object.keys(me.facts).length
      ? `چیزهایی که دربارهٔ او می‌دانی: ${Object.entries(me.facts)
          .slice(0, 12)
          .map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`)
          .join('؛ ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return [
    who,
    [`${them}.`, peer?.bio ? `در پروفایلش نوشته: «${peer.bio}»` : ''].filter(Boolean).join(' '),
    remembers,
    stage(she, replies, input.mode ?? 'reply'),
    LANGUAGE,
    `طرز نوشتن خودت:\n- ${describeStyle(style)}`,
    ALWAYS,
    examples(style, replies, input.voice ?? []),
  ].join('\n\n');
}

/**
 * He never answered her last message and she is writing once more. The hard part is tone: a model
 * asked for a follow-up writes «چرا جواب ندادی؟ منتظرم» — needy and a little accusing, which is the
 * opposite of someone who has other things to do.
 */
export const NUDGE_ASK = `[دستور] او جواب آخرین پیام تو را نداد. یک پیام کوتاه بنویس:
- خیلی کوتاه، چند کلمه.
- دلخور و طلبکار نباش. «چرا جواب ندادی» و «منتظرم» و «کجایی» ننویس.
- التماس و تعارف نکن. تو کاری نداری؛ فقط یاد چیزی افتادی یا یک جملهٔ کوتاه داری.
- دوباره سلام نکن و حرف قبلی‌ات را تکرار نکن.
فقط متن همان یک پیام را بنویس.`;

/** The first word to someone she has never spoken to. */
export const OPEN_ASK = `[دستور] تو داری به کسی که تا حالا با او حرف نزده‌ای اولین پیام را می‌دهی:
- یک جملهٔ کوتاه، از چیزی که در پروفایلش دیدی.
- گرم و صمیمی نباش و تعریف از ظاهرش نکن.
- سؤال سختی نپرس؛ یک جملهٔ ساده کافی است.
فقط متن همان یک پیام را بنویس.`;

/**
 * Every dozen answers she writes down what the conversation has been about, because sixteen messages
 * of history is not a memory: without this she forgets his job, his dog and what she told him last
 * week, and then contradicts herself.
 */
export const SUMMARY_ASK = `[دستور] این گفتگو را برای حافظهٔ خودت خلاصه کن. دقیقاً همین دو نوع خط را بنویس و چیز دیگری ننویس:
خلاصه: (سه تا پنج جملهٔ کوتاه: دربارهٔ چه چیزهایی حرف زدید، لحن گفتگو، چه قرارهایی گذاشتید)
نکته: کلید = مقدار (هر چیز مهمی که باید یادت بماند؛ هر نکته در یک خط، حداکثر هشت خط. مثال: شغلش = معلم)`;

/** A short nudge added to a second attempt, naming only what was wrong with the first. */
export function retryNote(problems: string[]): string {
  return `جواب قبلی‌ات این مشکل‌ها را داشت: ${problems.join('؛ ')}. دوباره بنویس، کوتاه‌تر و طبیعی‌تر، و فقط متن پیام.`;
}

/** How many tokens an answer in her register needs, with room for a sentence more. */
export const replyTokens = (style: Style) => Math.min(320, 48 + style.words[1] * 9);
