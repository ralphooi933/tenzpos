// Edge Function entry: wires the tested modules in _shared/report to supabase-js and Deno.serve.
// Excluded from tsc (Deno global, npm: specifiers); every branch here is a call into a checked module.
import { createClient } from '@supabase/supabase-js';
import { sameSecret } from '../_shared/bytes.ts';
import { uploadToDrive } from '../_shared/report/drive.ts';
import { driveEnabled } from '../_shared/report/driveGate.ts';
import { confirmRecipient, createHandler, runShops } from '../_shared/report/handler.ts';
import { createResendClient } from '../_shared/report/resend.ts';

const env = (name: string): string => Deno.env.get(name) ?? '';
const supabaseUrl = env('SUPABASE_URL');
const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');
const apiKey = env('RESEND_API_KEY');
const from = env('REPORT_FROM');
const cronSecret = env('CRON_SECRET');
const driveUrl = env('DRIVE_WEBHOOK_URL');
const driveToken = env('DRIVE_WEBHOOK_TOKEN');
const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

const billingMode = await admin.rpc('deployment_billing_mode').then((r) => (r.error ? null : (r.data as string)));
// One set of Drive secrets serves the whole server, so a hosted server never uses them (see driveGate.ts).
const driveOn = await driveEnabled({ url: driveUrl, token: driveToken, envBillingMode: env('BILLING_MODE') }, async () => billingMode);

type Who = 'cron' | 'owner' | 'device';

/** Who is calling, and for owner and tablet logins, which shop they are in. A cron call is for every shop. */
async function authorize(req: Request): Promise<{ who: Who; shop: string | null } | null> {
  const secret = req.headers.get('x-cron-secret');
  if (secret !== null) return cronSecret !== '' && (await sameSecret(secret, cronSecret)) ? { who: 'cron', shop: null } : null;

  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return null;
  const { data, error } = await admin.auth.getUser(bearer);
  if (error || !data.user) return null;
  // bo_whoami() reads the caller from the JWT, so ask as the caller, not as the service role.
  const asUser = createClient(supabaseUrl, env('SUPABASE_ANON_KEY'), {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const who = await asUser.rpc('bo_whoami');
  const w = who.error ? null : (who.data as { role?: string; shopId?: string | null } | null);
  // The shop is the caller's active shop (a tablet's own shop): never taken from the request body.
  if (w?.role === 'owner' && typeof w.shopId === 'string') return { who: 'owner', shop: w.shopId };
  // A bound tablet: require_device() is how every sync_* call identifies it (app_users role 'device', not revoked).
  const dev = await asUser.rpc('require_device');
  if (!dev.error && typeof dev.data === 'string' && dev.data !== '' && typeof w?.shopId === 'string') {
    return { who: 'device', shop: w.shopId };
  }
  return null;
}

// A self-hosted server mails from its own account to whoever its owner lists; the hosted one is shared by every shop.
const selfhost = billingMode === 'selfhost';

/** The run dependencies for one shop: its settings, its history, and the shop id on every report call. */
function depsFor(shop: string) {
  return {
    now: () => new Date(),
    from,
    shopId: shop,
    appUrl: env('APP_URL'),
    async shopName() {
      const { data } = await admin.from('shops').select('name').eq('id', shop).maybeSingle();
      return (data?.name as string | undefined) ?? null;
    },
    ...(selfhost
      ? {}
      : {
          async recipients() {
            const { data, error } = await admin.rpc('report_recipients', { p_shop: shop });
            if (error) throw new Error('could not read report recipients');
            return data as { own: string[]; confirmed: string[]; unconfirmed: string[] };
          },
        }),
    alertEmail: env('ALERT_EMAIL'),
    email: createResendClient({ apiKey, fetch }),
    ...(driveOn
      ? { drive: { upload: (fileName: string, bytes: Uint8Array) => uploadToDrive({ url: driveUrl, token: driveToken, fileName, bytes, fetch }) } }
      : {}),
    log: (line: string) => console.log(line),
    async getSettings() {
      const { data, error } = await admin.from('report_settings').select('emails, send_time').eq('shop_id', shop).maybeSingle();
      if (error) throw new Error('could not read report settings');
      return { emails: data?.emails ?? [], sendTime: data?.send_time ?? '21:30' };
    },
    async firstReportDate() {
      const { data, error } = await admin
        .from('report_runs')
        .select('business_date')
        .eq('shop_id', shop)
        .order('business_date', { ascending: true })
        .limit(1);
      if (error) throw new Error('could not read report history');
      return data?.[0]?.business_date ?? null;
    },
    async rpc(name: string, args: Record<string, unknown>) {
      // Every report function takes the shop first.
      const { data, error } = await admin.rpc(name, name.startsWith('report_') ? { p_shop: shop, ...args } : args);
      if (error) throw new Error(`${name} failed: ${error.message}`);
      return data;
    },
  };
}

const configured = driveOn || (apiKey !== '' && from !== '');
const handlerFor = (who: Who, shop: string) =>
  createHandler({ authorize: async () => who, configured, run: depsFor(shop) });
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

Deno.serve(async (req) => {
  // CORS preflight and wrong methods are answered here, before any handler (or identity) exists.
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info, x-shop-id',
      },
    });
  }
  if (req.method !== 'POST') return reply(405, { error: 'method not allowed' });
  const confirmed = await confirmRecipient(req, async (tokenHash) => {
    const { data, error } = await admin.rpc('report_confirm', { p_token_hash: tokenHash });
    if (error) throw new Error('report_confirm failed');
    return data as string | null;
  });
  if (confirmed) return confirmed;
  let caller: Awaited<ReturnType<typeof authorize>> = null;
  try {
    caller = await authorize(req);
  } catch {
    caller = null;
  }
  if (caller === null) return reply(401, { error: 'unauthorized' });
  if (caller.who !== 'cron') {
    // The window that asked shows another shop than the caller now works in: send nothing.
    const shown = req.headers.get('x-shop-id');
    if (shown !== null && shown.toLowerCase() !== caller.shop) {
      return new Response(JSON.stringify({ error: 'You switched to another shop in another window. Reload this page.' }), {
        status: 409,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      });
    }
    return handlerFor(caller.who, caller.shop!)(req);
  }

  // The schedule runs the report for every shop that can still sync; one shop failing does not stop the others.
  const { data, error } = await admin.rpc('list_active_shops');
  if (error) return reply(500, { error: 'run failed' });
  const outcomes: unknown[] = [];
  let failed = 0;
  const { left } = await runShops((data ?? []) as string[], () => new Date(), async (shop) => {
    const res = await handlerFor('cron', shop)(req.clone());
    const body = (await res.json().catch(() => null)) as { outcomes?: unknown[] } | null;
    if (res.status === 200 && Array.isArray(body?.outcomes)) outcomes.push(...body.outcomes);
    else failed++;
  });
  return reply(200, { outcomes, shops: ((data ?? []) as string[]).length, failed, left });
});
