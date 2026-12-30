/* Purchases after a count, spreadsheet files, import limits. */
import { expect, it } from 'vitest';
import type { BoDeps } from '../../../src/backoffice/deps';
import { toCsv } from '../../../src/backoffice/services/exportData';
import { loadExportData } from '../../../src/backoffice/services/exportData';
import { parseCsv, parseImportFile } from '../../../src/backoffice/services/itemImport';
import { applyMemberImport, listMembers, membersToCsv, planMemberImport, saveMember } from '../../../src/backoffice/services/members';
import { pgliteGateway } from '../../backoffice/pgliteGateway';
import { saleAction } from '../fixtures';
import { bo, errorOf, randomUUID, rows, world } from './s6-kit';
import { sell } from './s6-res';

const w = world();
const deps = (userId: string): BoDeps => ({ gw: pgliteGateway(w.db, { userId }), now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 });
const bytes = (s: string) => new TextEncoder().encode(s);

it('goods received after a count are added once, with no alert', async () => {
  const sup = await bo(w, 'bo_supplier_save', { name: 'Mill' });
  const t = await bo(w, 'bo_stocktake_save', { request_id: 'st', outlet_id: w.A });
  const [sl] = await rows(w, `select id from stock_take_lines where stocktake_id = $1 and variant_id = 'v1'`, [t.id]);
  await bo(w, 'bo_stocktake_count', { id: t.id, lines: [{ line_id: sl!.id, counted_qty: 0 }] });
  const po = await bo(w, 'bo_po_save', { request_id: 'po', supplier_id: sup.id, outlet_id: w.A, reference: '', remark: '', lines: [{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }] });
  await bo(w, 'bo_po_transition', { id: po.id, action: 'send' });
  const [l] = await rows(w, `select id from purchase_order_lines where po_id = $1`, [po.id]);
  for (let i = 0; i < 2; i++) await bo(w, 'bo_po_receive', { po_id: po.id, request_id: 'r1', lines: [{ po_line_id: l!.id, qty: 4 }] });
  expect((await rows(w, `select sum(qty)::int n from stock_movements where variant_id = 'v1' and outlet_id = $1`, [w.A]))[0]!.n).toBe(4);
  expect(await rows(w, `select detail from owner_flags`)).toEqual([]);
});

it('no text from a sale or a member becomes a formula in a spreadsheet', async () => {
  const d = deps(w.owner);
  const evil = ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '=HYPERLINK("http://x","y")'];
  await sell(w, saleAction('s1'));
  await w.db.query(`update sale_lines set item_name = $1, variant_name = $2 where sale_id = 's1'`, [evil[0], evil[3]]).catch(() => undefined);
  const x = await loadExportData(d, { from: '2020-01-01', to: '2030-01-01' });
  const cols = Object.keys(x.lines[0]!).map((key) => ({ key, header: key }));
  const all = [toCsv([...x.lines, ...evil.map((item) => ({ item }))], cols)];
  let i = 0;
  for (const e of evil) await saveMember(d, { phone: `01234567${10 + i++}`, name: e.trim(), notes: e, email: '' });
  all.push(membersToCsv(await listMembers(d), []));
  for (const csv of all) for (const cell of parseCsv(csv).rows.flat()) if (!/^-?\d+(\.\d+)?$/.test(cell)) expect(cell.replace(/^\uFEFF/, '')).not.toMatch(/^[=+\-@\t\r]/);
});

it('members exported and imported back are unchanged', async () => {
  const d = deps(w.owner);
  await saveMember(d, { phone: '0123456789', name: 'Aisyah', notes: '-no peanuts', birthday: '1990-05-31', email: 'a@x.test', marketingConsent: true });
  const before = await listMembers(d);
  const csv = membersToCsv(before, []);
  const own = parseCsv(csv).rows.map((r) => r.slice(0, 6)); // the columns the import takes
  const plan = planMemberImport(own.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\r\n'), before);
  console.log('c3-52 whole file', (() => { try { return planMemberImport(csv, before).ok; } catch (e) { return String(e); } })());
  await applyMemberImport(d, plan);
  console.log('c3-52', plan.rows[0]!.action, JSON.stringify(before[0]!.notes), JSON.stringify((await listMembers(d))[0]!.notes));
  expect((await listMembers(d))[0]!.notes).toBe('-no peanuts');
});

it('a member file has the same size limits as an item file', async () => {
  const big = (head: string, row: (i: number) => string) => [head, ...Array.from({ length: 5001 }, (_, i) => row(i))].join('\r\n');
  expect(await errorOf(parseImportFile({ name: 'a.csv', bytes: bytes(big('sku,category,item,variant,price', (i) => `S${i},C,I${i},V,1`)) }))).not.toMatch(/^ANSWERED/);
  const r = await errorOf((async () => planMemberImport(big('phone,name', (i) => `012${String(3000000 + i)},N${i}`), []).rows.length)());
  console.log('c3-53', r);
  expect(r).not.toMatch(/^ANSWERED/);
});
