import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import {
  addDefaultTiers,
  adjustPoints,
  applyMemberImport,
  changeCredit,
  creditHistory,
  expirePoints,
  filterMembers,
  listMembers,
  listTiers,
  loadLoyaltySettings,
  membersSummary,
  membersToCsv,
  planMemberImport,
  pointsHistory,
  saveLoyaltySettings,
  saveMember,
} from '../../../src/backoffice/services/members';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('members back-office service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('adds a member with the phone normalised, and edits it without a second row', async () => {
    const m = await saveMember(deps, { name: 'Aisyah', phone: '012-345 6789' });
    expect(m.phone).toBe('+60123456789');
    await saveMember(deps, { id: m.id, name: 'Aisyah R', phone: '+6012 345 6789', notes: 'VIP' });
    const all = await listMembers(deps);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ name: 'Aisyah R', notes: 'VIP', pointsBalance: 0 });
  });

  it('rejects a bad phone, a bad email and a phone already in use', async () => {
    await saveMember(deps, { name: 'A', phone: '0123456789' });
    await expect(saveMember(deps, { name: 'B', phone: '123' })).rejects.toThrow(ValidationError);
    await expect(saveMember(deps, { name: 'B', phone: '0129999999', email: 'nope' })).rejects.toThrow(ValidationError);
    await expect(saveMember(deps, { name: 'C', phone: '+60 12-345 6789' })).rejects.toThrow(/already/);
  });

  it('searches by name or phone digits', async () => {
    await saveMember(deps, { name: 'Aisyah', phone: '0123456789' });
    await saveMember(deps, { name: 'Wei Ming', phone: '0198765432' });
    const all = await listMembers(deps);
    expect(filterMembers(all, 'wei').map((m) => m.name)).toEqual(['Wei Ming']);
    expect(filterMembers(all, '019876').map((m) => m.name)).toEqual(['Wei Ming']);
    expect(filterMembers(all, '')).toHaveLength(2);
  });

  it('saves loyalty settings and validates them', async () => {
    expect((await loadLoyaltySettings(deps)).enabled).toBe(false);
    await saveLoyaltySettings(deps, { enabled: true, earnPointsPerRm: 2, redeemPointsPerRm: 50, minRedeemPoints: 100, expiryMonths: 6 });
    expect(await loadLoyaltySettings(deps)).toEqual({ enabled: true, earnPointsPerRm: 2, redeemPointsPerRm: 50, minRedeemPoints: 100, expiryMonths: 6 });
    await saveLoyaltySettings(deps, { enabled: true, earnPointsPerRm: 2, redeemPointsPerRm: 50, minRedeemPoints: 100, expiryMonths: null });
    expect((await loadLoyaltySettings(deps)).expiryMonths).toBeNull();
    await expect(saveLoyaltySettings(deps, { enabled: true, earnPointsPerRm: 1, redeemPointsPerRm: 0, minRedeemPoints: 0, expiryMonths: null })).rejects.toThrow(ValidationError);
  });

  it('adds the default tiers once', async () => {
    await addDefaultTiers(deps);
    await addDefaultTiers(deps);
    expect((await listTiers(deps)).map((t) => t.name)).toEqual(['Silver', 'Gold']);
  });

  it('adjusts points and credit with a history, and the server refuses to go below zero', async () => {
    const m = await saveMember(deps, { name: 'A', phone: '0123456789' });
    expect(await adjustPoints(deps, m.id, 200, 'welcome')).toBe(200);
    await expect(adjustPoints(deps, m.id, -500, '')).rejects.toThrow();
    expect(await changeCredit(deps, m.id, 3000, 'topup', '', 'cash')).toBe(3000);
    expect(await changeCredit(deps, m.id, -1000, 'adjust')).toBe(2000);
    await expect(changeCredit(deps, m.id, -9000, 'adjust')).rejects.toThrow();
    expect((await pointsHistory(deps, m.id)).map((r) => r.amount)).toEqual([200]);
    expect((await creditHistory(deps, m.id)).map((r) => r.amount).sort((a, b) => a - b)).toEqual([-1000, 3000]);
    const [row] = await listMembers(deps);
    expect(row).toMatchObject({ pointsBalance: 200, creditBalanceSen: 2000 });
  });

  it('summarises for the dashboard and runs expiry safely', async () => {
    const m = await saveMember(deps, { name: 'A', phone: '0123456789' });
    await adjustPoints(deps, m.id, 50, '');
    expect(await membersSummary(deps, '2000-01-01T00:00:00Z')).toMatchObject({ total: 1, newSince: 1, pointsOutstanding: 50 });
    expect(await expirePoints(deps)).toEqual({ members: 0, points: 0 });
  });

  it('imports a CSV: plans create/update/unchanged/error, then applies', async () => {
    const existing = await saveMember(deps, { name: 'Old', phone: '0123456789' });
    const csv = 'phone,name,email\r\n012-345 6789,New Name,\r\n0198765432,Wei Ming,w@x.com\r\nabc,Bad,\r\n';
    const plan = planMemberImport(csv, await listMembers(deps));
    expect(plan.rows.map((r) => r.action)).toEqual(['update', 'create', 'error']);
    expect(plan.ok).toBe(false);
    await expect(applyMemberImport(deps, plan)).rejects.toThrow(ValidationError);
    const good = planMemberImport(csv.split('\r\n').slice(0, 3).join('\r\n') + '\r\n', await listMembers(deps));
    expect(good.ok).toBe(true);
    expect(await applyMemberImport(deps, good)).toEqual({ created: 1, updated: 1 });
    const all = await listMembers(deps);
    expect(all).toHaveLength(2);
    expect(all.find((m) => m.id === existing.id)!.name).toBe('New Name');
    expect(planMemberImport('phone,name\r\n0123456789,New Name\r\n', all).rows[0]!.action).toBe('unchanged');
  });

  it('rejects a CSV with an unknown or missing column', () => {
    expect(() => planMemberImport('phone,nom\r\n1,2\r\n', [])).toThrow(/Unknown column/);
    expect(() => planMemberImport('phone\r\n1\r\n', [])).toThrow(/Missing column/);
  });

  it('exports a CSV with the phone in local form and the points and credit', async () => {
    await addDefaultTiers(deps);
    const m = await saveMember(deps, { name: 'Aisyah', phone: '0123456789' });
    await adjustPoints(deps, m.id, 12, '');
    const csv = membersToCsv(await listMembers(deps), await listTiers(deps));
    expect(csv).toContain('phone,name,email');
    expect(csv).toContain('Aisyah');
    expect(csv).toContain(',12,0.00,');
  });
});
