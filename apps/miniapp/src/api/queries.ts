import { QueryClient, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useUi } from '@/store/ui';
import { api } from './client';
import type {
  Card,
  Conversation,
  Me,
  Message,
  Meta,
  NotificationItem,
  GateStatus,
  Summary,
  MyWall,
  WallFilters,
  WallPage,
  WallPost,
} from './types';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false },
    mutations: { retry: 0 },
  },
});

export const keys = {
  me: ['me'] as const,
  meta: ['meta'] as const,
  gate: ['gate'] as const,
  conversations: ['conversations'] as const,
  conversation: (id: string) => ['conversation', id] as const,
  messages: (id: string) => ['messages', id] as const,
  notifications: ['notifications'] as const,
  summary: ['summary'] as const,
  user: (id: string) => ['user', id] as const,
  blocks: ['blocks'] as const,
  wall: ['wall'] as const,
  wallFeed: (f: WallFilters) => ['wall', 'feed', f] as const,
  wallMine: ['wall', 'mine'] as const,
  wallPost: (id: string) => ['wall', 'post', id] as const,
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api.get<Me>('/v1/me'), staleTime: 60_000 });
export const setMe = (me: Me) => queryClient.setQueryData(keys.me, me);
export const getMe = () => queryClient.getQueryData<Me>(keys.me);

export const useMeta = () =>
  useQuery({ queryKey: keys.meta, queryFn: () => api.get<Meta>('/v1/meta'), staleTime: 10 * 60_000 });

/** Channels/groups to join before using the app. Checked on every launch (never cached across them). */
export const fetchGate = () => api.get<GateStatus>('/v1/gate');
export const useGate = (enabled: boolean) => useQuery({ queryKey: keys.gate, queryFn: fetchGate, enabled, staleTime: Infinity, retry: 1 });

export const useSummary = () =>
  useQuery({ queryKey: keys.summary, queryFn: () => api.get<Summary>('/v1/notifications/summary'), refetchInterval: 60_000 });

export interface ConversationPage {
  items: Conversation[];
  nextBefore: string | null;
  archivedCount?: number;
}

type ConversationCache = { pages: ConversationPage[]; pageParams: unknown[] };

/** One page of every conversation already loaded, keeping the cursor for the next older page. */
function packConversations(old: ConversationCache, items: Conversation[]): ConversationCache {
  const last = old.pages[old.pages.length - 1];
  return {
    pages: [{ items, nextBefore: last?.nextBefore ?? null, archivedCount: old.pages[0]?.archivedCount }],
    pageParams: [old.pageParams[0] ?? null],
  };
}

export const useConversations = () =>
  useInfiniteQuery({
    queryKey: keys.conversations,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<ConversationPage>(`/v1/conversations?limit=50${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.nextBefore,
  });

/** Conversations where nobody ever wrote, moved out of the main list after two weeks. */
export const useArchivedConversations = (enabled: boolean) =>
  useInfiniteQuery({
    queryKey: ['conversations', 'archived'] as const,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<ConversationPage>(`/v1/conversations?limit=50&archived=1${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.nextBefore,
    enabled,
  });

export const useConversation = (id: string) =>
  useQuery({ queryKey: keys.conversation(id), queryFn: () => api.get<Conversation>(`/v1/conversations/${id}`) });

export const useMessages = (id: string) =>
  useInfiniteQuery({
    queryKey: keys.messages(id),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<{ items: Message[]; hasMore: boolean }>(`/v1/conversations/${id}/messages?limit=40${pageParam ? `&before=${pageParam}` : ''}`),
    getNextPageParam: (last) => (last.hasMore ? (last.items[last.items.length - 1]?.id ?? null) : null),
    staleTime: 0,
  });

export const useNotifications = () =>
  useQuery({
    queryKey: keys.notifications,
    queryFn: () => api.get<{ items: NotificationItem[]; hasMore: boolean }>('/v1/notifications?limit=50'),
  });

export const useUser = (id: string, initial?: Card) =>
  useQuery({ queryKey: keys.user(id), queryFn: () => api.get<Card>(`/v1/users/${id}`), initialData: initial, staleTime: 60_000, enabled: !!id });

export const useBlocks = () =>
  useQuery({ queryKey: keys.blocks, queryFn: () => api.get<{ items: { id: string; name: string; photo: string | null }[] }>('/v1/blocks') });

/** PATCH /v1/me and friends: the server answers with the full profile, which becomes the cache. */
export function useUpdateMe(path = '/v1/me') {
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch<Me>(path, body),
    onSuccess: (me) => setMe(me),
  });
}

/** Messages are stored newest-first in pages; this adds/replaces one everywhere it should appear. */
export function upsertMessage(matchId: string, msg: Message) {
  queryClient.setQueryData<{ pages: { items: Message[]; hasMore: boolean }[]; pageParams: unknown[] }>(keys.messages(matchId), (old) => {
    if (!old) return old;
    const pages = old.pages.map((p) => ({ ...p, items: [...p.items] }));
    for (const p of pages) {
      const i = p.items.findIndex((m) => m.id === msg.id || (msg.clientId && m.clientId === msg.clientId));
      if (i >= 0) {
        p.items[i] = msg;
        return { ...old, pages };
      }
    }
    if (pages[0]) pages[0].items.unshift(msg);
    return { ...old, pages };
  });
}

/** True when this conversation was already in the loaded list. Unread-chat badge moves with it. */
export function patchConversation(matchId: string, fn: (c: Conversation) => Conversation) {
  const old = queryClient.getQueryData<ConversationCache>(keys.conversations);
  let found = false;
  let unreadDelta = 0;
  if (old) {
    const items = old.pages.flatMap((p) => p.items).map((c) => {
      if (c.id !== matchId) return c;
      found = true;
      const next = fn(c);
      const wasUnread = c.unread > 0 && !c.muted;
      const isUnread = next.unread > 0 && !next.muted;
      if (wasUnread !== isUnread) unreadDelta += isUnread ? 1 : -1;
      return next;
    });
    if (found) {
      items.sort((a, b) => sortTime(b) - sortTime(a));
      queryClient.setQueryData(keys.conversations, packConversations(old, items));
      if (unreadDelta) {
        const badges = useUi.getState().badges;
        useUi.getState().setBadges({ chats: Math.max(0, badges.chats + unreadDelta) });
      }
    }
  }
  queryClient.setQueryData<Conversation>(keys.conversation(matchId), (cached) => (cached ? fn(cached) : cached));
  return found;
}

export function removeConversation(matchId: string) {
  queryClient.setQueryData<ConversationCache>(keys.conversations, (old) => {
    if (!old) return old;
    return packConversations(
      old,
      old.pages.flatMap((p) => p.items).filter((c) => c.id !== matchId),
    );
  });
}

const sortTime = (c: Conversation) => new Date(c.lastMessage?.createdAt ?? c.createdAt).getTime();

// ---- the Wall ----

export function wallParams(f: WallFilters, limit: number, cursor?: string | null) {
  const q = new URLSearchParams({ limit: String(limit) });
  if (f.gender) q.set('gender', f.gender);
  if (cursor) q.set('cursor', cursor);
  return q;
}

export const useWallFeed = (f: WallFilters) =>
  useInfiniteQuery({
    queryKey: keys.wallFeed(f),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<WallPage>(`/v1/wall?${wallParams(f, 15, pageParam)}`),
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 20_000,
  });

export const useMyWall = () =>
  useQuery({ queryKey: keys.wallMine, queryFn: () => api.get<MyWall>('/v1/wall/mine') });

export const useWallPost = (id: string, enabled = true) =>
  useQuery({ queryKey: keys.wallPost(id), queryFn: () => api.get<WallPost>(`/v1/wall/${id}`), enabled });

/** Applies a change to a request wherever it is cached (feed pages, my list, detail). */
export function patchWallPost(id: string, fn: (p: WallPost) => WallPost) {
  queryClient.setQueriesData<{ pages: WallPage[]; pageParams: unknown[] }>({ queryKey: ['wall', 'feed'] }, (old) =>
    old ? { ...old, pages: old.pages.map((pg) => ({ ...pg, items: pg.items.map((p) => (p.id === id ? fn(p) : p)) })) } : old,
  );
  queryClient.setQueryData<MyWall>(keys.wallMine, (old) =>
    old ? { ...old, items: old.items.map((p) => (p.id === id ? fn(p) : p)) } : old,
  );
  queryClient.setQueryData<WallPost>(keys.wallPost(id), (old) => (old ? fn(old) : old));
}
