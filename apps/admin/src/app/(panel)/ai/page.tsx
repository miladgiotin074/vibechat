'use client';

import { Bot, ImagePlus, MessagesSquare, Pencil, Plus, Sparkles, Trash2, Wand2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Avatar, Badge, Button, Card, Empty, ErrorBox, Field, Modal, PageHeader, Spinner, Toggle } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { fmtAgo, fmtNum, GENDER_LABEL } from '@/lib/format';

/** Her facts, as the prompt needs them. */
interface Traits {
  city?: string;
  work?: string;
  lives?: string;
  likes?: string[];
  dislikes?: string[];
  avoid?: string[];
  phone?: string;
}

/** How she writes — hers, not one rule for every profile. */
interface Style {
  emoji: 0 | 1 | 2;
  punctuation: 0 | 1 | 2;
  words: [number, number];
  twoParts: number;
  laugh: string;
}

/** Her own hours, in minutes past Tehran midnight. */
interface Hours {
  wake: number;
  sleep: number;
  busy: [number, number][];
  off: number[];
}

interface Bot {
  id: string;
  name: string | null;
  gender: 'male' | 'female' | null;
  birthdate: string | null;
  interestedIn: 'male' | 'female' | 'everyone' | null;
  bio: string | null;
  maritalStatus: string | null;
  persona: string;
  traits: Traits;
  style: Style;
  schedule: Hours;
  model: string;
  enabled: boolean;
  discoverable: boolean;
  photoCount: number;
  replies: number;
  lastReplyAt: string | null;
  lastError: string | null;
  status: string;
  createdAt: string;
}

interface Page {
  items: Bot[];
  config: {
    enabled: boolean;
    model: string;
    keySet: boolean;
    base: string;
    provider: string;
    usage: { hour: number; day: number; perHour: number; perDay: number };
  };
}

const AGE_OF = (birthdate: string | null) => {
  if (!birthdate) return null;
  const d = new Date(birthdate);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((Date.now() - d.getTime()) / (365.25 * 24 * 3600_000));
};

const hhmm = (minutes: number) => {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** A time of day, stored as minutes past Tehran midnight. */
function TimeInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <input
      type="time"
      dir="ltr"
      className="field"
      value={hhmm(value)}
      onChange={(e) => {
        const [h, min] = e.target.value.split(':').map(Number);
        if (Number.isFinite(h) && Number.isFinite(min)) onChange(h! * 60 + min!);
      }}
    />
  );
}

/** JavaScript day numbers, in the order an Iranian week runs. */
const WEEK: [number, string][] = [
  [6, 'شنبه'],
  [0, 'یک‌شنبه'],
  [1, 'دوشنبه'],
  [2, 'سه‌شنبه'],
  [3, 'چهارشنبه'],
  [4, 'پنج‌شنبه'],
  [5, 'جمعه'],
];

const listText = (xs?: string[]) => (xs ?? []).join('، ');
const listOf = (text: string) =>
  text
    .split(/[،,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** A ready-made personality, so a new profile is never a blank box. */
const PERSONA_IDEAS = [
  'اهل کتاب و فیلمم، شب‌ها بیدار می‌مونم و حرف زدن رو دوست دارم. کمی خجالتی‌ام ولی زود گرم می‌گیرم. دانشجوی معماری‌ام و تو کافه کار می‌کنم.',
  'پرانرژی و شوخ‌طبعم، عاشق سفر و کوه. صبح‌ها می‌دوم. از آدم‌های رک خوشم میاد و خودم هم رکم.',
  'آرام و مهربونم، آشپزی و موسیقی سنتی دوست دارم. دنبال یه رابطه‌ی جدی و باآرامشم و حوصله‌ی بازی ندارم.',
  'گیمر و برنامه‌نویسم، بیشتر شب‌ها آنلاینم. بامزه‌ام و زیاد ایموجی می‌فرستم. دنبال کسی‌ام که باهاش راحت بخندم.',
];

export default function AiUsersPage() {
  const { data, error, mutate } = useApi<Page>('admin/v1/ai');
  const models = useApi<{ items: string[]; error: string | null }>('admin/v1/ai/models');
  const [open, setOpen] = useState<'new' | Bot | null>(null);
  const [log, setLog] = useState<Bot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [test, setTest] = useState<{ ok: boolean; reply: string | null; error: string | null } | null>(null);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      await mutate();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(null);
    }
  };

  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;

  return (
    <>
      <PageHeader
        title="کاربران هوش مصنوعی"
        subtitle={`پروفایل‌هایی که خود اپ اجرا می‌کند و با مدل زبانی به کاربران جواب می‌دهند · ${data.config.provider} · ${data.config.base}`}
        actions={
          <>
            <Button
              variant="soft"
              loading={busy === 'test'}
              onClick={() =>
                act('test', async () => {
                  setTest(await api.post('admin/v1/ai/test', {}));
                })
              }
            >
              <Wand2 className="size-4" /> تست مدل
            </Button>
            <Button variant="primary" onClick={() => setOpen('new')}>
              <Plus className="size-4" /> کاربر جدید
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 rounded-xl bg-surface-2 px-4 py-3 text-sm text-muted">
        <span>
          مصرف این ساعت: <b className="text-fg">{fmtNum(data.config.usage.hour)}</b>
          {data.config.usage.perHour > 0 ? ` از ${fmtNum(data.config.usage.perHour)}` : ' (بی‌سقف)'}
        </span>
        <span>
          امروز: <b className="text-fg">{fmtNum(data.config.usage.day)}</b>
          {data.config.usage.perDay > 0 ? ` از ${fmtNum(data.config.usage.perDay)}` : ' (بی‌سقف)'}
        </span>
        {(data.config.usage.perHour > 0 && data.config.usage.hour >= data.config.usage.perHour) ||
        (data.config.usage.perDay > 0 && data.config.usage.day >= data.config.usage.perDay) ? (
          <Badge tone="warn">سقف پر شده؛ پروفایل‌ها فعلاً ساکتند</Badge>
        ) : null}
      </div>

      <div className="mb-4 rounded-xl bg-surface-2 px-4 py-3 text-sm leading-7 text-muted">
        راه سریع‌تر: در تلگرام پیامی از کسی را به ربات فوروارد کنید تا فرستنده‌ی آن پیام با همان اسم و عکس پروفایل، به‌عنوان کاربر هوش مصنوعی (همیشه زن) ثبت
        شود. برای فعال بودنش، آیدی عددی خودتان را در تنظیمات ← کاربران هوش مصنوعی بگذارید (آیدی را با فرستادن <code>/id</code> به ربات بگیرید).
      </div>
      {!data.config.keySet && (
        <div className="mb-4 rounded-xl bg-warn/10 px-4 py-3 text-sm leading-7 text-warn">
          کلید هوش مصنوعی روی سرور تنظیم نشده است. در فایل <code>deploy/.env</code> مقدار <code>LLM_API_KEY</code> را بگذارید (کلید را از
          ollama.com/settings/keys بسازید) و دستور نصب را دوباره اجرا کنید. تا آن موقع این پروفایل‌ها ساخته می‌شوند ولی جواب نمی‌دهند.
        </div>
      )}
      {!data.config.enabled && (
        <div className="mb-4 rounded-xl bg-warn/10 px-4 py-3 text-sm text-warn">
          پاسخ‌دهی هوش مصنوعی در تنظیمات خاموش است (بخش «کاربران هوش مصنوعی» در صفحه‌ی تنظیمات).
        </div>
      )}
      {models.data?.error && <div className="mb-4 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">{models.data.error}</div>}
      {test && (
        <div className={`mb-4 rounded-xl px-4 py-3 text-sm leading-7 ${test.ok ? 'bg-ok/10 text-ok' : 'bg-danger/10 text-danger'}`}>
          {test.ok ? `مدل جواب داد: «${test.reply}»` : `تست ناموفق: ${test.error}`}
        </div>
      )}
      <ErrorBox error={actionError} />

      <Card padded={false}>
        {!data.items.length ? (
          <Empty icon={<Bot className="size-6" />} title="هنوز کاربر هوش مصنوعی نساخته‌اید" hint="با دکمه‌ی «کاربر جدید» یکی یا چندتا بسازید." />
        ) : (
          <div className="divide-y divide-line/60">
            {data.items.map((b) => (
              <div key={b.id} className="flex flex-wrap items-center gap-4 px-5 py-4">
                <Avatar name={b.name} size={44} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{b.name ?? 'بدون نام'}</span>
                    <span className="text-sm text-muted">
                      {[b.gender ? GENDER_LABEL[b.gender] : null, AGE_OF(b.birthdate) ? `${fmtNum(AGE_OF(b.birthdate)!)} ساله` : null].filter(Boolean).join('، ')}
                    </span>
                    {b.enabled ? <Badge tone="ok">فعال</Badge> : <Badge>خاموش</Badge>}
                    {b.photoCount === 0 && <Badge tone="warn">بدون عکس</Badge>}
                    {b.lastError && <Badge tone="danger">خطا در پاسخ</Badge>}
                  </div>
                  <div className="mt-0.5 text-xs text-faint">
                    {fmtNum(b.replies)} پاسخ
                    {b.lastReplyAt ? ` · آخرین پاسخ ${fmtAgo(b.lastReplyAt)}` : ''}
                    {b.model ? ` · ${b.model}` : ` · ${data.config.model} (پیش‌فرض)`}
                  </div>
                  {b.lastError && <div className="mt-1 line-clamp-2 text-xs text-danger">{b.lastError}</div>}
                </div>
                <div className="flex items-center gap-2">
                  <Toggle checked={b.enabled} onChange={(v) => act(b.id, () => api.patch(`admin/v1/ai/${b.id}`, { enabled: v }))} />
                  <Button size="sm" variant="soft" onClick={() => setLog(b)}>
                    <MessagesSquare className="size-4" /> گفتگوها
                  </Button>
                  <Button size="sm" variant="soft" onClick={() => setOpen(b)}>
                    <Pencil className="size-4" /> ویرایش
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    loading={busy === `del-${b.id}`}
                    onClick={() =>
                      confirm(`«${b.name}» برای همیشه حذف شود؟ گفتگوهایش هم بسته می‌شود و برگشت‌پذیر نیست.`) &&
                      act(`del-${b.id}`, () => api.del(`admin/v1/ai/${b.id}`))
                    }
                    aria-label="حذف"
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <LogModal bot={log} onClose={() => setLog(null)} />

      <BotModal
        open={open}
        models={models.data?.items ?? []}
        defaultModel={data.config.model}
        onClose={() => setOpen(null)}
        onDone={() => {
          setOpen(null);
          void mutate();
        }}
      />
    </>
  );
}

interface Thread {
  match_id: string;
  peer_id: string;
  peer_name: string | null;
  state: 'active' | 'fading' | 'done' | 'blocked';
  interest: number;
  replies: number;
  ignored: number;
  followed_up: number;
  opened_by_bot: boolean;
  summary: string;
  next_due_at: string | null;
  due_reason: string | null;
  updated_at: string;
}

interface TurnRow {
  id: string;
  match_id: string | null;
  kind: string;
  model: string;
  prompt: string | null;
  reply: string | null;
  latency_ms: number | null;
  error: string | null;
  created_at: string;
}

const STATE_LABEL: Record<Thread['state'], string> = {
  active: 'در جریان',
  fading: 'دارد سرد می‌شود',
  done: 'تمام شده',
  blocked: 'بسته',
};

/**
 * What one profile is actually doing: her conversations (and the off switch for each), the last
 * requests she made, and a place to try a message on her without a real person on the other side.
 */
function LogModal({ bot, onClose }: { bot: Bot | null; onClose: () => void }) {
  const threads = useApi<{ items: Thread[] }>(bot ? `admin/v1/ai/${bot.id}/threads` : null);
  const turns = useApi<{ items: TurnRow[] }>(bot ? `admin/v1/ai/${bot.id}/turns?limit=25` : null);
  const [text, setText] = useState('سلام خوبی؟');
  const [tried, setTried] = useState<{ ok: boolean; parts: string[]; prompt: string; dropped?: string; error: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    setTried(null);
    setShown(false);
  }, [bot]);

  if (!bot) return null;
  return (
    <Modal open onClose={onClose} title={`${bot.name ?? ''} — گفتگوها و لاگ`} wide>
      <div className="rounded-xl border border-line p-4">
        <Field label="گفتگوی آزمایشی" hint="جواب واقعی مدل با همین شخصیت و سبک؛ جایی فرستاده نمی‌شود">
          <div className="flex items-center gap-2">
            <input className="field" value={text} onChange={(e) => setText(e.target.value)} />
            <Button
              variant="primary"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  setTried(await api.post(`admin/v1/ai/${bot.id}/dry-run`, { text }));
                } catch (e) {
                  setTried({ ok: false, parts: [], prompt: '', error: e instanceof Error ? e.message : 'ناموفق' });
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Wand2 className="size-4" /> امتحان کن
            </Button>
          </div>
        </Field>
        {tried && (
          <div className="mt-3 text-sm leading-7">
            {tried.ok && tried.parts.length ? (
              <div className="space-y-1">
                {tried.parts.map((p, i) => (
                  <div key={i} className="inline-block rounded-2xl bg-surface-3 px-3 py-1.5">
                    {p}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-danger">{tried.dropped ?? tried.error ?? 'جوابی نیامد'}</div>
            )}
            {tried.prompt && (
              <button type="button" className="mt-2 text-xs text-muted underline" onClick={() => setShown(!shown)}>
                {shown ? 'بستن متن دستور' : 'متن دستوری که به مدل داده شد'}
              </button>
            )}
            {shown && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-xs leading-6">{tried.prompt}</pre>}
          </div>
        )}
      </div>

      <h3 className="mb-2 mt-5 text-sm font-semibold">گفتگوها</h3>
      {!threads.data ? (
        <Spinner />
      ) : !threads.data.items.length ? (
        <p className="text-sm text-muted">هنوز با کسی گفتگویی ندارد.</p>
      ) : (
        <div className="divide-y divide-line/60 rounded-xl border border-line">
          {threads.data.items.map((th) => (
            <div key={th.match_id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{th.peer_name ?? 'کاربر'}</span>
                  <Badge tone={th.state === 'active' ? 'ok' : th.state === 'fading' ? 'warn' : undefined}>{STATE_LABEL[th.state]}</Badge>
                  {th.opened_by_bot && <Badge>خودش شروع کرده</Badge>}
                  {th.due_reason && <Badge tone="warn">در نوبت: {th.due_reason === 'followup' ? 'پیگیری' : 'پاسخ'}</Badge>}
                </div>
                <div className="mt-0.5 text-xs text-faint">
                  علاقه {fmtNum(th.interest)} · {fmtNum(th.replies)} پاسخ
                  {th.ignored ? ` · ${fmtNum(th.ignored)} بی‌جواب` : ''}
                  {th.followed_up ? ' · پیگیری کرده' : ''} · {fmtAgo(th.updated_at)}
                </div>
                {th.summary && <div className="mt-1 line-clamp-2 text-xs text-muted">{th.summary}</div>}
              </div>
              <Button
                size="sm"
                variant="soft"
                onClick={async () => {
                  await api.post(`admin/v1/ai/${bot.id}/threads/${th.match_id}`, { state: th.state === 'done' ? 'active' : 'done' });
                  await threads.mutate();
                }}
              >
                {th.state === 'done' ? 'روشن کن' : 'خاموش کن'}
              </Button>
            </div>
          ))}
        </div>
      )}

      <VoiceSamples />

      <h3 className="mb-2 mt-5 text-sm font-semibold">آخرین درخواست‌ها به مدل</h3>
      {!turns.data ? (
        <Spinner />
      ) : !turns.data.items.length ? (
        <p className="text-sm text-muted">هنوز چیزی ثبت نشده.</p>
      ) : (
        <div className="divide-y divide-line/60 rounded-xl border border-line">
          {turns.data.items.map((r) => (
            <div key={r.id} className="px-4 py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-faint">
                <Badge tone={r.error ? 'danger' : undefined}>{r.kind}</Badge>
                <span>{fmtAgo(r.created_at)}</span>
                {r.latency_ms ? <span>{fmtNum(Math.round(r.latency_ms / 100) / 10)} ثانیه</span> : null}
                {r.model ? <span dir="ltr">{r.model}</span> : null}
              </div>
              <div className={`mt-1 whitespace-pre-wrap leading-7 ${r.error ? 'text-danger' : ''}`}>{r.error ?? r.reply}</div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/**
 * The real lines these profiles copy their register from. Shown because it is the first place to
 * look when they start sounding wrong: the samples come from the app's own women, so if the app's
 * tone changes, theirs does too.
 */
function VoiceSamples() {
  const { data, mutate } = useApi<{ items: string[] }>('admin/v1/ai/voice');
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">لحنی که از کاربران واقعی یاد گرفته‌اند</h3>
        <Button
          size="sm"
          variant="soft"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await mutate(await api.post<{ items: string[] }>('admin/v1/ai/voice/refresh', {}), { revalidate: false });
            } finally {
              setBusy(false);
            }
          }}
        >
          نمونه‌گیری تازه
        </Button>
      </div>
      {!data ? (
        <Spinner />
      ) : !data.items.length ? (
        <p className="rounded-xl bg-surface-2 px-4 py-3 text-xs leading-6 text-muted">
          هنوز پیام کافی از کاربران خانم نیست؛ تا آن موقع از نمونه‌های پیش‌فرض خودِ کد استفاده می‌شود.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2 rounded-xl border border-line p-3">
          {data.items.map((line, i) => (
            <span key={i} className="rounded-2xl bg-surface-2 px-3 py-1.5 text-[13px] leading-6">
              {line}
            </span>
          ))}
        </div>
      )}
      <p className="mt-2 text-xs leading-6 text-faint">
        پیام‌های کوتاه و بی‌نام‌ونشانِ کاربران خانم (بدون عدد، آیدی، لینک و حرف لاتین)، هر ساعت یک بار نمونه‌گیری می‌شود و فقط به‌عنوان نمونهٔ لحن به مدل داده
        می‌شود.
      </p>
    </div>
  );
}

/** Reads a picked file as the data URL the API expects. */
const toDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('عکس خوانده نشد'));
    r.readAsDataURL(file);
  });

function BotModal({
  open,
  models,
  defaultModel,
  onClose,
  onDone,
}: {
  open: 'new' | Bot | null;
  models: string[];
  defaultModel: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const editing = open && open !== 'new' ? open : null;
  const [name, setName] = useState('');
  const [gender, setGender] = useState<'male' | 'female'>('female');
  const [age, setAge] = useState(25);
  const [interestedIn, setInterestedIn] = useState<'male' | 'female' | 'everyone'>('male');
  const [bio, setBio] = useState('');
  const [marital, setMarital] = useState('');
  const [persona, setPersona] = useState('');
  const [model, setModel] = useState('');
  const [traits, setTraits] = useState<Traits>({});
  const [style, setStyle] = useState<Style | null>(null);
  const [hours, setHours] = useState<Hours | null>(null);
  const [inventing, setInventing] = useState(false);
  const [count, setCount] = useState(1);
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setPhoto(null);
    setCount(1);
    if (editing) {
      setName(editing.name ?? '');
      setGender(editing.gender ?? 'female');
      setAge(AGE_OF(editing.birthdate) ?? 25);
      setInterestedIn(editing.interestedIn ?? 'male');
      setBio(editing.bio ?? '');
      setMarital(editing.maritalStatus ?? '');
      setPersona(editing.persona);
      setModel(editing.model);
      setTraits(editing.traits ?? {});
      setStyle(editing.style);
      setHours(editing.schedule);
    } else {
      setName('');
      setGender('female');
      setAge(25);
      setInterestedIn('male');
      setBio('');
      setMarital('');
      setPersona('');
      setModel('');
      setTraits({});
      // a new profile gets its own style and hours from its seed; both are editable afterwards
      setStyle(null);
      setHours(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: name.trim(),
        gender,
        age,
        interestedIn,
        bio: bio.trim() || null,
        maritalStatus: marital || null,
        persona: persona.trim(),
        traits,
        model: model.trim(),
        ...(style ? { style } : {}),
        ...(hours ? { schedule: hours } : {}),
      };
      if (editing) {
        await api.patch(`admin/v1/ai/${editing.id}`, body);
        if (photo) await api.put(`admin/v1/ai/${editing.id}/photo`, { photo });
      } else {
        await api.post('admin/v1/ai', { ...body, count, photo });
      }
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={!!open} onClose={onClose} title={editing ? `ویرایش ${editing.name ?? ''}` : 'کاربر هوش مصنوعی جدید'} wide>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="اسم" hint={editing ? undefined : 'برای چند کاربر، شماره به اسم اضافه می‌شود'}>
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="مثلاً نیلوفر" />
        </Field>
        {!editing && (
          <Field label="تعداد" hint="هر چند کاربر با همین مشخصات (۱ تا ۵۰)">
            <input type="number" className="field" min={1} max={50} value={count} onChange={(e) => setCount(Math.max(1, Math.min(50, Number(e.target.value))))} />
          </Field>
        )}
        <Field label="جنسیت">
          <select className="field" value={gender} onChange={(e) => setGender(e.target.value as 'male' | 'female')}>
            <option value="female">زن</option>
            <option value="male">مرد</option>
          </select>
        </Field>
        <Field label="سن">
          <input type="number" className="field" min={18} max={80} value={age} onChange={(e) => setAge(Number(e.target.value))} />
        </Field>
        <Field label="به چه کسانی نشان داده شود">
          <select className="field" value={interestedIn} onChange={(e) => setInterestedIn(e.target.value as 'male' | 'female' | 'everyone')}>
            <option value="male">آقایان</option>
            <option value="female">خانم‌ها</option>
            <option value="everyone">همه</option>
          </select>
        </Field>
        <Field label="وضعیت تأهل">
          <select className="field" value={marital} onChange={(e) => setMarital(e.target.value)}>
            <option value="">—</option>
            <option value="single">مجرد</option>
            <option value="divorced">جدا شده</option>
            <option value="married">متأهل</option>
            <option value="complicated">پیچیده است</option>
          </select>
        </Field>
        <div className="sm:col-span-2">
          <Field label="درباره‌ی من (بیو)" hint="همان متنی که کاربران روی پروفایل می‌بینند">
            <textarea className="field min-h-20" value={bio} onChange={(e) => setBio(e.target.value.slice(0, 500))} />
          </Field>
        </div>
        <div className="sm:col-span-2">
          <Field label="شخصیت" hint="به مدل گفته می‌شود که این آدم کیست؛ کاربران این متن را نمی‌بینند">
            <textarea className="field min-h-28" value={persona} onChange={(e) => setPersona(e.target.value.slice(0, 4000))} />
          </Field>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="soft"
              loading={inventing}
              disabled={name.trim().length < 2}
              onClick={async () => {
                setInventing(true);
                setError(null);
                try {
                  const written = (await api.post('admin/v1/ai/invent', { name: name.trim(), age, gender, model: model.trim() || undefined })) as {
                    bio: string;
                    persona: string;
                    traits: Traits;
                    error: string | null;
                  };
                  if (written.error) setError(new Error(written.error));
                  if (written.bio) setBio(written.bio);
                  if (written.persona) setPersona(written.persona);
                  if (written.traits && Object.keys(written.traits).length) setTraits(written.traits);
                } catch (e) {
                  setError(e);
                } finally {
                  setInventing(false);
                }
              }}
            >
              <Wand2 className="size-4" /> نوشتن خودکار
            </Button>
            {PERSONA_IDEAS.map((p, i) => (
              <button key={i} type="button" onClick={() => setPersona(p)} className="rounded-xl border border-line px-3 py-1.5 text-xs transition hover:bg-white/[0.04]">
                <Sparkles className="me-1 inline size-3" /> نمونه {i + 1}
              </button>
            ))}
          </div>
        </div>
        <Field label="مدل" hint={`خالی = پیش‌فرض تنظیمات (${defaultModel || 'تعیین نشده'})`}>
          <select className="field" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">پیش‌فرض</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            {model && !models.includes(model) ? <option value={model}>{model}</option> : null}
          </select>
        </Field>
        <Field label="عکس پروفایل" hint={editing ? 'عکس تازه به عکس‌های این پروفایل اضافه می‌شود' : 'همین عکس برای همه‌ی کاربرهای این دسته گذاشته می‌شود'}>
          <div className="flex items-center gap-2">
            {photo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={photo} alt="" className="size-12 rounded-xl border border-line object-cover" />
            ) : null}
            <Button size="sm" variant="soft" onClick={() => file.current?.click()}>
              <ImagePlus className="size-4" /> {photo ? 'تعویض' : 'انتخاب عکس'}
            </Button>
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) setPhoto(await toDataUrl(f));
              }}
            />
          </div>
        </Field>
      </div>

      <div className="mt-5 rounded-xl border border-line p-4">
        <h3 className="mb-1 text-sm font-semibold">برگهٔ شخصیت</h3>
        <p className="mb-3 text-xs leading-6 text-faint">
          این‌ها را مدل در هر گفتگو می‌بیند و همیشه با خودش یکی نگه می‌دارد؛ به‌خاطر همین است که دو پروفایل شبیه هم حرف نمی‌زنند. خالی بگذاری، همان متن
          «شخصیت» به‌کار می‌رود.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="شهر">
            <input className="field" value={traits.city ?? ''} onChange={(e) => setTraits({ ...traits, city: e.target.value })} placeholder="مثلاً کرج" />
          </Field>
          <Field label="کار یا تحصیل">
            <input className="field" value={traits.work ?? ''} onChange={(e) => setTraits({ ...traits, work: e.target.value })} placeholder="دانشجوی گرافیک" />
          </Field>
          <Field label="زندگی">
            <input className="field" value={traits.lives ?? ''} onChange={(e) => setTraits({ ...traits, lives: e.target.value })} placeholder="با خانواده" />
          </Field>
          <Field label="معمولاً کِی پای گوشی است">
            <input className="field" value={traits.phone ?? ''} onChange={(e) => setTraits({ ...traits, phone: e.target.value })} placeholder="شب‌ها بعد از ۱۱" />
          </Field>
          <Field label="دوست دارد" hint="با ویرگول جدا کن">
            <input className="field" value={listText(traits.likes)} onChange={(e) => setTraits({ ...traits, likes: listOf(e.target.value) })} />
          </Field>
          <Field label="حالش را می‌گیرد" hint="با ویرگول جدا کن">
            <input className="field" value={listText(traits.dislikes)} onChange={(e) => setTraits({ ...traits, dislikes: listOf(e.target.value) })} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="درباره‌ی این‌ها حرف نمی‌زند" hint="با ویرگول جدا کن">
              <input className="field" value={listText(traits.avoid)} onChange={(e) => setTraits({ ...traits, avoid: listOf(e.target.value) })} />
            </Field>
          </div>
        </div>
      </div>

      {style && hours ? (
        <div className="mt-4 rounded-xl border border-line p-4">
          <h3 className="mb-1 text-sm font-semibold">طرز نوشتن و ساعت‌هایش</h3>
          <p className="mb-3 text-xs leading-6 text-faint">
            این‌ها هنگام ساخت برای هر پروفایل جداگانه ساخته می‌شوند تا همه یک‌جور تایپ نکنند و همه با هم بیدار نباشند. اگر دستی عوضشان کنی، همان می‌ماند.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="ایموجی">
              <select className="field" value={style.emoji} onChange={(e) => setStyle({ ...style, emoji: Number(e.target.value) as 0 | 1 | 2 })}>
                <option value={0}>هیچ‌وقت</option>
                <option value={1}>کم</option>
                <option value={2}>راحت</option>
              </select>
            </Field>
            <Field label="علائم نگارشی">
              <select className="field" value={style.punctuation} onChange={(e) => setStyle({ ...style, punctuation: Number(e.target.value) as 0 | 1 | 2 })}>
                <option value={0}>تقریباً هیچ</option>
                <option value={1}>کم</option>
                <option value={2}>درست و کامل</option>
              </select>
            </Field>
            <Field label="طول پیام (کلمه)" hint="از چند کلمه تا چند کلمه">
              <div className="flex items-center gap-2" dir="ltr">
                <input
                  type="number"
                  className="field"
                  min={1}
                  max={40}
                  value={style.words[0]}
                  onChange={(e) => setStyle({ ...style, words: [Number(e.target.value), style.words[1]] })}
                />
                <span className="text-faint">—</span>
                <input
                  type="number"
                  className="field"
                  min={2}
                  max={60}
                  value={style.words[1]}
                  onChange={(e) => setStyle({ ...style, words: [style.words[0], Number(e.target.value)] })}
                />
              </div>
            </Field>
            <Field label="چطور می‌خندد" hint="خالی = نمی‌خندد">
              <input className="field" value={style.laugh} onChange={(e) => setStyle({ ...style, laugh: e.target.value.slice(0, 12) })} placeholder="خخخ" />
            </Field>
            <Field label="جواب دو تکه" hint={`${Math.round(style.twoParts * 100)}٪ جواب‌ها در دو پیام می‌آید`}>
              <input
                type="range"
                min={0}
                max={60}
                dir="ltr"
                className="w-full"
                value={Math.round(style.twoParts * 100)}
                onChange={(e) => setStyle({ ...style, twoParts: Number(e.target.value) / 100 })}
              />
            </Field>
            <div />
            <Field label="ساعت خواب (تهران)">
              <TimeInput value={hours.sleep} onChange={(v) => setHours({ ...hours, sleep: v })} />
            </Field>
            <Field label="ساعت بیدار شدن (تهران)">
              <TimeInput value={hours.wake} onChange={(v) => setHours({ ...hours, wake: v })} />
            </Field>
            <div className="sm:col-span-2">
              <Field label="سر کار یا کلاس" hint="در این ساعت‌ها دیرتر جواب می‌دهد؛ روزهای تعطیلش آزاد است">
                {hours.busy.length ? (
                  <div className="flex items-center gap-2" dir="ltr">
                    <TimeInput value={hours.busy[0]![0]} onChange={(v) => setHours({ ...hours, busy: [[v, hours.busy[0]![1]]] })} />
                    <span className="text-faint">—</span>
                    <TimeInput value={hours.busy[0]![1]} onChange={(v) => setHours({ ...hours, busy: [[hours.busy[0]![0], v]] })} />
                    <Button size="sm" variant="soft" onClick={() => setHours({ ...hours, busy: [] })}>
                      حذف
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="soft" onClick={() => setHours({ ...hours, busy: [[9 * 60, 17 * 60]] })}>
                    <Plus className="size-4" /> افزودن ساعت کاری
                  </Button>
                )}
              </Field>
            </div>
            <div className="sm:col-span-2">
              <span className="mb-1.5 block text-xs font-medium text-muted">روزهای تعطیلش</span>
              <div className="flex flex-wrap gap-2">
                {WEEK.map(([day, label]) => (
                  <button
                    key={day}
                    type="button"
                    onClick={() =>
                      setHours({ ...hours, off: hours.off.includes(day) ? hours.off.filter((d) => d !== day) : [...hours.off, day] })
                    }
                    className={`rounded-xl border px-3 py-1.5 text-xs transition ${
                      hours.off.includes(day) ? 'border-transparent brand-gradient text-white' : 'border-line hover:bg-white/[0.04]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <p className="mt-4 rounded-xl bg-surface-2 px-4 py-3 text-xs leading-6 text-muted">
          طرز نوشتن و ساعت‌های خواب و کار، برای هر پروفایل جداگانه و تصادفی ساخته می‌شود تا همه شبیه هم نباشند. بعد از ساخت، در همین پنجره قابل تغییر است.
        </p>
      )}

      <ErrorBox error={error} />
      <p className="mt-4 text-xs leading-6 text-faint">
        این پروفایل‌ها برای کاربران تازه‌وارد در ابتدای صفحه‌ی کشف نشان داده می‌شوند و وقتی کسی به آن‌ها پیام بدهد، مدل زبانی جواب می‌دهد. پروفایلی که عکس نداشته
        باشد، حرف اول اسمش را به‌عنوان تصویر نشان می‌دهد.
      </p>
      <Button variant="primary" className="mt-4 w-full" loading={busy} disabled={name.trim().length < 2} onClick={save}>
        {editing ? 'ذخیره‌ی تغییرات' : count > 1 ? `ساخت ${count} کاربر` : 'ساخت کاربر'}
      </Button>
    </Modal>
  );
}
