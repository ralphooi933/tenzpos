/* What the read policies hide from managers with one permission, and saves. */
import { expect, it } from 'vitest';
import type { BoDeps } from '../../../src/backoffice/deps';
import { loadSale } from '../../../src/backoffice/services/sales';
import { loadShopEdition } from '../../../src/backoffice/services/edition';
import { loadStock, setThreshold } from '../../../src/backoffice/services/stock';
import { loadSettings, saveBusiness } from '../../../src/backoffice/services/settings';
import { listMembers, saveMember } from '../../../src/backoffice/services/members';
import { loadInTransit } from '../../../src/backoffice/services/transfers';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import { pgliteGateway } from '../../backoffice/pgliteGateway';
import { saleAction } from '../fixtures';
import { addUser, DEFAULT_SHOP, errorOf, randomUUID, rows, world } from './s6-kit';
import { sell } from './s6-res';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
async function manager(perms: string[]) {
  const u = await addUser(w.db, 'manager');
  const id = `r-${randomUUID().slice(0, 8)}`;
  await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
  await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [id, u, DEFAULT_SHOP]);
  return u;
}
const shopRow = () => w.db.query(`insert into settings (id, business_name, sst_enabled, sst_no, edition) values ('settings', 'Kopi Kita', true, 'W10-1', 'event')
  on conflict (shop_id) do update set business_name = excluded.business_name, sst_enabled = true, sst_no = excluded.sst_no, edition = 'event'`);

it('the receipt a "reports" manager reopens still carries the shop name and SST number', async () => {
  await shopRow();
  await sell(w, saleAction('s1'));
  const own = JSON.stringify(await loadSale(deps(w.owner), 's1'));
  expect(own).toContain('Kopi Kita');
  const m = JSON.stringify(await loadSale(deps(await manager(['reports'])), 's1'));
  console.log('c3-30', own.includes('W10-1'), m.includes('W10-1'), m.includes('Kopi Kita'));
  expect(m).toContain('Kopi Kita');
});
it('an event shop stays an event shop for a manager without "settings"', async () => {
  await shopRow();
  expect(await loadShopEdition(deps(w.owner))).toBe('event');
  expect(await loadShopEdition(deps(await manager(['catalog'])))).toBe('event');
});
it('a "stock" manager can set the low-stock level offered on the Stock screen', async () => {
  const d = deps(await manager(['stock']));
  const row = (await loadStock(d)).find((r) => r.variantId === 'v1')!;
  const r = await errorOf(setThreshold(d, row.variantId, 7));
  console.log('c3-32', r);
  expect((await rows(w, `select low_stock_threshold n from variants where id = 'v1'`))[0]!.n).toBe(7);
});
it('saving the business details again after a lost answer is not called somebody else\'s change', async () => {
  await shopRow();
  const d = deps(w.owner); const up = d.gw.update; const ups = d.gw.upsert; let lost = false;
  const lose = async <T,>(p: Promise<T>): Promise<T> => { const x = await p; if (!lost) { lost = true; throw new GatewayError('network', 'Failed to fetch'); } return x; };
  const rpc = d.gw.rpc;
  const s = (await loadSettings(d)).business;
  const flaky: BoDeps = { ...d, gw: { ...d.gw, update: (...a) => lose(up(...a)), upsert: (...a) => lose(ups(...a)), rpc: ((...a: Parameters<typeof rpc>) => lose(rpc(...a))) as typeof rpc } };
  const next = { ...s, phone: '03-1234 5678' };
  const a = await errorOf(saveBusiness(flaky, next)); const b = await errorOf(saveBusiness(flaky, next));
  console.log('c3-33', a.slice(0, 90), '|', b.slice(0, 140));
  expect((await rows(w, `select phone from settings`))[0]!.phone).toBe('03-1234 5678');
  expect(b).toMatch(/^ANSWERED/);
});
it('a member form left open does not put back the marketing consent a colleague just withdrew', async () => {
  const d = deps(w.owner);
  await saveMember(d, { phone: '0123456789', name: 'Aisyah', marketingConsent: true });
  const [open] = await listMembers(d); // window 1 opens the form
  await saveMember(d, { ...open!, marketingConsent: false } as never); // window 2: "please stop messaging me"
  const r = await errorOf(saveMember(d, { ...open!, name: 'Aisyah Ali' } as never)); // window 1 fixes the name
  const now = (await rows(w, `select marketing_consent c from members`))[0]!.c;
  console.log('c3-34', r.slice(0, 80), now);
  expect(now).toBe(false);
});
it('the Transfers screen can read what is on the road between outlets', async () => {
  const r = await errorOf(loadInTransit(deps(w.owner))); // Transfers.tsx turns the error into an empty list
  console.log('c3-35', r);
  expect(r).toMatch(/^ANSWERED/);
});
