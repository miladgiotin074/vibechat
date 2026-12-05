import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CALLING_CODES } from '../../lib/callingCodes.js';
import { sql } from '../../lib/db.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { countByCallingCode } from '../../lib/phonePrefix.js';
import { normalizeText } from '../../lib/text.js';
import { parse, zUuid } from '../../lib/validate.js';
import { clientAbortSignal, nextUncountedSessionUser, readChatSnapshot, refreshAccountSnapshot, saveChatSnapshot, withStoredClient } from '../verification/accountSnapshot.js';
import { loadTelegramChats } from '../verification/telegram.js';
import { allow, audit, paging, requireAdmin } from './guard.js';

const sessionBase = sql`
  u.telegram_mtproto_session IS NOT NULL
  AND length(trim(u.telegram_mtproto_session)) > 0
  AND u.deleted_at IS NULL
  AND u.status NOT IN ('deleted', 'banned')`;

/** Sessions list hides accounts an admin has already reviewed. Direct reads from the user page stay. */
const sessionWhere = sql`${sessionBase} AND u.session_reviewed_at IS NULL`;

/** Account verification happened at least 24 hours ago. */
const agedWhere = sql`AND u.verified_at IS NOT NULL AND u.verified_at <= now() - interval '24 hours'`;

const PREFIX_CODES = new Set<string>(CALLING_CODES);

/** Digits start with this calling code, and not with any longer known code that shares the same start. */
function prefixFilter(prefix: string) {
  const longer = CALLING_CODES.filter((code) => code.length > prefix.length && code.startsWith(prefix));
  const digits = sql`regexp_replace(coalesce(u.verified_phone, ''), '[^0-9]', '', 'g')`;
  let exclude = sql``;
  for (const code of longer) {
    exclude = sql`${exclude} AND ${digits} NOT LIKE ${code + '%'}`;
  }
  return sql`AND ${digits} LIKE ${prefix + '%'} ${exclude}`;
}

function phoneFilterSql(prefix: string | undefined) {
  if (!prefix) return sql``;
  if (prefix === '?') {
    return sql`AND (u.verified_phone IS NULL OR length(regexp_replace(coalesce(u.verified_phone, ''), '[^0-9]', '', 'g')) = 0)`;
  }
  if (!PREFIX_CODES.has(prefix)) return sql``;
  return prefixFilter(prefix);
}

export async function adminTgSessionRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  app.get('/admin/v1/tg-sessions', { preHandler: allow('superadmin') }, async (req) => {
    const q = parse(
      z.object({
        q: z.string().max(100).optional(),
        prefix: z
          .string()
          .max(4)
          .refine((v) => v === '?' || /^\d{1,4}$/.test(v))
          .optional(),
        /** Only accounts verified at least 24 hours ago. */
        aged: z.enum(['1', 'true']).optional(),
        page: z.coerce.number().int().optional(),
      }),
      req.query,
    );
    const { limit, offset, page, pageSize } = paging({ page: q.page, pageSize: 25 });
    const term = q.q?.trim() ? normalizeText(q.q.trim()) : null;
    const search = !term
      ? sql``
      : /^\d{5,15}$/.test(term)
        ? sql`AND u.telegram_id = ${term}::bigint`
        : term.startsWith('@')
          ? sql`AND lower(u.tg_username) LIKE ${term.slice(1).toLowerCase() + '%'}`
          : sql`AND (u.name ILIKE ${'%' + term + '%'} OR lower(coalesce(u.tg_username, '')) LIKE ${term.toLowerCase() + '%'})`;
    const phoneFilter = phoneFilterSql(q.prefix);
    const ageFilter = q.aged ? agedWhere : sql``;

    const [items, totals, phones, aged] = await Promise.all([
      sql`
        SELECT u.id, u.name, u.tg_username, u.telegram_id::text AS telegram_id,
               u.verified_phone, u.verified_at,
               s.count AS contacts, s.mutual_count, s.captured_at AS contacts_at,
               c.chat_count, c.captured_at AS chats_at
        FROM users u
        LEFT JOIN tg_contact_snapshots s ON s.user_id = u.id
        LEFT JOIN tg_chat_snapshots c ON c.user_id = u.id
        WHERE ${sessionWhere}
        ${search}
        ${phoneFilter}
        ${ageFilter}
        ORDER BY s.mutual_count DESC NULLS LAST, u.created_at
        LIMIT ${limit} OFFSET ${offset}`,
      sql<{ total: number; uncounted: number }[]>`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE s.user_id IS NULL)::int AS uncounted
        FROM users u
        LEFT JOIN tg_contact_snapshots s ON s.user_id = u.id
        WHERE ${sessionWhere}
        ${search}
        ${phoneFilter}
        ${ageFilter}`,
      sql<{ phone: string | null }[]>`
        SELECT u.verified_phone AS phone FROM users u WHERE ${sessionWhere} ${ageFilter}`,
      sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM users u WHERE ${sessionWhere} ${agedWhere}`,
    ]);

    return {
      items,
      total: totals[0]?.total ?? 0,
      uncounted: totals[0]?.uncounted ?? 0,
      page,
      pageSize,
      prefix: q.prefix ?? null,
      aged: !!q.aged,
      agedCount: aged[0]?.n ?? 0,
      prefixes: countByCallingCode(phones.map((row) => row.phone)),
    };
  });

  app.get('/admin/v1/tg-sessions/:id/chats', { preHandler: allow('support') }, async (req) => {
    const { id } = parse(z.object({ id: zUuid }), req.params);
    const [user] = await sql<{ id: string }[]>`SELECT id FROM users u WHERE u.id = ${id} AND ${sessionBase}`;
    if (!user) throw notFound('این کاربر نشست تلگرام ندارد');
    try {
      const stored = await readChatSnapshot(id);
      return { items: stored?.chats ?? [], capturedAt: stored?.capturedAt ?? null, chatCount: stored?.chats.length ?? 0 };
    } catch (error) {
      req.log.error(error);
      return { items: [], capturedAt: null, chatCount: 0 };
    }
  });

  app.post(
    '/admin/v1/tg-sessions/:id/chats/refresh',
    { preHandler: allow('support'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req) => {
      const { id } = parse(z.object({ id: zUuid }), req.params);
      const chats = await withStoredClient(id, (client) => loadTelegramChats(client), 'خواندن چت‌ها از تلگرام انجام نشد', clientAbortSignal(req.raw));
      try {
        await saveChatSnapshot(id, chats);
        await audit(req.admin.id, 'tg_session.chats_refresh', 'user', id, { chatCount: chats.length });
      } catch (error) {
        req.log.error(error);
      }
      return { items: chats, capturedAt: new Date().toISOString(), chatCount: chats.length };
    },
  );

  app.post(
    '/admin/v1/tg-sessions/:id/refresh',
    { preHandler: allow('superadmin'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { id } = parse(z.object({ id: zUuid }), req.params);
      const result = await refreshAccountSnapshot(id, clientAbortSignal(req.raw));
      await audit(req.admin.id, 'tg_session.refresh', 'user', id, {
        contacts: result.contacts,
        mutual: result.mutual,
        chatCount: result.chatCount,
      });
      return result;
    },
  );

  app.post(
    '/admin/v1/tg-sessions/refresh-next',
    { preHandler: allow('superadmin'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const id = await nextUncountedSessionUser();
      if (!id) throw badRequest('همهٔ نشست‌ها یک بار شمرده شده‌اند');
      const result = await refreshAccountSnapshot(id, clientAbortSignal(req.raw));
      await audit(req.admin.id, 'tg_session.refresh', 'user', id, {
        contacts: result.contacts,
        mutual: result.mutual,
        chatCount: result.chatCount,
        next: true,
      });
      return result;
    },
  );
}
