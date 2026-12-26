import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { one, push, seedPushServer, shift, shiftAction, type Json } from './fixtures';

interface Edit {
  shift_id: string; source: string; reason: string | null; edited_by: string | null;
  old_float_sen: number; new_float_sen: number; old_counted_sen: number | null; new_counted_sen: number | null;
  old_expected_sen: number | null; new_expected_sen: number | null;
}

const CLOSED = {
  closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 10500, expected_cash_sen: 10550,
};

describe('backoffice shift edits', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    ({ owner, t1 } = await seedPushServer(db));
    // A closed shift: float 10000, expected 10550, counted 10500. Version 2 after the close.
    await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1')));
    await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1', { ...CLOSED, version: 2 }), 1));
  });

  const edit = (p: Json, user: string | null = owner): Promise<Json> =>
    as(db, user, async (tx) => (await tx.query<{ r: Json }>(`select bo_edit_shift($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
  const base = (over: Json = {}): Json => ({ shift_id: 'sh1', base_version: 2, edited_by: 'own1', reason: 'miscounted the float', ...over });
  const edits = async () => (await db.query<Edit>(`select * from shift_edits order by id`)).rows;
  const row = () => one<{ version: number; opening_float_sen: number; counted_cash_sen: number | null; expected_cash_sen: number | null; edited_by: string | null }>(
    db, `select version, opening_float_sen, counted_cash_sen, expected_cash_sen, edited_by from shifts where id = 'sh1'`);

  it('writes one audit row for an owner float edit, bumps the version and moves expected cash', async () => {
    const r = await edit(base({ opening_float_sen: 12000 }));
    expect(r.status).toBe('ok');
    expect(await edits()).toEqual([expect.objectContaining({
      shift_id: 'sh1', source: 'back_office', reason: 'miscounted the float', edited_by: 'own1',
      old_float_sen: 10000, new_float_sen: 12000, old_counted_sen: 10500, new_counted_sen: 10500,
      old_expected_sen: 10550, new_expected_sen: 12550,
    })]);
    expect(await row()).toMatchObject({ version: 3, opening_float_sen: 12000, expected_cash_sen: 12550, edited_by: 'own1' });
  });

  it('audits an owner edit of counted cash on a closed shift', async () => {
    expect((await edit(base({ counted_cash_sen: 10550 }))).status).toBe('ok');
    expect(await edits()).toEqual([expect.objectContaining({ old_counted_sen: 10500, new_counted_sen: 10550, old_float_sen: 10000, new_float_sen: 10000 })]);
  });

  it('answers a stale base_version with conflict and writes nothing', async () => {
    const r = await edit(base({ base_version: 1, opening_float_sen: 12000 }));
    expect(r.status).toBe('conflict');
    expect((r.server as Json).version).toBe(2);
    expect(await edits()).toHaveLength(0);
    expect((await row()).opening_float_sen).toBe(10000);
  });

  it('writes a device audit row when a tablet pushes a float change with an owner approver', async () => {
    const changed = shift('sh1', { ...CLOSED, opening_float_sen: 9000, edited_by: 'own1', version: 3 });
    expect(await push(db, t1, 'sync_push_shift', shiftAction(changed, 2))).toEqual({ status: 'ok' });
    expect(await edits()).toEqual([expect.objectContaining({ source: 'device', edited_by: 'own1', reason: null, old_float_sen: 10000, new_float_sen: 9000 })]);
  });

  it('writes no audit row for an ordinary close', async () => {
    await db.exec(`delete from shifts`);
    await push(db, t1, 'sync_push_shift', shiftAction(shift('sh2')));
    await push(db, t1, 'sync_push_shift', shiftAction(shift('sh2', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 9000, version: 2 }), 1));
    expect(await edits()).toHaveLength(0);
  });

  it('refuses any edit of an open shift, and the tablet close still goes through', async () => {
    await db.exec(`delete from shifts`);
    await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1')));
    await expect(edit(base({ base_version: 1, opening_float_sen: 8000 }))).rejects.toThrow('rejected: shift open');
    await expect(edit(base({ base_version: 1, counted_cash_sen: 5000 }))).rejects.toThrow('rejected: shift open');
    expect(await edits()).toHaveLength(0);
    expect(await row()).toMatchObject({ version: 1, opening_float_sen: 10000, edited_by: null });
    const close = await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1', { ...CLOSED, version: 2 }), 1));
    expect(close).toMatchObject({ status: 'ok' });
    expect(await row()).toMatchObject({ version: 2, counted_cash_sen: 10500 });
    expect(await edits()).toHaveLength(0);
  });

  it('refuses a non-owner approver, an empty reason and bad amounts', async () => {
    await expect(edit(base({ edited_by: 'stf1', opening_float_sen: 1 }))).rejects.toThrow('rejected: approver not owner');
    await expect(edit(base({ edited_by: 'nobody', opening_float_sen: 1 }))).rejects.toThrow('rejected: approver not owner');
    await expect(edit(base({ reason: '   ', opening_float_sen: 1 }))).rejects.toThrow('rejected: reason required');
    await expect(edit(base({ reason: undefined, opening_float_sen: 1 }))).rejects.toThrow('rejected: reason required');
    await expect(edit(base({ opening_float_sen: -1 }))).rejects.toThrow('rejected: bad amount');
    await expect(edit(base({ opening_float_sen: 10.5 }))).rejects.toThrow('rejected: bad amount');
    await expect(edit(base({ counted_cash_sen: '100' }))).rejects.toThrow('rejected: bad amount');
    await expect(edit(base({}))).rejects.toThrow('rejected: nothing to change');
    await expect(edit(base({ opening_float_sen: 10000 }))).rejects.toThrow('rejected: nothing to change');
    await expect(edit(base({ shift_id: 'nope', opening_float_sen: 1 }))).rejects.toThrow('rejected: unknown shift');
    expect(await edits()).toHaveLength(0);
  });

  it('is owner only', async () => {
    await expect(edit(base({ opening_float_sen: 1 }), t1)).rejects.toThrow('rejected: not owner');
    await expect(edit(base({ opening_float_sen: 1 }), null)).rejects.toThrow();
  });

  it('answers a tablet push built on the old version with conflict after the owner edit', async () => {
    await edit(base({ opening_float_sen: 12000 }));
    const stale = shift('sh1', { ...CLOSED, opening_float_sen: 10000, edited_by: 'own1', version: 3 });
    const r = await push(db, t1, 'sync_push_shift', shiftAction(stale, 2));
    expect(r.status).toBe('conflict');
    expect((r.server as Json).opening_float_sen).toBe(12000);
    expect(await edits()).toHaveLength(1);
  });

  it('lets only the owner read the audit rows, and no one write them', async () => {
    await edit(base({ opening_float_sen: 12000 }));
    const seen = (user: string) => as(db, user, async (tx) => (await tx.query(`select * from shift_edits`)).rows.length);
    expect(await seen(owner)).toBe(1);
    expect(await seen(t1)).toBe(0);
    await expect(as(db, owner, (tx) => tx.query(`delete from shift_edits`))).rejects.toThrow();
    await expect(
      as(db, owner, (tx) => tx.query(`insert into shift_edits (shift_id, source, old_float_sen, new_float_sen) values ('sh1','device',1,2)`)),
    ).rejects.toThrow();
  });
});
