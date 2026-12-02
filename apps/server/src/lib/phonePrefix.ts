import { CALLING_CODE_NAME, CALLING_CODES } from './callingCodes.js';

export function digitsOnlyPhone(phone: string | null | undefined) {
  return (phone ?? '').replace(/\D/g, '');
}

/** Longest matching calling code, or null when empty / unrecognized. */
export function matchCallingCode(phone: string | null | undefined): string | null {
  const digits = digitsOnlyPhone(phone);
  if (!digits) return null;
  return CALLING_CODES.find((code) => digits.startsWith(code)) ?? null;
}

export function callingCodeName(code: string) {
  return CALLING_CODE_NAME[code] ?? null;
}

/** Count sessions by calling-code prefix. `?` = missing or unrecognized number. */
export function countByCallingCode(phones: (string | null | undefined)[]) {
  const counts = new Map<string, number>();
  let unknown = 0;
  for (const phone of phones) {
    const code = matchCallingCode(phone);
    if (!code) {
      unknown += 1;
      continue;
    }
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const prefixes = [...counts.entries()]
    .map(([code, count]) => ({ code, count, name: callingCodeName(code) }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  if (unknown) prefixes.push({ code: '?', count: unknown, name: null });
  return prefixes;
}
