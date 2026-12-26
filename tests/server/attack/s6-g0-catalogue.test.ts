import { describe, expect, it } from 'vitest';
import { addUser, as, DEFAULT_SHOP, errorOf, rows, world } from './s6-kit';

const w = world();

describe('g0 permission catalogue after stage 6', () => {
  it('g0-01 einvoice is still in the catalogue after the reservations migration', async () => {
    expect((await rows(w, `select key from permission_catalogue where key in ('einvoice', 'reservations') order by 1`)).map((r) => r.key)).toEqual(['einvoice', 'reservations']);
  });
  it('g0-02 a shop made after the migrations gets a Manager role holding einvoice', async () => {
    const [m] = await rows(w, `select permissions from shop_roles where shop_id = $1 and preset = 'manager'`, [w.shopB]);
    expect(m.permissions).toContain('einvoice');
  });
  it('g0-03 the owner can still save a Manager role that holds einvoice', async () => {
    await w.db.query(`update shop_roles set permissions = array_append(array_remove(permissions, 'einvoice'), 'reports') where shop_id = $1 and preset = 'cashier'`, [DEFAULT_SHOP]);
    const e = await errorOf(as(w.db, w.owner, (tx) => tx.query(`update shop_roles set permissions = array['sell','einvoice'] where shop_id = $1 and preset = 'manager' returning permissions`, [DEFAULT_SHOP])).then((r) => r.rows));
    expect(e).toContain('einvoice');
    expect(e).toContain('ANSWERED');
  });
});
