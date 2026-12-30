import type { Deps } from './deps';

/*
 * The approval keys of managers whose PIN was just entered on this tablet. Memory only (never stored): the key signs the
 * action that the approval was for, when it is queued a moment later, and is forgotten after a few minutes or a reload.
 * An action queued without a key is sent without a proof; the server then flags a sale and refuses other actions.
 */
const KEEP_MS = 10 * 60_000;
const keys = new Map<string, { key: Uint8Array; at: number }>();
/** The keys of the people who signed in: each signs only that person's own discounts, for as long as the app runs. */
const own = new Map<string, { key: Uint8Array; at: number }>();

export function rememberOwnKey(deps: Deps, staffId: string, key: Uint8Array): void {
  own.set(staffId, { key, at: deps.now().getTime() });
  // An approval key still held from before a PIN change would be used ahead of this one (ownKeyFor).
  if (keys.has(staffId)) rememberApprovalKey(deps, staffId, key);
}

/** The seller's own key: from their sign-in, or an approval they gave themselves. */
export function ownKeyFor(deps: Deps, staffId: string): { key: Uint8Array; at: number } | null {
  return approvalKeyFor(deps, staffId) ?? own.get(staffId) ?? null;
}

export function rememberApprovalKey(deps: Deps, staffId: string, key: Uint8Array): void {
  if (keys.get(staffId)?.at === Infinity) return; // a test key stands
  keys.set(staffId, { key, at: deps.now().getTime() });
}

/** Tests only: a key that never expires, standing in for a PIN entered earlier. */
export function rememberApprovalKeyForTests(staffId: string, key: Uint8Array): void {
  keys.set(staffId, { key, at: Infinity });
}

export function approvalKeyFor(deps: Deps, staffId: string): { key: Uint8Array; at: number } | null {
  const k = keys.get(staffId);
  if (!k) return null;
  if (deps.now().getTime() - k.at > KEEP_MS) {
    keys.delete(staffId);
    return null;
  }
  return k;
}

/*
 * The shop and device id this tablet signs for. Read from the database when a PIN is entered (async), then used when the
 * action is queued (inside a transaction, where nothing async is allowed). Tests set it by hand.
 */
const scopes = new WeakMap<object, { shopId: string; deviceId: string }>();

export async function rememberApprovalScope(deps: Deps): Promise<void> {
  const shopId = (await deps.db.meta.get('shopId'))?.value;
  const deviceId = (await deps.db.settings.get('settings'))?.deviceId;
  if (typeof shopId === 'string' && shopId !== '' && typeof deviceId === 'string' && deviceId !== '') scopes.set(deps.db, { shopId, deviceId });
}

export function setApprovalScopeForTests(deps: Deps, shopId: string, deviceId: string): void {
  scopes.set(deps.db, { shopId, deviceId });
}

export function approvalScopeFor(deps: Deps): { shopId: string; deviceId: string } | null {
  return scopes.get(deps.db) ?? null;
}
