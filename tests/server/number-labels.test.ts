// Order, transfer and stock-take numbers are padded to four digits and grow past them, never cut.
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, it } from 'vitest';
import { poLabel } from '../../src/domain/purchasing';
import { stocktakeLabel, transferLabel } from '../../src/domain/transfers';
import { bootServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer();
}, 120_000);

it('labels 7, 9999 and 10000 the same as the app does', async () => {
  for (const [no, digits] of [[7, '0007'], [9999, '9999'], [10000, '10000']] as const) {
    const row = (await db.query<{ po: string; tr: string; st: string }>(
      'select app.po_label($1) as po, app.transfer_label($1) as tr, app.stocktake_label($1) as st', [no])).rows[0];
    expect(row).toEqual({ po: `PO-${digits}`, tr: `TR-${digits}`, st: `ST-${digits}` });
    expect(row).toEqual({ po: poLabel(no), tr: transferLabel(no), st: stocktakeLabel(no) });
  }
});
