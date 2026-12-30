import type { TableRound } from './screens/Tables';

/*
 * The table round being typed, kept as the counter's cart is, so it is still there after the till locks. Its cart is kept by
 * useCart under ROUND_CART_KEY.
 */
const ROUND_KEY = 'tableRound';
export const ROUND_CART_KEY = 'tableRoundCart';
const NOTES_KEY = 'tableRoundNotes';

export interface KeptRound extends TableRound {
  /** The order the round was for was paid or closed while it was being typed: sending opens a new one. */
  closed?: boolean;
}

function read(key: string): unknown {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked or full: the round just won't survive a lock.
  }
}

export function readRound(): KeptRound | null {
  const r = read(ROUND_KEY) as Partial<KeptRound> | null;
  return r && typeof r.tableId === 'string' && typeof r.tableName === 'string' && (r.orderId === null || typeof r.orderId === 'string')
    ? (r as KeptRound)
    : null;
}

export const keepRound = (r: KeptRound): void => write(ROUND_KEY, r);

export function dropRound(): void {
  try {
    for (const k of [ROUND_KEY, ROUND_CART_KEY, NOTES_KEY]) sessionStorage.removeItem(k);
  } catch {
    // Nothing was kept either.
  }
}

export function readRoundNotes(): Record<string, string> {
  const n = read(NOTES_KEY);
  return n !== null && typeof n === 'object' ? (n as Record<string, string>) : {};
}

export const keepRoundNotes = (notes: Record<string, string>): void => write(NOTES_KEY, notes);
