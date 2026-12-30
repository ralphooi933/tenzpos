import { describe, expect, it } from 'vitest';
import { createHandler } from '../../supabase/functions/_shared/report/handler.ts';
import { CRON_SECRET, deliveredRows, KEY, makeWorld } from './fakeRun.ts';

const URL_ = 'https://example.test/functions/v1/daily-report';
const REQ = '3f2b8c1e-9d4a-4e6b-8a7c-1d2e3f4a5b6c';

function setup(who: 'cron' | 'owner' | 'device' | null, opts: { configured?: boolean; emails?: string[]; drive?: boolean } = {}) {
  const w = makeWorld({ now: '2026-11-27T13:31:00Z', emails: opts.emails, drive: opts.drive });
  deliveredRows(w.world, '2026-11-14', '2026-11-26'); // only today is new
  const handler = createHandler({
    authorize: async () => who,
    run: w.deps,
    ...(opts.configured === undefined ? {} : { configured: opts.configured }),
  });
  const post = (body: unknown, init: RequestInit = {}): Promise<Response> =>
    handler(new Request(URL_, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), ...init }));
  return { ...w, handler, post };
}

describe('createHandler', () => {
  it('answers OPTIONS with the CORS headers', async () => {
    const { handler } = setup(null);
    const res = await handler(new Request(URL_, { method: 'OPTIONS' }));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toBe('authorization, content-type, apikey, x-client-info, x-shop-id');
    expect(res.headers.get('access-control-allow-origin')).toBeTruthy();
  });

  it('no auth gives 401 and runs nothing', async () => {
    const { post, world } = setup(null);
    const res = await post({ mode: 'scheduled' });
    expect(res.status).toBe(401);
    expect(world.calls).toEqual([]);
  });

  it('cron may run scheduled, and gets outcomes as JSON', async () => {
    const { post, world } = setup('cron');
    const res = await post({ mode: 'scheduled' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.outcomes.find((o: { date: string }) => o.date === '2026-11-27')).toMatchObject({ status: 'sent' });
    expect(world.sends).toHaveLength(1);
  });

  it('cron on test or resend is forbidden', async () => {
    const { post, world } = setup('cron');
    expect((await post({ mode: 'test', requestId: REQ })).status).toBe(403);
    expect((await post({ mode: 'resend', date: '2026-11-27' })).status).toBe(403);
    expect(world.calls).toEqual([]);
  });

  it('owner test returns sentTo', async () => {
    const { post, world } = setup('owner');
    const res = await post({ mode: 'test', requestId: REQ });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sentTo: 2 });
    expect(world.sends[0]!.subject).toContain('[TEST]');
  });

  it('owner resend returns the outcome; a bad date is a 400', async () => {
    const { post } = setup('owner');
    const ok = await post({ mode: 'resend', date: '2026-11-27' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).outcome).toMatchObject({ status: 'sent', version: 1 });
    const bad = await post({ mode: 'resend', date: '2026-01-01' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('date out of range');
  });

  it('a test needs a well-formed requestId (it becomes the idempotency key)', async () => {
    const { post, world } = setup('owner');
    const missing = await post({ mode: 'test' });
    expect(missing.status).toBe(400);
    expect((await post({ mode: 'test', requestId: 'abc' })).status).toBe(400);
    expect((await post({ mode: 'test', requestId: 42 })).status).toBe(400);
    expect(world.sends).toHaveLength(0);
    expect(world.calls).toEqual([]);
  });

  it('a retried test request with the same requestId reaches Resend with the same idempotency key', async () => {
    const { post, world } = setup('owner');
    await post({ mode: 'test', requestId: REQ });
    await post({ mode: 'test', requestId: REQ });
    expect(world.sends.map((m) => m.idempotencyKey)).toEqual([`daily-report-test-shop-1-${REQ}`, `daily-report-test-shop-1-${REQ}`]);
  });

  it('owner test with no recipients is a 400', async () => {
    const { post } = setup('owner', { emails: [] });
    const res = await post({ mode: 'test', requestId: REQ });
    expect(res.status).toBe(400);
  });

  it('bad bodies are 400', async () => {
    const { post } = setup('owner');
    expect((await post('not json')).status).toBe(400);
    expect((await post({ mode: 'explode' })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ mode: 'resend' })).status).toBe(400);
    expect((await post([1])).status).toBe(400);
  });

  it('only POST is allowed', async () => {
    const { handler } = setup('owner');
    expect((await handler(new Request(URL_, { method: 'GET' }))).status).toBe(405);
  });

  it('when not configured it answers 500 not configured before any RPC', async () => {
    const { post, world } = setup('owner', { configured: false });
    const res = await post({ mode: 'test', requestId: REQ });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'not configured' });
    expect(world.calls).toEqual([]);
    expect(world.sends).toHaveLength(0);
  });

  it('an unexpected failure is a 500 with no stack or secret', async () => {
    const { deps, post } = (() => {
      const s = setup('owner');
      s.deps.getSettings = async () => {
        throw new Error(`db down ${KEY} ${CRON_SECRET}`);
      };
      return s;
    })();
    void deps;
    const res = await post({ mode: 'test', requestId: REQ });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(CRON_SECRET);
    expect(text).not.toContain(' at ');
  });

  it('no response body holds a secret', async () => {
    const { post, world } = setup('cron');
    world.emailQueue.push(503);
    const res = await post({ mode: 'scheduled' });
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('TEST_SENTINEL');
    expect(text).not.toContain(CRON_SECRET);
  });

  describe('device (a bound tablet) and Drive', () => {
    it('an unauthorized caller gets 401 and nothing runs', async () => {
      const { post, world } = setup(null, { drive: true });
      expect((await post({ mode: 'today' })).status).toBe(401);
      expect(world.uploads).toEqual([]);
    });

    it('a device uploads today so far, without claiming the day or emailing', async () => {
      const { post, world } = setup('device', { drive: true });
      const res = await post({ mode: 'today' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'saved', fileName: 'Test Bakery sales 2026-11-27 (so far 21.31).xlsx' });
      expect(world.uploads).toEqual(['Test Bakery sales 2026-11-27 (so far 21.31).xlsx']);
      expect(world.sends).toHaveLength(0);
      expect(world.rows.filter((r) => r.date === '2026-11-27')).toHaveLength(0);
      expect(world.calls).not.toContain('report_claim');
    });

    it('a device may only ask for today; cron may not', async () => {
      const dev = setup('device', { drive: true });
      expect((await dev.post({ mode: 'scheduled' })).status).toBe(403);
      expect((await dev.post({ mode: 'test', requestId: REQ })).status).toBe(403);
      expect((await dev.post({ mode: 'resend', date: '2026-11-27' })).status).toBe(403);
      expect((await setup('cron', { drive: true }).post({ mode: 'today' })).status).toBe(403);
    });

    it('without Drive the device gets not_configured', async () => {
      const { post, world } = setup('device');
      const res = await post({ mode: 'today' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'not_configured' });
      expect(world.calls).toEqual([]);
    });

    it('the 7th device run in a day is limit_reached, and a failed upload gives its slot back', async () => {
      const { post, world } = setup('device', { drive: true });
      for (let i = 0; i < 6; i++) expect((await (await post({ mode: 'today' })).json()).outcome).toBe('saved');
      expect(await (await post({ mode: 'today' })).json()).toEqual({ outcome: 'limit_reached' });
      expect(world.uploads).toHaveLength(6);

      const f = setup('device', { drive: true });
      f.world.failDrive = true;
      expect((await f.post({ mode: 'today' })).status).toBe(502);
      expect(f.world.deviceRuns.get('2026-11-27')).toBe(0);
    });

    it('Drive alone counts as configured, so a scheduled run needs no Resend settings', async () => {
      const { post, world } = setup('cron', { drive: true, emails: [] });
      const res = await post({ mode: 'scheduled' });
      expect(res.status).toBe(200);
      expect(world.uploads).toEqual(['Test Bakery sales 2026-11-27.xlsx']);
    });
  });
});
