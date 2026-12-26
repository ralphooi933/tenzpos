import { DriveError } from '../../supabase/functions/_shared/report/drive.ts';
import { createResendClient, type EmailMessage } from '../../supabase/functions/_shared/report/resend.ts';
import type { RunDeps } from '../../supabase/functions/_shared/report/run.ts';
import type { ReportSnapshot } from '../../supabase/functions/_shared/report/types.ts';
import { fullDay } from './fixture.ts';

export const KEY = 're_TEST_SENTINEL_KEY';
export const CRON_SECRET = 'cron_TEST_SENTINEL_SECRET';

export interface Row {
  date: string;
  version: number;
  kind: string;
  status: 'sending' | 'sent' | 'incomplete' | 'failed';
  attempts: number;
  hash: string | null;
  startedAt: number;
  error: string | null;
  response: unknown;
}

/** An in-memory stand-in for report_runs, report_claim, report_finish and report_snapshot (same rules as the SQL). */
export function makeWorld(over: { emails?: string[]; sendTime?: string; now: string; alertEmail?: string; drive?: boolean }) {
  const world = {
    clock: new Date(over.now),
    rows: [] as Row[],
    calls: [] as string[],
    logs: [] as string[],
    sends: [] as EmailMessage[],
    snapshots: new Map<string, ReportSnapshot>(),
    snapshotFor(date: string): ReportSnapshot {
      return world.snapshots.get(date) ?? { ...fullDay, date, summary: { ...fullDay.summary, date } };
    },
    failFinishOnce: false,
    /** What the next Resend calls answer: ok, an HTTP status, or a 409 naming the idempotency problem. */
    emailQueue: [] as Array<'ok' | number | 'conflict' | 'concurrent'>,
    /** Idempotency-Key -> body of the first request, as Resend remembers it. */
    idem: new Map<string, { body: string; id: string }>(),
    emails: over.emails ?? ['owner@example.com', 'partner@example.com'],
    sendTime: over.sendTime ?? '21:30',
    /** When the last failure alert was let through (the report_alerts row). */
    /** Files handed to Drive, in order. */
    uploads: [] as string[],
    /** The per-day tablet run counter (report_device_runs). */
    deviceRuns: new Map<string, number>(),
    failDrive: false,
    lastAlertAt: null as number | null,
    prevAlertAt: null as number | null,
  };

  const fetchMock = (async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body);
    const body = JSON.parse(raw);
    const next = world.emailQueue.shift() ?? 'ok';
    const key = (init?.headers as Record<string, string>)['Idempotency-Key']!;
    world.sends.push({ ...body, idempotencyKey: key, attachments: body.attachments.map((a: { filename: string }) => ({ filename: a.filename, content: new Uint8Array() })) });
    if (next === 'conflict') {
      return new Response(JSON.stringify({ name: 'invalid_idempotent_request', message: `key ${KEY} reused` }), { status: 409 });
    }
    if (next === 'concurrent') {
      return new Response(JSON.stringify({ name: 'concurrent_idempotent_requests', message: 'in flight' }), { status: 409 });
    }
    if (next !== 'ok') return new Response(JSON.stringify({ message: `provider trouble, key ${KEY}` }), { status: next });
    // Resend's rule: the same key with the same payload returns the first answer, with another payload it is a 409.
    const seen = world.idem.get(key);
    if (seen && seen.body !== raw) {
      return new Response(JSON.stringify({ name: 'invalid_idempotent_request', message: 'same key, different payload' }), { status: 409 });
    }
    const id = seen?.id ?? `em_${world.idem.size + 1}`;
    world.idem.set(key, { body: raw, id });
    return new Response(JSON.stringify({ id }), { status: 200 });
  }) as typeof fetch;

  const email = createResendClient({ apiKey: KEY, fetch: fetchMock });

  const latest = (date: string): Row | undefined =>
    world.rows.filter((r) => r.date === date).sort((a, b) => b.version - a.version)[0];

  async function claim(a: Record<string, unknown>): Promise<unknown> {
    await Promise.resolve(); // a real RPC is async, so overlapping runs interleave here
    const date = String(a.p_date);
    const kind = String(a.p_kind);
    const hash = (a.p_data_hash as string | null) ?? null;
    const nowMs = Date.parse(String(a.p_now));
    const no = (reason: string) => ({ claimed: false, version: null, attempts: null, reason });
    const yes = (version: number, attempts: number) => ({ claimed: true, version, attempts, reason: 'claimed' });
    const l = latest(date);
    const fresh = !!l && l.status === 'sending' && l.startedAt > nowMs - 10 * 60_000;
    const delivered = world.rows.some((r) => r.date === date && (r.status === 'sent' || r.status === 'incomplete'));
    const add = (version: number, k: string): void => {
      world.rows.push({ date, version, kind: k, status: 'sending', attempts: 1, hash: null, startedAt: nowMs, error: null, response: null });
    };
    if (kind === 'scheduled') {
      if (delivered) return no('already sent');
      if (!l) {
        if (a.p_allow_new === false) return no('not due');
        add(1, 'scheduled');
        return yes(1, 1);
      }
      if (fresh) return no('in progress');
      if (l.attempts >= 5) return no('gave up');
      l.status = 'sending';
      l.attempts += 1;
      l.startedAt = nowMs;
      l.error = null;
      return yes(l.version, l.attempts);
    }
    const reclaim = (row: Row, capped: boolean) => {
      if (capped && row.attempts >= 5) return no('gave up');
      row.status = 'sending';
      row.attempts += 1;
      row.startedAt = nowMs;
      row.error = null;
      return yes(row.version, row.attempts);
    };
    if (kind === 'updated') {
      if (fresh) return no('in progress');
      // A failed or silent updated/resend row is finished business of its own version.
      if (l && (l.status === 'failed' || l.status === 'sending') && delivered) return reclaim(l, true);
      if (!l || (l.status !== 'sent' && l.status !== 'incomplete') || hash === null || l.hash === hash) return no('unchanged');
      if (l.version >= 4) return no('version cap');
      add(l.version + 1, 'updated');
      return yes(l.version + 1, 1);
    }
    if (fresh) return no('in progress');
    // An owner's resend is explicit, so it ignores the automatic-retry cap.
    if (l && (l.status === 'failed' || l.status === 'sending')) return reclaim(l, false);
    if ((l?.version ?? 0) >= 4) return no('version cap');
    add((l?.version ?? 0) + 1, 'resend');
    return yes((l?.version ?? 0) + 1, 1);
  }

  const deps: RunDeps = {
    // One shop per world, told apart by its first address.
    shopId: over.emails?.[0] ?? 'shop-1',
    now: () => new Date(world.clock),
    from: 'Bakery <reports@example.com>',
    alertEmail: over.alertEmail ?? '',
    getSettings: async () => ({ emails: world.emails, sendTime: world.sendTime }),
    firstReportDate: async () => world.rows.map((r) => r.date).sort()[0] ?? null,
    email,
    ...(over.drive
      ? {
          drive: {
            async upload(fileName: string) {
              if (world.failDrive) throw new DriveError('drive: upload service answered 500');
              world.uploads.push(fileName);
              return { fileId: `F${world.uploads.length}` };
            },
          },
        }
      : {}),
    log: (line) => {
      world.logs.push(line);
    },
    async rpc(name, args) {
      world.calls.push(name);
      if (name === 'report_snapshot') {
        await Promise.resolve();
        return structuredClone(world.snapshotFor(String(args.p_date)));
      }
      if (name === 'report_claim') return claim(args);
      if (name === 'report_test_claim') return world.calls.filter((c) => c === 'report_test_claim').length <= 5;
      if (name === 'report_device_claim') {
        const k = String(args.p_date);
        const n = world.deviceRuns.get(k) ?? 0;
        if (n >= Number(args.p_limit)) return false;
        world.deviceRuns.set(k, n + 1);
        return true;
      }
      if (name === 'report_device_release') {
        const k = String(args.p_date);
        world.deviceRuns.set(k, Math.max((world.deviceRuns.get(k) ?? 0) - 1, 0));
        return null;
      }
      if (name === 'report_alert_claim') {
        await Promise.resolve();
        const at = Date.parse(String(args.p_now));
        if (world.lastAlertAt !== null && world.lastAlertAt > at - 3_600_000) return false;
        world.prevAlertAt = world.lastAlertAt;
        world.lastAlertAt = at;
        return true;
      }
      if (name === 'report_alert_release') {
        if (world.lastAlertAt === Date.parse(String(args.p_now))) world.lastAlertAt = world.prevAlertAt;
        return null;
      }
      if (world.failFinishOnce) {
        world.failFinishOnce = false;
        throw new Error('database unavailable');
      }
      const row = world.rows.find((r) => r.date === args.p_date && r.version === args.p_version);
      if (!row || row.status !== 'sending') throw new Error('rejected: not sending');
      row.status = args.p_status as Row['status'];
      row.hash = (args.p_data_hash as string | null) ?? null;
      row.error = (args.p_error as string | null) ?? null;
      row.response = args.p_response ?? null;
      return null;
    },
  };
  return { world, deps };
}

/** Marks every date from `from` to `to` (inclusive) as already delivered, so a test only exercises the days it is about. */
export function deliveredRows(world: { rows: Row[] }, from: string, to: string): void {
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) {
    world.rows.push({
      date: new Date(t).toISOString().slice(0, 10), version: 1, kind: 'scheduled', status: 'sent', attempts: 1,
      hash: 'seed', startedAt: 0, error: null, response: null,
    });
  }
}
