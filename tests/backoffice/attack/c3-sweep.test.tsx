/* Every screen as the owner and as a manager with exactly the one permission it asks for. */
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Gateway } from '../../../src/backoffice/data/gateway';
import type { BoDeps } from '../../../src/backoffice/deps';
import { App } from '../../../src/backoffice/ui/App';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { addUser, DEFAULT_SHOP, randomUUID, rows, world } from '../../server/attack/s6-kit';
import { book, paidWith, sell, take } from '../../server/attack/s6-res';
import { renderBo } from '../helpers';
import { pgliteGateway } from '../pgliteGateway';

const w = world();
afterEach(() => { cleanup(); window.location.hash = ''; });
type Log = Map<string, { n: number; err?: string }>;
function spy(userId: string, log: Log): BoDeps {
  const gw = pgliteGateway(w.db, { userId });
  const note = async <T,>(k: string, p: Promise<T>): Promise<T> => {
    try {
      const r = await p;
      log.set(k, { n: Array.isArray(r) ? r.length : r === null ? 0 : 1 });
      return r;
    } catch (e) { log.set(k, { n: 0, err: (e as Error).message }); throw e; }
  };
  const g: Gateway = { ...gw, select: (t, o) => note(`select ${t}`, gw.select(t, o)), rpc: (n, a) => note(`rpc ${n}`, gw.rpc(n, a)) as never };
  return { gw: g, now: () => new Date(), newId: () => randomUUID(), pinIterations: 1000 };
}
async function visit(userId: string, path: string) {
  const log: Log = new Map();
  window.location.hash = `#${path}`;
  const v = renderBo(<App />, spy(userId, log));
  await waitFor(() => { if (!v.container.querySelector('h1')) throw new Error('x'); }, { timeout: 4000 }).catch(() => undefined);
  await act(async () => { await new Promise((d) => setTimeout(d, 500)); });
  const alerts = [...v.container.querySelectorAll('[role=alert]')].map((x) => x.textContent);
  const whole = v.container.textContent ?? '';
  cleanup();
  return { log, alerts, whole };
}

it('a manager with exactly the permission of a screen can load it like the owner', async () => {
  await w.db.query(`insert into settings (id, business_name) values ('settings', 'Kopi') on conflict do nothing`);
  await book(w, 'r1'); await take(w, 'r1', 'd1', 500); await sell(w, paidWith('s1', 'd1', 500));
  await w.db.query(`insert into campaigns (id, name, starts_at, time_limitation_type) values ('k1', 'Raya', '2026-01-01T00:00:00Z', 'all_time')`);
  await w.db.query(`insert into owner_flags (kind, device_id, record_id, detail) values ('sale_review','T1','s1','{"flags":["price_differs"]}')`);
  const bad: string[] = [];
  const byPerm = new Map<string, string>();
  for (const r of ROUTES.filter((x) => x.permission && !(x.when && !x.when()))) {
    const p = r.permission!;
    if (!byPerm.has(p)) {
      const u = await addUser(w.db, 'manager');
      await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [`r-${p}`, DEFAULT_SHOP, [p]]);
      await w.db.query(`update shop_members set role_id = $1 where user_id = $2 and shop_id = $3`, [`r-${p}`, u, DEFAULT_SHOP]);
      byPerm.set(p, u);
    }
    const o = await visit(w.owner, r.path);
    const m = await visit(byPerm.get(p)!, r.path);
    // Accepted: only the owner may delete history.
    const seen = r.path === '/history' ? [] : m.alerts.filter((a) => !o.alerts.includes(a));
    if (seen.length) bad.push(`${r.path} [${p}]: ${seen.join(' | ')}`);
  }
  expect(bad).toEqual([]);
}, 300_000);

it('an unrestricted manager, and the owner of a lapsed shop, can still open every screen', async () => {
  const m = await addUser(w.db, 'manager');
  const bad: string[] = [];
  const paths = ROUTES.filter((x) => !(x.when && !x.when())).map((x) => x.path);
  for (const p of paths) {
    const o = await visit(m, p);
    // Accepted: owner-only screens and lists say so. stock_in_transit has its own test.
    const err = [...o.log].filter(([k, v]) => v.err && k !== 'select stock_in_transit' && !/owner/.test(v.err)).map(([k, v]) => `${k}: ${v.err}`);
    if (err.length) bad.push(`manager ${p}: ${err.join(' | ')}`);
  }
  await w.db.query(`update shops set plan = 'trial', plan_status = 'trialing', trial_ends_at = now() - interval '60 days'`);
  let frozen = 0;
  for (const p of paths) {
    const o = await visit(w.owner, p);
    if (/read.only|ended|lapsed/i.test(o.whole)) frozen++;
    const err = [...o.log].filter(([k, v]) => v.err && k !== 'select stock_in_transit').map(([k, v]) => `${k}: ${v.err}`);
    const alerts = o.alerts.filter((a) => !a?.startsWith('Subscription lapsed.')); // the banner
    if (err.length || alerts.length) bad.push(`lapsed ${p}: ${err.join(' | ')} ${alerts.join(' | ')}`);
  }
  expect(frozen).toBeGreaterThan(10);
  expect(bad).toEqual([]);
}, 300_000);
