// The HTTP surface of the daily-report function, free of Deno so tests can drive it with Requests.
// Responses carry outcomes only: never an env value, a header or a stack.
import { sha256Hex } from '../bytes.ts';
import { sendAlert } from './alert.ts';
import { DriveError } from './drive.ts';
import { redact, ResendError } from './resend.ts';
import { runResend, runScheduled, runTest, runToday, type RunDeps } from './run.ts';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info, x-shop-id',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });
}

export function createHandler(d: {
  authorize(req: Request): Promise<'cron' | 'owner' | 'device' | null>;
  run: RunDeps;
  /** false when neither Resend (RESEND_API_KEY and REPORT_FROM) nor Drive (DRIVE_WEBHOOK_URL and _TOKEN) is set; the entry computes it. */
  configured?: boolean;
}): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });

    let who: 'cron' | 'owner' | 'device' | null = null;
    try {
      who = await d.authorize(req);
    } catch {
      who = null;
    }
    if (who === null) return json(401, { error: 'unauthorized' });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: 'bad request' });
    }
    const b = body as { mode?: unknown; date?: unknown; requestId?: unknown } | null;
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'bad request' });
    const mode = b.mode;
    if (mode !== 'scheduled' && mode !== 'test' && mode !== 'resend' && mode !== 'today') return json(400, { error: 'bad request' });
    if (mode === 'resend' && typeof b.date !== 'string') return json(400, { error: 'bad request' });
    if (who === 'cron' && mode !== 'scheduled') return json(403, { error: 'forbidden' });
    // A tablet may only ask for today-so-far.
    if (who === 'device' && mode !== 'today') return json(403, { error: 'forbidden' });

    if (mode === 'today' && (d.configured === false || !d.run.drive)) return json(200, { outcome: 'not_configured' });
    if (d.configured === false || (!d.run.from && !d.run.drive)) return json(500, { error: 'not configured' });

    try {
      if (mode === 'today') return json(200, await runToday(d.run));
      if (mode === 'scheduled') return json(200, { outcomes: await runScheduled(d.run) });
      if (mode === 'test') return json(200, await runTest(d.run, b.requestId as string));
      return json(200, { outcome: await runResend(d.run, b.date as string) });
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (message.startsWith('rejected:')) return json(400, { error: redact(message).slice(0, 200) });
      if (e instanceof ResendError || e instanceof DriveError) return json(502, { error: redact(message).slice(0, 300) });
      d.run.log(`daily-report ${mode} failed`);
      // Nobody is watching a scheduled run, so tell the owner. (A test or resend shows its error on screen.)
      if (mode === 'scheduled') await sendAlert(d.run, [`the scheduled run itself failed (${redact(message).slice(0, 200)})`]);
      return json(500, { error: 'run failed' });
    }
  };
}

/** Longest one call may spend going through shops; the rest wait for the next run, fifteen minutes later. */
export const SHOPS_BUDGET_MS = 60_000;

/**
 * The scheduled call, shop after shop. It stops starting new shops once the budget is spent, and each run begins at a
 * different shop, so a long list is never served only from the top.
 */
export async function runShops(shops: string[], now: () => Date, one: (shop: string) => Promise<void>): Promise<{ left: number }> {
  const began = now().getTime();
  const start = shops.length === 0 ? 0 : Math.floor(began / 900_000) % shops.length;
  const order = [...shops.slice(start), ...shops.slice(0, start)];
  for (let i = 0; i < order.length; i++) {
    if (now().getTime() - began >= SHOPS_BUDGET_MS) return { left: order.length - i };
    await one(order[i]!);
  }
  return { left: 0 };
}

/**
 * The yes of someone outside a shop to its reports, from the link in their email: no sign-in, the token is the proof.
 * Null when the request is not one.
 */
export async function confirmRecipient(req: Request, confirm: (tokenHash: string) => Promise<string | null>): Promise<Response | null> {
  if (req.method !== 'POST') return null;
  const b = (await req.clone().json().catch(() => null)) as { mode?: unknown; token?: unknown } | null;
  if (b?.mode !== 'confirm') return null;
  if (typeof b.token !== 'string' || b.token.length < 30 || b.token.length > 100) return json(400, { error: 'bad request' });
  try {
    const shopName = await confirm(await sha256Hex(b.token));
    return shopName === null ? json(400, { error: 'that link is out of date' }) : json(200, { shopName });
  } catch {
    return json(500, { error: 'could not confirm' });
  }
}
