import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach } from 'vitest';

const SUPABASE_DIR = join(import.meta.dirname, '..', '..', 'supabase');

export interface BootOptions {
  /**
   * Before the migrations, apply default grants like real Supabase's (all on tables, sequences
   * and functions to the API roles), so tests can check the migrations revoke them.
   */
  supabaseDefaults?: boolean;
  /** Run the migrations and stop: no test shop, no harness flag (a brand-new install). */
  emptyDatabase?: boolean;
}

/** The shop every plain test runs in (see ensureDefaultShop). */
export const DEFAULT_SHOP = '00000000-0000-4000-8000-000000000001';

/**
 * Makes DEFAULT_SHOP and names it the session's app.default_shop, which the server uses for rows written
 * with no JWT (the superuser seeding in tests). Callers that act through `as()` get their own shop from
 * shop_members / app_users instead, exactly like production.
 */
export async function ensureDefaultShop(db: PGlite): Promise<void> {
  await db.query(`insert into shops (id, name, slug, trial_ends_at) values ($1, 'Test shop', 'test-shop', now() + interval '14 days') on conflict do nothing`, [DEFAULT_SHOP]);
  await db.query(`select set_config('app.default_shop', $1, false)`, [DEFAULT_SHOP]);
  await allowDefaultShop(db);
  await forgetSeededPaymentTypes(db);
}

/**
 * A new shop gets its four payment types (and their change_log rows) from a trigger. Plain tests count change_log rows and
 * seq values from the rows they write themselves, so the seed's log rows are dropped here; the payment-type tests read the
 * table, not the log.
 */
export async function forgetSeededPaymentTypes(db: PGlite): Promise<void> {
  await db.query(`delete from change_log where table_name = 'payment_types'`);
}

/**
 * The session flag that lets the stamp trigger use app.default_shop for superuser inserts with no shop_id.
 * Only this harness sets it (never a migration or production code), and the server honours it only for postgres.
 */
export async function allowDefaultShop(db: PGlite): Promise<void> {
  await db.query(`select set_config('app.allow_default_shop', 'on', false)`);
  // Lets tests make shops with plain create_shop; shop-terms.test.ts turns it off.
  await db.query(`select set_config('app.test_no_terms', 'on', false)`);
}

/** Makes another shop (plain insert as the superuser); returns its id. */
export async function addShop(db: PGlite, name = 'Other shop'): Promise<string> {
  const id = randomUUID();
  await db.query(`insert into shops (id, name, slug, trial_ends_at) values ($1, $2, $3, now() + interval '14 days')`, [id, name, `s-${id.slice(0, 8)}`]);
  await forgetSeededPaymentTypes(db);
  return id;
}

/** A fresh in-memory server: the auth shim, then every migration in file-name order. */
export async function bootServer(opts: BootOptions = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(readFileSync(join(SUPABASE_DIR, 'tests', 'auth_shim.sql'), 'utf8'));
  if (opts.supabaseDefaults) {
    await db.exec(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  }
  const dir = join(SUPABASE_DIR, 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) await db.exec(readFileSync(join(dir, f), 'utf8'));
  if (!opts.emptyDatabase) await ensureDefaultShop(db);
  return db;
}

/** Inserts a plain auth user (no shop, no tablet) as the superuser; returns the user's uuid. */
export async function addAuthUser(db: PGlite, email?: string): Promise<string> {
  const id = randomUUID();
  await db.query('insert into auth.users (id, email) values ($1, $2)', [id, email ?? `${id}@test.local`]);
  return id;
}

/**
 * Inserts an auth user as the superuser and makes it an owner (a shop_members row) or a bound tablet
 * (an app_users row) of `shopId` (default: the test shop); returns the user's uuid.
 */
export async function addUser(
  db: PGlite,
  role: 'owner' | 'manager' | 'staff' | 'device',
  deviceId?: string,
  shopId: string = DEFAULT_SHOP,
): Promise<string> {
  const id = randomUUID();
  await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${id}@test.local`]);
  if (role === 'device') {
    await db.query('insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, $3, $4)', [
      shopId,
      id,
      'device',
      deviceId ?? null,
    ]);
  } else {
    await db.query('insert into shop_members (shop_id, user_id, role) values ($1, $2, $3)', [shopId, id, role]);
  }
  return id;
}

/**
 * Runs fn in one transaction as an API caller: role authenticated with the JWT subject set to
 * userId, or role anon when userId is null. Both settings are transaction-local, so they end
 * with the transaction (commit or rollback) and later superuser calls are unaffected.
 */
export async function as<T>(
  db: PGlite,
  userId: string | null,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec(userId === null ? 'set local role anon' : 'set local role authenticated');
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId ?? '']);
    const result = await fn(tx);
    await tx.exec('reset role');
    return result;
  });
}

/**
 * Empties every table in public and auth and restarts every sequence, leaving the schema (and
 * any grants) as the migrations made it. The migrations insert no rows, so this is a fresh server.
 */
export async function resetServer(db: PGlite): Promise<void> {
  const tables = await db.query<{ t: string }>(
    `select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('public', 'auth')`,
  );
  if (tables.rows.length > 0) {
    await db.exec(`truncate ${tables.rows.map((r) => r.t).join(', ')} restart identity cascade`);
  }
  // Rate-limit counters live in the app schema; a fresh test starts with none.
  await db.exec(`do $$ begin if to_regclass('app.rate_counters') is not null then delete from app.rate_counters; end if; end $$`);
  const seqs = await db.query<{ s: string }>(
    `select format('%I.%I', schemaname, sequencename) as s from pg_sequences where schemaname in ('public', 'auth')`,
  );
  for (const { s } of seqs.rows) await db.exec(`alter sequence ${s} restart`);
  // After the restart: making the shop seeds its default roles, which write the change log.
  await ensureDefaultShop(db);
}

/**
 * One server for the enclosing file or describe block: booted once, emptied before each test,
 * closed at the end. Booting a PGlite per test made loaded full runs fail to initialise WASM.
 * Returns a getter, valid inside tests and later-registered hooks.
 */
export function sharedServer(opts: BootOptions = {}): () => PGlite {
  let db: PGlite | null = null;
  beforeAll(async () => {
    db = await bootServer(opts);
  }, 60_000);
  beforeEach(async () => {
    await resetServer(db!);
  });
  afterAll(async () => {
    await db?.close();
    db = null;
  });
  return () => {
    if (!db) throw new Error('sharedServer used outside its tests');
    return db;
  };
}
