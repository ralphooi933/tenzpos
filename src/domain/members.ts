/*
 * Member phone numbers. A member is found by phone, so every number is stored in one form: +60 and the national
 * number without its leading zero ("+60123456789"). The server checks the same shape.
 */

/** The stored form of a Malaysian phone number, or null when the text is not one. */
export function normalizeMyPhone(input: string): string | null {
  let s = input.trim();
  if (s === '') return null;
  const plus = s.startsWith('+');
  s = s.replace(/[\s\-().]/g, '');
  if (plus) s = s.slice(1);
  if (!/^\d+$/.test(s)) return null;
  let national: string;
  if (s.startsWith('60')) national = s.slice(2);
  else if (s.startsWith('0')) national = s.slice(1);
  else if (!plus) national = s; // "123456789": a number typed without its leading zero
  else return null; // another country code
  // Mobile numbers are 9 or 10 digits after the 0 (1x-xxx xxxx, 11-xxxx xxxx); landlines 8 or 9.
  return /^[1-9]\d{7,9}$/.test(national) ? `+60${national}` : null;
}

/** "012-345 6789" style text for people to read. */
export function formatMyPhone(stored: string): string {
  if (!/^\+60\d+$/.test(stored)) return stored;
  const n = stored.slice(3);
  const local = `0${n}`;
  return local.length >= 10 ? `${local.slice(0, 3)}-${local.slice(3, 6)} ${local.slice(6)}` : `${local.slice(0, 2)}-${local.slice(2)}`;
}

/** +60123456789 -> 012-***-6789: what a counter shows of a member's number (the server's phone_mask is the twin). */
export function maskMyPhone(stored: string): string {
  if (!/^\+60\d{9,11}$/.test(stored)) return '***';
  return `0${stored.slice(3, 5)}-***-${stored.slice(-4)}`;
}

/** A real calendar date written YYYY-MM-DD (not 2026-02-31). */
export function isValidDateISO(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** The ways a store-credit top-up may be paid (the server's app.valid_payment_method is the twin). */
export function validTopUpMethod(method: string | null | undefined): boolean {
  return method === 'cash' || method === 'duitnow' || method === 'tng' || method === 'card';
}
