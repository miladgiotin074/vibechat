'use client';

import useSWR, { type SWRConfiguration } from 'swr';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/backend/${path.replace(/^\//, '')}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === 'GET' ? 25_000 : 95_000),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError(504, 'سرور دیر جواب داد. کمی بعد دوباره تلاش کنید');
    }
    throw new ApiError(502, 'خطا در ارتباط با سرور');
  }
  if (res.status === 401 && path.startsWith('admin/')) {
    window.location.href = '/login';
    throw new ApiError(401, 'نشست منقضی شده است');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const late = res.status === 502 || res.status === 504 || res.status === 524;
    throw new ApiError(res.status, data?.message ?? (late ? 'سرور دیر جواب داد. کمی بعد دوباره تلاش کنید' : 'خطا در ارتباط با سرور'), data?.code);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

/** SWR over the admin API: `useApi<T>('admin/v1/users?page=2')`. Pass null to skip. */
export function useApi<T>(path: string | null, config?: SWRConfiguration<T>) {
  return useSWR<T>(path, (p: string) => api.get<T>(p), { revalidateOnFocus: false, ...config });
}

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}
