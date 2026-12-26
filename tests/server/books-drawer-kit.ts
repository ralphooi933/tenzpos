import { shiftAction, cashAction } from './fixtures';
import { ago, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, unbalanced, write, type BooksShop, type Json } from './books-kit';
import { bal, calls } from './books-refix-kit';
import { sharedServer } from './harness';
export { ago, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, unbalanced, write, shiftAction, cashAction, bal, type BooksShop, type Json };

// Shared by the drawer tests: tills that push real shifts, and the books' answers.
export const rid = () => ({ request_id: randomUUID() });
/** `days` ago at an hour of the Malaysian day. */
export const at = (days: number, hour = 12) => new Date(Date.parse(`${dayOf(days)}T00:00:00Z`) + (hour - 8) * 3_600_000).toISOString();

export function setup() {
  const server = sharedServer({ supabaseDefaults: true });
  let s!: BooksShop;
  const c = calls(() => s);
  const user = (dev: string) => (dev === 'T2' ? s.t2 : s.t1);
  const kit = {
    get s() { return s; },
    ...c,
    async begin(noShift = true) { s = await booksShop(server()); if (noShift) await kit.replica('delete from shifts'); return s; },
    /** The second tablet's drawer is in a second outlet: an outlet has one open shift at a time, so one drawer. */
    async twoOutlets() {
      await s.db.query(`insert into outlets (shop_id, name, code, created_at) values ($1, 'Two', 'TWO', '2000-01-01')`, [DEFAULT_SHOP]);
      await kit.replica(`delete from device_outlet_assignments where device_id = 'T2'; insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
        select shop_id, 'T2', id, 'epoch', 'epoch' from outlets where code = 'TWO'`);
    },
    replica: (sql: string) => s.db.exec(`set session_replication_role = replica; ${sql}; set session_replication_role = origin`),
    shift: (id: string, dev: 'T1' | 'T2', open: string, float: number, close: string | null, expected: number | null, counted: number | null, base?: number) =>
      push(s.db, user(dev), 'sync_push_shift', shiftAction({ id, device_id: dev, opened_at: open, opened_by: 'stf1', opening_float_sen: float, closed_at: close,
        closed_by: close ? 'stf1' : null, counted_cash_sen: counted, expected_cash_sen: expected, edited_by: base !== undefined ? 'own1' : null }, base)),
    cash: (id: string, shift: string, dev: 'T1' | 'T2', kind: 'cash_in' | 'cash_out', sen: number, when: string) =>
      push(s.db, user(dev), 'sync_push_cash', cashAction(id, { kind, sen, shift_id: shift, device_id: dev, created_at: when })),
    expense: (o: Json = {}, u?: string) => c.money({ op: 'expense_add', ...rid(), date: dayOf(1), amount_sen: 3000, category: 'supplies', paid_from: 'drawer', ...o }, u),
    move: (o: Json, u?: string) => c.money({ op: 'move_add', ...rid(), date: dayOf(1), amount_sen: 5000, ...o }, u),
    customer: async () => (await c.ar({ op: 'customer_save', ...rid(), name: 'Maju', terms_days: 30 })).id as string,
    drawer: () => c.look({ op: 'drawer' }),
    items: async () => (await c.look({ op: 'drawer' })).items.map((i: any) => [i.kind, i.id, i.sen, i.openSen]),
    async books(...keys: string[]) {
      const failed = await postAll(s);
      if (failed) throw new Error(JSON.stringify(await q(s, 'select * from books_errors')));
      const bad = await unbalanced(s);
      if (bad.length) throw new Error('unbalanced');
      const n = await q(s, 'select count(*)::int as n from journal_entries');
      await postAll(s);
      const m = await q(s, 'select count(*)::int as n from journal_entries');
      if (n[0].n !== m[0].n) throw new Error('posting again added entries');
      return bal(s, ...keys);
    },
  };
  return kit;
}
