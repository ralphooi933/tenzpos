// The Drive secrets are one per server, so on a hosted server every shop's report would land in one Drive.
import { describe, expect, it } from 'vitest';
import { driveEnabled } from '../../supabase/functions/_shared/report/driveGate.ts';
import { addUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
const on = { url: 'https://script.google.com/x', token: 't', envBillingMode: '' };
const db = (mode: 'hosted' | 'selfhost' | null) => async () => mode;

describe('Drive export', () => {
  it('is on only for a self-hosted server that has both secrets', async () => {
    expect(await driveEnabled(on, db('selfhost'))).toBe(true);
    expect(await driveEnabled({ ...on, url: '' }, db('selfhost'))).toBe(false);
    expect(await driveEnabled({ ...on, token: '' }, db('selfhost'))).toBe(false);
  });

  it('is off on a hosted server, by the database or by the function setting, and when the mode cannot be read', async () => {
    expect(await driveEnabled(on, db('hosted'))).toBe(false);
    expect(await driveEnabled({ ...on, envBillingMode: 'hosted' }, db('selfhost'))).toBe(false);
    expect(await driveEnabled(on, db(null))).toBe(false);
    expect(await driveEnabled(on, async () => { throw new Error('down'); })).toBe(false);
  });

  it('reads the mode with a function only the server may call', async () => {
    const s = server();
    const read = async () => (await s.query<{ m: string }>(`select public.deployment_billing_mode() as m`)).rows[0]!.m;
    expect(await read()).toBe('hosted');
    await s.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    expect(await read()).toBe('selfhost');
    await s.query(`update app.deployment_config set billing_mode = 'hosted'`);
    const owner = await addUser(s, 'owner');
    for (const who of [owner, null]) {
      await expect(as(s, who, (tx) => tx.query(`select public.deployment_billing_mode()`))).rejects.toThrow(/permission denied/);
    }
  });
});
