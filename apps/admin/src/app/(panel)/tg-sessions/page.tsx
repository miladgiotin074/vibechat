'use client';

import { Clock, MessagesSquare, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Modal, PageHeader, Pagination, Spinner } from '@/components/ui';
import { api, qs, useApi } from '@/lib/api';
import { fmtAgo, fmtDateTime, fmtNum } from '@/lib/format';

interface SessionRow {
  id: string;
  name: string | null;
  tg_username: string | null;
  telegram_id: string | null;
  verified_phone: string | null;
  verified_at: string | null;
  contacts: number | null;
  mutual_count: number | null;
  contacts_at: string | null;
  chat_count: number | null;
  chats_at: string | null;
}

interface PrefixRow {
  code: string;
  count: number;
  name: string | null;
}

interface ListResponse {
  items: SessionRow[];
  total: number;
  uncounted: number;
  page: number;
  pageSize: number;
  prefix: string | null;
  aged: boolean;
  agedCount: number;
  prefixes: PrefixRow[];
}

interface ChatRow {
  id: string;
  title: string;
  kind: 'private' | 'group' | 'channel';
  username: string | null;
  unread: number;
  lastAt: string | null;
  preview: string | null;
}

interface RefreshResult {
  userId: string;
  name: string | null;
  contacts: number;
  mutual: number;
  chatCount: number;
  chats: ChatRow[];
  capturedAt: string;
}

const KIND_LABEL = { private: 'خصوصی', group: 'گروه', channel: 'کانال' } as const;
const KIND_TONE = { private: 'info', group: 'violet', channel: 'ok' } as const;

const PREFIX_FA: Record<string, string> = {
  '98': 'ایران',
  '93': 'افغانستان',
  '964': 'عراق',
  '971': 'امارات',
  '966': 'عربستان',
  '90': 'ترکیه',
  '992': 'تاجیکستان',
  '993': 'ترکمنستان',
  '994': 'آذربایجان',
  '995': 'گرجستان',
  '996': 'قرقیزستان',
  '998': 'ازبکستان',
  '7': 'روسیه / قزاقستان',
  '1': 'آمریکا / کانادا',
  '44': 'بریتانیا',
  '49': 'آلمان',
  '33': 'فرانسه',
  '39': 'ایتالیا',
  '34': 'اسپانیا',
  '91': 'هند',
  '92': 'پاکستان',
  '20': 'مصر',
  '974': 'قطر',
  '973': 'بحرین',
  '965': 'کویت',
  '968': 'عمان',
  '967': 'یمن',
  '963': 'سوریه',
  '961': 'لبنان',
  '962': 'اردن',
  '?': 'نامشخص',
};

function prefixLabel(row: PrefixRow) {
  if (row.code === '?') return 'نامشخص';
  return PREFIX_FA[row.code] ?? row.name ?? null;
}

export default function TgSessionsPage() {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [prefix, setPrefix] = useState<string | null>(null);
  const [aged, setAged] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<SessionRow | null>(null);
  const [chats, setChats] = useState<ChatRow[] | null>(null);
  const [chatsAt, setChatsAt] = useState<string | null>(null);

  const { data, mutate, isLoading, error: loadError } = useApi<ListResponse>(
    `admin/v1/tg-sessions${qs({ page, q: query || undefined, prefix: prefix || undefined, aged: aged ? '1' : undefined })}`,
  );

  async function run(key: string, task: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await task();
      await mutate();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  function showChats(row: SessionRow, items: ChatRow[], at: string | null) {
    setOpen(row);
    setChats(items);
    setChatsAt(at);
  }

  function selectPrefix(code: string) {
    setPage(1);
    setPrefix((current) => (current === code ? null : code));
  }

  return (
    <>
      <PageHeader
        title="نشست‌ها و چت‌ها"
        subtitle="کاربرهایی که نشست تلگرام دارند، از بیشترین مخاطب دوطرفه. رفرش همان اکانت را لاگین می‌کند، شمارش را تازه می‌کند و چت‌ها را می‌گیرد."
        actions={
          <Button
            variant="primary"
            loading={busy === 'next'}
            disabled={!data?.uncounted}
            onClick={() =>
              run('next', async () => {
                const res = await api.post<RefreshResult>('admin/v1/tg-sessions/refresh-next');
                showChats(
                  {
                    id: res.userId,
                    name: res.name,
                    tg_username: null,
                    telegram_id: null,
                    verified_phone: null,
                    verified_at: null,
                    contacts: res.contacts,
                    mutual_count: res.mutual,
                    contacts_at: res.capturedAt,
                    chat_count: res.chatCount,
                    chats_at: res.capturedAt,
                  },
                  res.chats,
                  res.capturedAt,
                );
              })
            }
          >
            <RefreshCw className="size-4" /> رفرش یکی بدون آمار ({fmtNum(data?.uncounted ?? 0)})
          </Button>
        }
      />
      <ErrorBox error={error ?? loadError} />

      {!!data?.prefixes?.length && (
        <div className="card mb-4 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold">نشست‌ها بر اساس پیش‌شماره</div>
            {prefix && (
              <button type="button" className="text-xs text-muted hover:text-ink" onClick={() => selectPrefix(prefix)}>
                حذف فیلتر +{prefix === '?' ? 'نامشخص' : prefix}
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {data.prefixes.map((row) => {
              const active = prefix === row.code;
              const label = prefixLabel(row);
              return (
                <button
                  key={row.code}
                  type="button"
                  onClick={() => selectPrefix(row.code)}
                  className={`inline-flex items-center gap-2 rounded-xl px-3 py-2 text-sm transition ${
                    active ? 'bg-brand/20 text-brand ring-1 ring-brand/40' : 'bg-surface-3 text-ink hover:bg-white/10'
                  }`}
                >
                  <span className="font-medium tabular-nums" dir="ltr">
                    {row.code === '?' ? '—' : `+${row.code}`}
                  </span>
                  {label && <span className="text-xs text-muted">{label}</span>}
                  <span className="rounded-lg bg-black/20 px-1.5 py-0.5 text-xs tabular-nums">{fmtNum(row.count)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <form
        className="mb-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setQuery(q.trim());
        }}
      >
        <input className="field max-w-sm" value={q} onChange={(e) => setQ(e.target.value)} placeholder="نام، @username یا شناسه تلگرام" />
        <Button type="submit">جستجو</Button>
        <Button
          type="button"
          variant={aged ? 'primary' : 'soft'}
          onClick={() => {
            setPage(1);
            setAged((on) => !on);
          }}
        >
          <Clock className="size-4" /> تأییدِ ۲۴ ساعت و بیشتر ({fmtNum(data?.agedCount ?? 0)})
        </Button>
      </form>
      {isLoading ? (
        <Spinner />
      ) : loadError ? null : !data?.items.length ? (
        <Empty icon={<MessagesSquare className="size-6" />} title="نشستی پیدا نشد" hint="فقط کاربرهایی که به اکانت تلگرام لاگین کرده‌اند این‌جا هستند." />
      ) : (
        <div className="card divide-y divide-line/60">
          {data.items.map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/users/${row.id}`} className="font-medium hover:underline">
                    {row.name || 'بدون نام'}
                  </Link>
                  {row.tg_username && (
                    <span className="text-xs text-faint" dir="ltr">
                      @{row.tg_username}
                    </span>
                  )}
                  {row.verified_phone && (
                    <span className="text-xs text-muted" dir="ltr">
                      +{row.verified_phone.replace(/\D/g, '')}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted">
                  <span>دوطرفه: {row.mutual_count == null ? '—' : fmtNum(row.mutual_count)}</span>
                  <span>مخاطب: {row.contacts == null ? '—' : fmtNum(row.contacts)}</span>
                  <span>چت: {row.chat_count == null ? '—' : fmtNum(row.chat_count)}</span>
                  {row.verified_at && <span>تأیید: {fmtAgo(row.verified_at)}</span>}
                  {row.contacts_at && <span>آمار: {fmtDateTime(row.contacts_at)}</span>}
                </div>
              </div>
              <Button
                size="sm"
                loading={busy === `chats:${row.id}`}
                onClick={() =>
                  run(`chats:${row.id}`, async () => {
                    if (row.chats_at) {
                      try {
                        const stored = await api.get<{ items: ChatRow[]; capturedAt: string | null }>(`admin/v1/tg-sessions/${row.id}/chats`);
                        if (stored.capturedAt) {
                          showChats(row, stored.items ?? [], stored.capturedAt);
                          return;
                        }
                      } catch {
                        /* Live refresh below. */
                      }
                    }
                    const live = await api.post<{ items: ChatRow[]; capturedAt: string }>(`admin/v1/tg-sessions/${row.id}/chats/refresh`);
                    showChats(row, live.items ?? [], live.capturedAt);
                  })
                }
              >
                <MessagesSquare className="size-4" /> چت‌ها
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={busy === `refresh:${row.id}`}
                onClick={() =>
                  run(`refresh:${row.id}`, async () => {
                    const res = await api.post<RefreshResult>(`admin/v1/tg-sessions/${row.id}/refresh`);
                    showChats(row, res.chats, res.capturedAt);
                  })
                }
              >
                <RefreshCw className="size-4" /> رفرش
              </Button>
            </div>
          ))}
        </div>
      )}
      {data && <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />}
      <Modal open={!!open} onClose={() => setOpen(null)} title={`چت‌های ${open?.name || 'کاربر'}`} wide>
        <div className="mb-3 text-xs text-muted">{chatsAt ? `آخرین دریافت: ${fmtDateTime(chatsAt)}` : 'هنوز چتی گرفته نشده. رفرش را بزنید.'}</div>
        {!chats?.length ? (
          <div className="py-8 text-center text-sm text-muted">چتی ذخیره نشده است</div>
        ) : (
          <div className="max-h-[28rem] divide-y divide-line/60 overflow-y-auto">
            {chats.map((chat) => (
              <div key={chat.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{chat.title}</span>
                  <Badge tone={KIND_TONE[chat.kind]}>{KIND_LABEL[chat.kind]}</Badge>
                  {chat.unread > 0 && <Badge tone="warn">{fmtNum(chat.unread)} نخوانده</Badge>}
                  {chat.username && (
                    <span className="text-xs text-faint" dir="ltr">
                      @{chat.username}
                    </span>
                  )}
                </div>
                {chat.preview && <p className="mt-1 line-clamp-2 text-sm text-muted">{chat.preview}</p>}
                {chat.lastAt && <div className="mt-1 text-xs text-faint">{fmtDateTime(chat.lastAt)}</div>}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
