import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { loadPaymentTypes, paymentNamer, savePaymentType } from '../../../src/backoffice/services/paymentTypes';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('payment types service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('lists the four original types in order, without store credit', async () => {
    const types = await loadPaymentTypes(deps);
    expect(types.map((t) => t.id)).toEqual(['cash', 'duitnow', 'tng', 'card']);
    expect(types[0]).toMatchObject({ name: 'Cash', kind: 'cash', opensDrawer: true, active: true });
  });

  it('adds a custom type and names it in reports', async () => {
    const t = await savePaymentType(deps, { name: ' Bank transfer ', kind: 'bank_transfer', opensDrawer: false, needsReference: true, active: true, sortOrder: 9 });
    expect(t).toMatchObject({ name: 'Bank transfer', kind: 'bank_transfer', needsReference: true });
    const types = await loadPaymentTypes(deps);
    expect(paymentNamer(types)(t.id)).toBe('Bank transfer');
    expect(paymentNamer(types)('credit')).toBe('Store credit');
  });

  it('renames a type but never changes its kind', async () => {
    const [cash] = await loadPaymentTypes(deps);
    const saved = await savePaymentType(deps, { ...cash!, name: 'Cash (RM)', kind: 'card' });
    expect(saved).toMatchObject({ name: 'Cash (RM)', kind: 'cash' });
  });

  it('refuses a blank or duplicate name, and turning off the last active type', async () => {
    const base = { kind: 'other' as const, opensDrawer: false, needsReference: false, active: true, sortOrder: 5 };
    await expect(savePaymentType(deps, { ...base, name: '  ' })).rejects.toThrow(ValidationError);
    await expect(savePaymentType(deps, { ...base, name: 'card' })).rejects.toThrow(/another payment type/i);
    for (const t of await loadPaymentTypes(deps)) {
      if (t.id !== 'cash') await savePaymentType(deps, { ...t, active: false });
    }
    const cash = (await loadPaymentTypes(deps)).find((t) => t.id === 'cash')!;
    await expect(savePaymentType(deps, { ...cash, active: false })).rejects.toThrow(/at least one/i);
  });

  it('records the change in the audit log', async () => {
    await savePaymentType(deps, { name: 'Voucher', kind: 'other', opensDrawer: false, needsReference: false, active: true, sortOrder: 7 });
    const rows = await db.query(`select 1 from audit_log where entity = 'payment_type'`);
    expect(rows.rows.length).toBeGreaterThan(0);
  });

  it('refuses a name that differs from another only in spacing, and stores the collapsed name', async () => {
    const mk = (name: string) => ({ name, kind: 'bank_transfer' as const, opensDrawer: false, needsReference: false, active: true, sortOrder: 9 });
    const saved = await savePaymentType(deps, mk('  Bank    Transfer '));
    expect(saved.name).toBe('Bank Transfer');
    await expect(savePaymentType(deps, mk('bank  transfer'))).rejects.toThrow(/Another payment type has this name/);
  });
});
