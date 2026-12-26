import { describe, expect, it } from 'vitest';
import { buildExportFiles, buildSummary, totalsOf } from '../../../src/backoffice/services/einvoice';
import { toUblDocument } from '../../../src/domain/einvoice';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { addUser, as, DEFAULT_SHOP, errorOf, expected, fx, randomTrade, randomUUID, refundSale, report, rows, rpc, sum, world, prng, type Json, type World } from './s6-kit';

const w = world();
const SUPPLIER = {
  supplier_name: 'Roti Sdn Bhd', tin: 'C1111111111', reg_type: 'BRN', reg_no: '202001000001', msic_code: '10711',
  business_activity: 'Bakery', address1: '1 Jalan Satu', city: 'Ipoh', postcode: '30000', state_code: '08', phone: '+6055550000',
};
const BUYER = {
  name: 'Encik Secretname', tin: 'IG22222222222', id_type: 'NRIC', id_no: '881122334455', email: 'secret@buyer.example',
  phone: '+60177778888', address1: '99 Jalan Rahsia', address2: 'Lorong Sembunyi', city: 'Taiping', postcode: '34567', state_code: '08',
};
const SECRETS = ['Secretname', 'IG22222222222', '881122334455', 'secret@buyer', '60177778888', 'Jalan Rahsia', 'Sembunyi', 'Taiping', '34567'];
const MONTH = '2026-11-01';
const settings = (x: World) => rpc(x, x.owner, 'bo_einvoice_settings_save($1::jsonb)', [JSON.stringify(SUPPLIER)]);
const preview = (x: World, o: string | null = null, m = MONTH, user: string | null = x.owner) => rpc<any>(x, user, 'bo_einvoice_preview($1::date, $2::uuid)', [m, o]);
const doExport = (x: World, again = false, o: string | null = null, m = MONTH, user: string | null = x.owner) => rpc<any>(x, user, 'bo_einvoice_export($1::date, $2::uuid, $3)', [m, o, again]);
const save = (x: World, p: Json, user: string | null = x.owner) => rpc<any>(x, user, 'bo_einvoice_buyer_save($1::jsonb)', [JSON.stringify(p)]);
const sale = async (x: World, id: string, over: Json = {}, buyer?: Json) => {
  const a = fx.saleAction(id, over);
  await fx.push(x.db, x.t1, 'sync_push_sale', buyer ? { ...a, buyer: { ...buyer, device_id: 'T1' } } : a);
  return a;
};

describe('g2 e-invoice amounts', () => {
  for (const seed of [11, 12, 13]) {
    it(`g2-amt seed ${seed}: documents add up to the sales report and the hand model to the sen`, async () => {
      await settings(w);
      const r = prng(seed + 999);
      let withBuyer = 0;
      const m = await randomTrade(w, seed, 30, { onSale: (a, s) => { if (r(4) === 0) { a.buyer = { ...BUYER, device_id: s.dev }; withBuyer++; } } });
      const bad: string[] = [];
      for (const outlet of [null, w.A, w.B]) {
        const p = await preview(w, outlet);
        expect(p.problems).toEqual([]);
        const t = totalsOf(p.documents);
        const e = expected(m, '2026-11-01', '2026-11-30', outlet);
        const got = { net: t.netSen, sc: t.chargeSen, sst: t.sstSen, rounding: t.roundingSen, payable: t.payableSen };
        const want = { net: e.revenueSen, sc: e.serviceChargeSen, sst: e.sstSen, rounding: e.roundingSen, payable: e.netSen };
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${outlet}: ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
        expect(p.report.netSen).toBe(e.netSen);
        for (const d of p.documents) {
          if (d.netSen + d.chargeSen + d.sstSen + d.roundingSen !== d.payableSen) bad.push(`${d.no} does not add up`);
          const u = toUblDocument(d, p.suppliers[d.outletId], new Date()) as any;
          const inv = u.Invoice[0];
          const lines = inv.InvoiceLine.reduce((a: number, l: any) => a + Math.round(l.LineExtensionAmount[0]._ * 100), 0);
          if (lines !== d.netSen) bad.push(`${d.no} UBL lines ${lines} vs ${d.netSen}`);
          const tax = inv.TaxTotal[0].TaxSubtotal.reduce((a: number, l: any) => a + Math.round(l.TaxAmount[0]._ * 100), 0);
          if (tax !== d.sstSen) bad.push(`${d.no} UBL tax subtotals ${tax} vs ${d.sstSen}`);
          const taxable = inv.TaxTotal[0].TaxSubtotal.reduce((a: number, l: any) => a + Math.round(l.TaxableAmount[0]._ * 100), 0);
          if (taxable !== d.netSen + d.chargeSen) bad.push(`${d.no} UBL taxable ${taxable} vs ${d.netSen + d.chargeSen}`);
        }
        // every sale of the month in exactly one invoice or consolidated invoice; every refund in exactly one credit note
        const inSales = p.documents.filter((d: any) => d.kind !== 'credit_note').flatMap((d: any) => d.receipts.map((x: any) => x.saleId)).sort();
        const wantSales = m.sales.filter((s) => s.d.startsWith('2026-11') && (!outlet || s.outlet === outlet)).map((s) => s.id).sort();
        expect(inSales).toEqual(wantSales);
        const inRef = p.documents.filter((d: any) => d.kind === 'credit_note').map((d: any) => d.refundId).sort();
        expect(inRef).toEqual(m.refunds.filter((x) => x.d.startsWith('2026-11') && (!outlet || x.outlet === outlet)).map((x) => x.id).sort());
        expect(new Set(p.documents.map((d: any) => d.no)).size).toBe(p.documents.length);
        // The consolidated line descriptions name every consolidated receipt exactly once.
        for (const c of p.documents.filter((d: any) => d.kind === 'consolidated')) {
          const named = new Set<string>();
          for (const l of c.lines) {
            const mm = /Receipts? (\S+)(?: to (\S+))?/.exec(l.description)!;
            const [dev, a] = mm[1]!.split('-'); const b = (mm[2] ?? mm[1])!.split('-')[1];
            for (let i = Number(a); i <= Number(b); i++) named.add(`${dev}-${String(i).padStart(6, '0')}`);
          }
          expect([...named].sort()).toEqual(c.receipts.map((x: any) => x.receiptNo).sort());
        }
      }
      console.log(`seed ${seed}: ${withBuyer} buyer invoices, ${m.refunds.length} refunds`);
      const p = await preview(w);
      const zip = await buildExportFiles(p, new Date(), () => 'x');
      expect(zip.zip.length).toBeGreaterThan(100);
      expect(bad).toEqual([]);
    });
  }
});

describe('g2 e-invoice access and personal data', () => {
  it('g2-01 no einvoice permission, tablet, anon, other shop: every function refused; tables closed', async () => {
    await settings(w);
    await sale(w, 's1', {}, BUYER);
    await doExport(w);
    const noPerm = await addUser(w.db, 'manager');
    await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('np', $1, 'np', array['reports','settings','catalog','staff'])`, [DEFAULT_SHOP]);
    await w.db.query(`update shop_members set role_id = 'np' where user_id = $1`, [noPerm]);
    const calls: [string, unknown[]][] = [
      ['bo_einvoice_settings()', []], ['bo_einvoice_settings_save($1::jsonb)', [JSON.stringify(SUPPLIER)]],
      ['bo_einvoice_outlet_save($1::jsonb)', [JSON.stringify({ outlet_id: w.A, address1: 'x', city: 'y', postcode: '11111', state_code: '01' })]],
      ['bo_einvoice_sales($1::date, $2)', [MONTH, 'T1']], ['bo_einvoice_buyer($1)', ['s1']],
      ['bo_einvoice_buyer_save($1::jsonb)', [JSON.stringify({ sale_id: 's1', ...BUYER })]],
      ['bo_einvoice_preview($1::date)', [MONTH]], ['bo_einvoice_export($1::date, null, true)', [MONTH]], ['bo_einvoice_history()', []],
    ];
    const bad: string[] = [];
    for (const [who, u] of [['no perm', noPerm], ['tablet', w.t1], ['anon', null]] as const) {
      for (const [sql, p] of calls) {
        const e = await errorOf(rpc(w, u, sql, p as unknown[]));
        if (e.startsWith('ANSWERED')) bad.push(`${who} ${sql} ${e.slice(0, 100)}`);
      }
    }
    // other shop
    for (const [sql, p] of calls) {
      const e = await errorOf(rpc(w, w.ownerB, sql, p as unknown[]));
      if (e.startsWith('ANSWERED') && /Secretname|T1-0|"s1"|Roti|202001/.test(e)) bad.push(`other shop ${sql}: ${e.slice(0, 200)}`);
    }
    expect(await errorOf(preview(w, w.A, MONTH, w.ownerB))).not.toMatch(/^ANSWERED/);
    for (const t of ['sale_buyers', 'einvoice_settings', 'einvoice_outlets', 'einvoice_exports', 'einvoice_export_docs', 'einvoice_export_items']) {
      for (const u of [w.ownerB, w.owner, w.t1, noPerm, null]) {
        const e = await errorOf(as(w.db, u, async (tx) => (await tx.query(`select * from ${t}`)).rows));
        if (e.startsWith('ANSWERED') && e !== 'ANSWERED []') bad.push(`direct select ${t} by ${u === w.owner ? 'owner' : u}: ${e.slice(0, 100)}`);
        const d = await errorOf(as(w.db, u, async (tx) => (await tx.query(`delete from ${t} returning 1`)).rows));
        if (d.startsWith('ANSWERED') && d !== 'ANSWERED []') bad.push(`direct delete ${t}: ${d.slice(0, 100)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('g2-02 buyer details reach no tablet, no other table (audit, change log, action log)', async () => {
    await settings(w);
    await sale(w, 's1', {}, BUYER);
    await sale(w, 's2');
    await save(w, { sale_id: 's2', ...BUYER });
    await save(w, { sale_id: 's2', ...BUYER, city: 'Taiping' });
    await doExport(w);
    await errorOf(save(w, { sale_id: 's1', ...BUYER }));
    // a sale push that the server refuses, carrying a buyer
    const bad1 = fx.saleAction('s3', { total_sen: 1 });
    await errorOf(fx.push(w.db, w.t1, 'sync_push_sale', { ...bad1, buyer: { ...BUYER, device_id: 'T1' } }));
    const leaks: string[] = [];
    for (const u of [w.t1, w.t2]) {
      let after = 0, all = '';
      for (let i = 0; i < 20; i++) {
        const r = await rpc<any>(w, u, 'sync_pull($1, 500)', [after]);
        all += JSON.stringify(r);
        if (!r.changes?.length) break;
        after = Number(r.changes.at(-1).seq ?? r.cursor ?? after + 500);
      }
      for (const s of SECRETS) if (all.includes(s)) leaks.push(`pull ${u === w.t1 ? 't1' : 't2'}: ${s}`);
      for (const t of ['sales', 'sale_lines', 'audit_log', 'owner_flags']) {
        const e = await errorOf(as(w.db, u, async (tx) => (await tx.query(`select * from ${t}`)).rows));
        for (const s of SECRETS) if (e.includes(s)) leaks.push(`tablet select ${t}: ${s}`);
      }
    }
    const tables = await rows<{ t: string }>(w, `select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname in ('public','app') and tablename <> 'sale_buyers'`);
    for (const { t } of tables) {
      const text = JSON.stringify(await rows(w, `select * from ${t}`));
      for (const s of SECRETS) if (text.includes(s)) leaks.push(`table ${t}: ${s}`);
    }
    expect((await rows(w, `select count(*)::int n from sale_buyers`))[0].n).toBe(2);
    expect(leaks).toEqual([]);
  });

  it('g2-03 history clean-up removes the buyer details with the sales', async () => {
    await settings(w);
    await sale(w, 's1', { created_at: '2026-01-05T03:00:00.000Z' }, BUYER);
    await w.db.query(`update shifts set opened_at = '2026-01-05T01:00:00Z', closed_at = '2026-01-05T09:00:00Z' where id = 'sh1'`);
    const before = (await rows(w, `select count(*)::int n from sale_buyers`))[0].n;
    await w.db.query(`update app_users set revoked_at = now()`);
    await rpc(w, w.owner, 'bo_delete_history($1::jsonb)', [JSON.stringify({ request_id: 'p1', staff_id: 'own1', before_date: '2026-03-01', confirm: 'DELETE HISTORY BEFORE 2026-03-01' })]);
    expect(before).toBe(1);
    expect((await rows(w, `select count(*)::int n from sales where id='s1'`))[0].n).toBe(0);
    expect((await rows(w, `select count(*)::int n from sale_buyers`))[0].n).toBe(0);
  });
});

describe('g2 e-invoice re-export, later changes and odd input', () => {
  it('g2-11 which characters in a buyer name corrupt summary.xlsx', async () => {
    await settings(w);
    await sale(w, 's1');
    const broken: string[] = [];
    const ExcelJS = await loadExcelJs();
    for (const code of [1, 9, 11, 12, 27, 31, 127, 0x85, 0xfffe, 0xffff]) {
      await save(w, { sale_id: 's1', ...BUYER, name: `Ali${String.fromCharCode(code)}Baba` });
      const bytes = await buildSummary(await preview(w), () => 'o');
      await new ExcelJS.Workbook().xlsx.load(bytes.buffer as ArrayBuffer).catch(() => broken.push('U+' + code.toString(16).padStart(4, '0')));
    }
    console.log('xlsx unreadable for', broken);
    expect(broken).toEqual([]);
  });

  it('g2-04 a second export needs confirmation; buyer frozen after export; a re-sent sale adds no buyer', async () => {
    await settings(w);
    const a = await sale(w, 's1');
    await doExport(w);
    expect(await errorOf(doExport(w))).toMatch(/already exported/);
    expect(await errorOf(doExport(w, false, w.A))).toMatch(/already exported/);
    expect(await errorOf(save(w, { sale_id: 's1', ...BUYER }))).toMatch(/already exported/);
    expect(await errorOf(save(w, { sale_id: 's1', remove: true }))).toMatch(/already exported/);
    // same action again with a buyer attached, and the same sale under a new action id
    await errorOf(fx.push(w.db, w.t1, 'sync_push_sale', { ...a, buyer: { ...BUYER, device_id: 'T1' } }));
    console.log(await errorOf(fx.push(w.db, w.t1, 'sync_push_sale', { ...a, action_id: randomUUID(), buyer: { ...BUYER, device_id: 'T1' } })));
    expect((await rows(w, `select count(*)::int n from sale_buyers`))[0].n).toBe(0);
  });

  it('g2-05 a refund synced late with an earlier time does not take an exported credit note number; exported docs stay stable', async () => {
    await settings(w);
    const m = await randomTrade(w, 21, 6);
    m.refunds.length = 0;
    await doExport(w);
    const p1 = await preview(w);
    const s = m.sales.find((x) => !x.voided && x.lines.some((l) => l.refunded < l.qty))!;
    await refundSale(w, m, s, 'late1', false, prng(1), s.at);
    const p2 = await preview(w);
    expect(new Set(p2.documents.map((d: any) => d.no)).size).toBe(p2.documents.length);
    for (const d of p1.documents) expect(p2.documents.find((x: any) => x.key === d.key)?.no).toBe(d.no);
  });

  it('g2-06 a sale that syncs late into an exported month changes only the consolidated invoice', async () => {
    await settings(w);
    await sale(w, 's1');
    await doExport(w);
    await sale(w, 's2');
    const p = await preview(w);
    expect(p.documents.map((d: any) => d.status)).toEqual(['changed']);
    expect(await errorOf(doExport(w))).toMatch(/already exported/);
  });

  it('g2-07 odd buyer input: formulas, control characters, huge strings, bad types', async () => {
    await settings(w);
    await sale(w, 's1');
    const bad: string[] = [];
    for (const [k, v] of [['name', 'x'.repeat(301)], ['name', 'x'.repeat(1_000_000)], ['address1', 'y'.repeat(151)], ['tin', 'IG1'], ['id_no', '123'], ['email', 'a b@c.d'], ['country_code', 'M1'], ['state_code', '99'], ['id_type', 'OTHER'], ['name', 5 as unknown as string], ['name', '   ']] as const) {
      const e = await errorOf(save(w, { sale_id: 's1', ...BUYER, [k]: v }));
      if (e.startsWith('ANSWERED')) bad.push(`${k}=${String(v).slice(0, 20)} accepted`);
    }
    for (const p of [null, [], 'x', { sale_id: ['s1'] }, { sale_id: 's1', remove: 'maybe' }]) {
      const e = await errorOf(save(w, p as never));
      if (e.startsWith('ANSWERED')) bad.push(`payload ${JSON.stringify(p)} accepted ${e}`);
    }
    const evil = '=HYPERLINK("http://x","y")\u0001\u0002\u000b\u001f<a>&';
    await save(w, { sale_id: 's1', ...BUYER, name: evil, address1: '@SUM(1)', city: '+1', address2: '-2' });
    const p = await preview(w);
    expect(p.problems).toEqual([]);
    const bytes = await buildSummary(p, () => '=Outlet');
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer as ArrayBuffer);
    const cells: string[] = [];
    wb.eachSheet((s) => s.eachRow((r) => r.eachCell((c) => { if (c.formula) bad.push(`formula cell ${c.formula}`); cells.push(String(c.value)); })));
    if (!cells.some((c) => c.startsWith("'=HYPERLINK"))) bad.push('buyer formula not neutralised: ' + cells.filter((c) => c.includes('HYPER')).join());
    if (!cells.some((c) => c === "'=Outlet")) bad.push('outlet not neutralised');
    JSON.parse(JSON.stringify(toUblDocument(p.documents[0], p.suppliers[p.documents[0].outletId], new Date())));
    expect(bad).toEqual([]);
  });

  it('g2-08 hostile counter buyer details never stop the sale from syncing', async () => {
    await settings(w);
    const cases: [string, unknown][] = [
      ['huge', { ...BUYER, name: 'x'.repeat(200_000), id_no: 'y'.repeat(5000) }], ['types', { name: { a: 1 }, tin: [1], id_type: 7, postcode: true }],
      ['string', 'hello'], ['array', [1, 2]], ['null', null], ['emptyobj', {}],
    ];
    const bad: string[] = [];
    let i = 0;
    for (const [n, b] of cases) {
      const a = fx.saleAction(`h${i++}`);
      const bb = Array.isArray(b) ? b.map((x) => x) : b && typeof b === 'object' ? { ...(b as object), device_id: 'T1' } : b;
      const e = await errorOf(fx.push(w.db, w.t1, 'sync_push_sale', { ...a, buyer: bb }));
      if (!e.startsWith('ANSWERED {"status":"ok"')) bad.push(`${n}: ${e.slice(0, 150)}`);
    }
    console.log(bad);
    console.log(await errorOf(preview(w).then((p) => p.problems.length)));
    expect(bad).toEqual([]);
    // Details that are no object at all are dropped, and the sale says so.
    expect(await rows(w, `select id from sales where 'buyer_dropped' = any(review_flags) order by id`)).toEqual([{ id: 'h2' }, { id: 'h3' }]);
  });

  it('g2-09 a receipt number without a numeric tail does not break the month export', async () => {
    await settings(w);
    await sale(w, 's1');
    const e = await errorOf(sale(w, 's2', { receipt_no: 'T1-ABC' }));
    console.log('push of bad receipt:', e.slice(0, 120));
    expect(await errorOf(preview(w).then((p) => p.documents.length))).toMatch(/^ANSWERED/);
  });

  it('g2-10 lapsed shop: export allowed, details and buyers frozen', async () => {
    await settings(w);
    await sale(w, 's1');
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    expect(await errorOf(save(w, { sale_id: 's1', ...BUYER }))).not.toMatch(/^ANSWERED/);
    expect(await errorOf(settings(w))).not.toMatch(/^ANSWERED/);
    expect((await doExport(w)).documents.length).toBe(1);
  });
});
