// The one door to the server. Services and screens depend on this interface only, so tests can
// run them over PGlite (tests/backoffice/pgliteGateway.ts) and production over supabase-js.

export type Row = Record<string, unknown>;

export interface Filter {
  col: string;
  op: 'eq' | 'neq' | 'in' | 'gte' | 'lt' | 'ilike' | 'is_null' | 'not_null';
  value?: unknown;
}

export interface SelectOpts {
  filters?: Filter[];
  order?: Array<{ col: string; desc?: boolean }>;
  limit?: number;
  offset?: number;
}

/** The header that says which shop is on screen; the server refuses it when that is no longer the active shop. */
export const SHOP_HEADER = 'x-shop-id';
export const SHOP_CHANGED = 'You switched to another shop in another window. Reload this page.';
/** Calls about the user's own account: they work whichever shop is on screen, so they are sent without it. */
export const NO_SHOP_RPCS = new Set([
  'bo_whoami', 'set_active_shop', 'my_invites', 'accept_invite', 'decline_invite', 'create_shop', 'create_shop_accepting', 'claim_first_owner',
]);

export interface ShopScope {
  id(): string | null;
  set(shopId: string | null): void;
  /** Told when the server refused a call because the shop had changed. Returns the way to stop listening. */
  onChanged(listener: () => void): () => void;
  /** Passes an error through, telling the listeners when it is that refusal. */
  seen<E extends GatewayError>(error: E): E;
}

export function shopScope(): ShopScope {
  let id: string | null = null;
  const listeners = new Set<() => void>();
  return {
    id: () => id,
    set(shopId) {
      id = shopId;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    seen(error) {
      if (error.reason === SHOP_CHANGED) listeners.forEach((l) => l());
      return error;
    },
  };
}

export interface Gateway {
  /** Only the online gateway has one: on a tablet (Solo) there is one shop. */
  shop?: ShopScope;
  select(table: string, opts?: SelectOpts): Promise<Row[]>;
  insert(table: string, rows: Row[]): Promise<Row[]>;
  upsert(table: string, rows: Row[], onConflict: string): Promise<Row[]>;
  update(table: string, patch: Row, filters: Filter[]): Promise<Row[]>;
  remove(table: string, filters: Filter[]): Promise<number>;
  rpc<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** Calls an Edge Function as the signed-in user (the server checks who may call it). */
  invoke<T>(name: string, body: unknown): Promise<T>;
  auth: {
    signIn(email: string, password: string): Promise<void>;
    signOut(): Promise<void>;
    userId(): Promise<string | null>;
    /** The signed-in user's metadata (the landing sign-up saves `shop_name` there). Optional: absent in the demo. */
    metadata?(): Promise<Record<string, unknown> | null>;
    /** Emails a password-reset link that leads back to redirectTo. Optional: absent in the demo. */
    resetPassword?(email: string, redirectTo: string): Promise<void>;
    /** Sets the password of the signed-in user (here: the one a reset link signed in). */
    updatePassword?(password: string): Promise<void>;
    /** True only when Supabase itself said this page was opened from a password-reset link. Optional: absent in tests and demo. */
    recovered?(): Promise<boolean>;
    /** The signed-in user's email address. */
    email?(): Promise<string | null>;
  };
}

export type GatewayErrorKind = 'rejected' | 'constraint' | 'network' | 'auth' | 'other';

/** The request may or may not have been carried out: nothing it might have used may be deleted. */
export const unclearAnswer = (e: unknown): boolean => e instanceof GatewayError && (e.kind === 'network' || e.kind === 'other');

export class GatewayError extends Error {
  kind: GatewayErrorKind;
  /** For `rejected`, the text after "rejected: "; otherwise the server's message. */
  reason: string;
  code?: string;
  constructor(kind: GatewayErrorKind, reason: string, code?: string) {
    super(kind === 'rejected' ? `rejected: ${reason}` : reason);
    this.name = 'GatewayError';
    this.kind = kind;
    this.reason = reason;
    this.code = code;
  }
}

/** PostgREST caps one response at 1000 rows (config.toml max_rows), so lists page by offset. */
export const PAGE_SIZE = 1000;

/** Every matching row, fetched in pages of 1000. Pass an `order` for a stable paging sequence. */
export async function selectAll(
  gw: Gateway,
  table: string,
  opts: Omit<SelectOpts, 'limit' | 'offset'> = {},
): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await gw.select(table, { ...opts, limit: PAGE_SIZE, offset });
    out.push(...page);
    if (page.length < PAGE_SIZE) return out;
  }
}

/** The text a `rejected: ...` server message carries, or null when it is not a business rejection. */
export function rejectedReason(message: string): string | null {
  const m = /^rejected:\s*([\s\S]*)$/.exec(message.trim());
  if (!m) return null;
  const reason = m[1]!.trim();
  return reason === 'shop_changed' ? SHOP_CHANGED : reason;
}

/** Escapes backslash, percent and underscore so user text matches literally inside an ilike pattern. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
