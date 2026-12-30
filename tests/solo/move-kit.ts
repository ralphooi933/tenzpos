// A populated Solo shop, a server that already has other shops, and the move's link to that server answered by it.
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import type { PGlite } from '@electric-sql/pglite';
import { saveMember } from '../../src/backoffice/services/members';
import { addStaff } from '../../src/backoffice/services/staff';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { topUpCredit } from '../../src/counter/services/members';
import { refundSale, voidSale } from '../../src/counter/services/refunds';
import { completeSale } from '../../src/counter/services/sales';
import { addCashMovement, openShift } from '../../src/counter/services/shift';
import { bindLocal } from '../../src/counter/sync/pull';
import { localRuntime } from '../../src/counter/ui/SyncContext';
import { openSoloDb } from '../../src/solo/database';
import { MoveError, type MoveServer } from '../../src/solo/move/server';
import { officeDeps } from '../../src/solo/officeDeps';
import { addSampleMenu } from '../../src/solo/sample';
import { createSoloShop, type SoloShop } from '../../src/solo/shop';
import { localTransport } from '../../src/solo/transport';
import { setMode } from '../../src/shared/mode';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, as, bootServer } from '../server/harness';

export const PIN = '482913';
export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';

export function setup(): void {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
}

export interface Solo {
  deps: Deps;
  db: PGlite;
  shop: SoloShop;
  /** The on-device store's name, to open it again as after a restart. */
  name: string;
}

let made = 0;

/** A 300,000 byte JPEG as base64. */
export const PHOTO = `/9j/${'A'.repeat(399996)}`;

/** An approved bill of `date` with one photo, straight into the shop's records. */
export async function billWithPhoto(solo: Solo, date: string): Promise<string> {
  const s = solo.shop.shopId;
  const [supplier, bill, photo] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const q = (sql: string, a: unknown[]) => solo.db.query(sql, a);
  await q('insert into suppliers (shop_id, id, name) values ($1, $2, $3)', [s, supplier, `Flour ${supplier.slice(0, 8)}`]);
  await q(`insert into ap_bills (shop_id, id, kind, supplier_id, number, bill_date, total_sen, request_id) values ($1, $2, 'bill', $3, $4, $5, 500, $6)`, [s, bill, supplier, bill.slice(0, 8), date, crypto.randomUUID()]);
  await q(`insert into ap_photos (shop_id, id, ap_bill_id, request_id, page, mime, size_bytes, quality) values ($1, $2, $3, $4, 1, 'image/jpeg', 300000, 'good')`, [s, photo, bill, crypto.randomUUID()]);
  await q('insert into ap_photo_data (shop_id, ap_photo_id, data) values ($1, $2, $3)', [s, photo, PHOTO]);
  await q(`update ap_bills set status = 'approved', photos_at_approval = 1 where shop_id = $1 and id = $2`, [s, bill]);
  return photo;
}

export async function populatedSolo(): Promise<Solo> {
  const name = `move-${++made}`;
  const deps: Deps = { db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 };
  await ensureBlankSettings(deps);
  const db = await openSoloDb({ name });
  const shop = await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: PIN, pinIterations: 1000 });
  const transport = localTransport(db, shop.deviceUserId);
  await bindLocal(deps, transport);
  const sync = localRuntime(deps, transport);
  const flush = async () => {
    for (let i = 0; i < 40; i++) {
      sync.scheduler!.syncNow();
      await new Promise((r) => setTimeout(r, 700));
      await sync.scheduler!.settled();
      if ((await deps.db.outbox.count()) === 0) break;
    }
  };
  const office = officeDeps(db, shop.ownerUserId, new Map());
  await addSampleMenu(office);
  const items = await office.gw.select('items', {});
  await office.gw.update('items', { photo_url: PNG }, [{ col: 'id', op: 'eq', value: items[0]!.id as string }]);
  const logo = await office.uploadLogo!(new Blob([Uint8Array.from(atob(PNG.split(',')[1]!), (c) => c.charCodeAt(0))], { type: 'image/png' }), shop.shopId);
  await db.query('update settings set receipt_logo_url = $2 where shop_id = $1', [shop.shopId, logo]);
  await saveMember(office, { phone: '0123456789', name: 'Mei', email: '', birthday: '' });
  await addStaff(office, { name: 'Ben', pin: '730164', role: 'staff' });
  await flush();

  const owner = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!;
  const coffee = (await deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
  const member = (await deps.db.members.toArray())[0]!;
  await openShift(deps, owner.id, 10_000);
  await topUpCredit(deps, { memberId: member.id, amountSen: 5_000, method: 'cash', staffId: owner.id, requestId: crypto.randomUUID() });
  await addCashMovement(deps, owner.id, 'cash_out', 300, 'Ice', crypto.randomUUID());
  const sell = (qty: number, method: string, memberId?: string) =>
    completeSale(deps, {
      requestId: crypto.randomUUID(),
      staffId: owner.id,
      cart: {
        lines: [{ lineId: crypto.randomUUID(), variantId: coffee.id, qty, manualDiscount: null }],
        cartManualDiscount: null,
        voucherCode: null,
        paymentMethod: method as 'cash',
        ...(memberId ? { memberId } : {}),
      },
      tenderedSen: method === 'cash' ? 10_000 : null,
    });
  const first = await sell(3, 'cash', member.id);
  await sell(2, 'credit', member.id);
  await sell(1, 'duitnow');
  const last = await sell(1, 'cash');
  await refundSale(deps, {
    requestId: crypto.randomUUID(), staffId: owner.id, ownerPin: PIN, saleId: first.sale.id, reason: 'Spilled',
    lines: [{ saleLineId: first.lines[0]!.id, qty: 1, restock: true }],
  });
  await voidSale(deps, { requestId: crypto.randomUUID(), staffId: owner.id, ownerPin: PIN, saleId: last.sale.id });
  await flush();
  sync.scheduler!.stop();
  if ((await deps.db.syncProblems.count()) > 0) throw new Error(JSON.stringify(await deps.db.syncProblems.toArray()));
  return { deps, db, shop, name };
}

/** A server with two other shops already on it. */
export async function otherShopsServer(): Promise<PGlite> {
  const server = await bootServer({ emptyDatabase: true });
  for (const name of ['Neighbour A', 'Neighbour B']) {
    const user = await addAuthUser(server);
    await call(server, user, 'create_shop_accepting', { p_name: name, p_terms_version: TERMS_VERSION });
    await call(server, user, 'claim_first_owner', { p_staff_id: crypto.randomUUID(), p_name: 'Boss', p_pin: { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 } });
  }
  return server;
}

/** Every row of every other shop, as one hash per table. */
export async function snapshot(server: PGlite, not: string[]): Promise<Record<string, string>> {
  const tables = await server.query<{ t: string }>(
    `select format('%I.%I', table_schema, table_name) as t from information_schema.columns
      where table_schema in ('public', 'app') and column_name = 'shop_id' order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { t } of tables.rows) {
    const r = await server.query<{ h: string }>(
      `select coalesce(md5(string_agg(to_jsonb(q)::text, ',' order by to_jsonb(q)::text)), '') as h from ${t} q where q.shop_id is null or not (q.shop_id = any ($1::uuid[]))`,
      [`{${not.join(',')}}`],
    );
    out[t] = r.rows[0]!.h;
  }
  return out;
}

/** A call as one signed-in user (or nobody), the way PostgREST makes it. */
export async function call(server: PGlite, userId: string | null, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const names = Object.keys(args);
  const sql = `select public.${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
  const values = names.map((n) => (typeof args[n] === 'object' && args[n] !== null ? JSON.stringify(args[n]) : args[n]));
  return as(server, userId, async (tx) => (await tx.query<{ r: unknown }>(sql, values)).rows[0]!.r);
}

export interface FakeServer extends MoveServer {
  userId: string;
  uploads: Map<string, Blob>;
  calls: string[];
  /** Return an Error to fail that call, as a lost connection would. */
  fail: ((name: string, n: number) => Error | null) | null;
  /** The server does the work and the answer never arrives. */
  lose: ((name: string) => boolean) | null;
}

export async function fakeServer(server: PGlite): Promise<FakeServer> {
  const userId = await addAuthUser(server);
  const counts = new Map<string, number>();
  const self: FakeServer = {
    userId,
    uploads: new Map(),
    calls: [],
    fail: null,
    lose: null,
    address: { url: 'https://server.test', anonKey: 'anon' },
    async signIn() {},
    async signOut() {
      self.calls.push('signOut');
    },
    async signUp() {
      return true;
    },
    async rpc(name, args) {
      self.calls.push(name);
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      const f = self.fail?.(name, n);
      if (f) throw f;
      // A login made by hand is for a server without the device-pair function (a self-hosted one): the hosted rule
      // that only pairing's logins become tablets does not apply there, so the fake counts it as pairing's.
      if (name === 'bo_provision_device') {
        await server.query(
          `insert into app.device_pairings (shop_id, device_id, kind, created_by, user_id, used_at)
             select p.active_shop_id, 'TEST', 'device', u.id, u.id, now() from auth.users u, public.user_prefs p where u.email = $1 and p.user_id = $2`,
          [(args as { p_email: string }).p_email, userId],
        );
      }
      let answer: unknown;
      try {
        answer = await call(server, userId, name, args);
      } catch (e) {
        throw new MoveError(e instanceof Error ? e.message : String(e));
      }
      if (self.lose?.(name)) throw new MoveError('Cannot reach the server.');
      return answer;
    },
    async upload(path, file) {
      self.uploads.set(path, file);
      return `https://server.test/storage/v1/object/public/product-photos/${path}`;
    },
    async pairCode() {
      throw new MoveError('not here');
    },
  };
  return self;
}
