// A lapsed shop is read-only, not locked out: everything it needs to look at and take away still works.
import { describe, expect, it } from 'vitest';
import { addMember } from './deletion-kit';
import { as, DEFAULT_SHOP, dev, randomUUID, saleAction, world } from './attack/s5-kit';

const w = world();

describe('reading while lapsed', () => {
  it('lets the owner read and export, and refuses changes', async () => {
    await dev(w, 'sync_push_sale', saleAction(randomUUID()));
    await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', current_period_end = now() - interval '40 days', trial_ends_at = null where id = $1`, [DEFAULT_SHOP]);
    const read = (sql: string) => as(w.db, w.owner, async (tx) => (await tx.query(sql)).rows);
    // The member list (and so its CSV), and what the sales export reads.
    expect(await read(`select id, name, phone, points_balance, credit_balance_sen from members`)).toHaveLength(1);
    for (const t of ['sales', 'sale_lines', 'refunds', 'refund_lines', 'member_tiers', 'items', 'staff', 'settings']) {
      await expect(read(`select shop_id from ${t}`)).resolves.toBeDefined();
    }
    await expect(read(`select bo_list_devices()`)).resolves.toBeDefined();
    await expect(read(`select bo_members_summary(now() - interval '30 days')`)).resolves.toBeDefined();
    await expect(read(`select bo_audit_list(now() - interval '30 days', now(), null, null, 50, 0)`)).resolves.toBeDefined();
    await expect(read(`update members set name = 'x' where id = 'm1'`)).rejects.toThrow('shop_read_only');
  });
});
