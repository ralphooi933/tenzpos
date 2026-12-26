import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IngredientUsage } from '../../../src/backoffice/ui/screens/IngredientUsage';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { loadUsageReport, saveIngredient } from '../../../src/backoffice/services/ingredients';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('ingredient usage report', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    const flour = await saveIngredient(deps, { name: '=Flour', code: '@F1', baseUnit: 'g', purchaseUnitSize: 25000, costPerPurchaseUnitSen: 8500 });
    await db.query(
      `insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, source_ref, created_at)
       select i.shop_id, (select id from outlets where shop_id = i.shop_id and is_default), i.id, t.type, t.qty, t.ref, '2026-11-24T04:00:00Z'
         from ingredients i, (values ('supplier_in', 50000, null), ('sale_use', -2500, 'sm:a'), ('sale_use', -500, 'sm:b'), ('void_return', 500, 'rl:a'), ('disposal', -1000, null)) t(type, qty, ref)
        where i.id = $1`,
      [flour],
    );
  });

  it('is a reports-gated read route', () => {
    expect(ROUTES.find((r) => r.path === '/stock/ingredient-usage')).toMatchObject({ permission: 'reports' });
    expect(ROUTES.find((r) => r.path === '/stock/ingredient-usage')!.writes).toBeFalsy();
    expect(JSON.stringify(NAV)).toContain('/stock/ingredient-usage');
  });

  it('works out used, returned, net and cost for the period', async () => {
    const r = await loadUsageReport(deps, '2026-11-20', '2026-11-25');
    expect(r.rows).toEqual([expect.objectContaining({ name: '=Flour', used: 3000, returned: 500, netUsed: 2500, received: 50000, disposed: 1000, costSen: 850 })]);
    expect(r.totalCostSen).toBe(850);
    expect((await loadUsageReport(deps, '2026-11-25', '2026-11-25')).rows).toEqual([]);
  });

  it('says nothing was downloaded when the save was cancelled', async () => {
    const answers = [true, false];
    const user = userEvent.setup();
    renderBo(<IngredientUsage download={async () => answers.shift()} />, deps);
    await screen.findByText('=Flour');
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    expect(await screen.findByText(/^Downloaded /)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(answers).toEqual([]));
    await waitFor(() => expect(screen.queryByText(/^Downloaded /)).toBeNull());
  });

  it('shows the report and exports it with formula-safe cells', async () => {
    const downloads: Array<{ name: string; blob: Blob }> = [];
    const user = userEvent.setup();
    renderBo(<IngredientUsage download={(name, blob) => { downloads.push({ name, blob }); }} />, deps);
    expect(await screen.findByText('=Flour')).toBeInTheDocument();
    expect(screen.getByText('2,500 g')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(downloads.length).toBe(1));
    expect(downloads[0]!.name).toBe('ingredient-usage_2026-11-19_2026-11-25.xlsx');
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await downloads[0]!.blob.arrayBuffer());
    const ws = wb.getWorksheet('Ingredient usage')!;
    expect(String(ws.getRow(2).getCell(1).value)).toMatch(/^'=Flour|^\s*=Flour/);
    expect(String(ws.getRow(2).getCell(1).value).startsWith('=')).toBe(false);
    expect(String(ws.getRow(2).getCell(2).value).startsWith('@')).toBe(false);
    expect(ws.getRow(2).getCell(10).value).toBe(8.5);
  });
});
