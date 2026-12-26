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

export interface Gateway {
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
  return m ? m[1]!.trim() : null;
}

/** Escapes backslash, percent and underscore so user text matches literally inside an ilike pattern. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
