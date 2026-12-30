// The device-pair function, free of Deno so vitest drives it. Two calls:
//   {action:'create', shop_id, device_id, kind}  signed-in owner or manager: makes the tablet's login, answers {code, expiresAt}
//   {action:'redeem', code}                      the tablet, not signed in: answers {email, password, deviceId, shopName}
// The database decides who may, rate limits both and audits them (20261225300200_device_pairing.sql).
import { hashCode, newPairingCode, newPassword, normalizeCode } from './code.ts';

export interface PairingDeps {
  /** Domain of the made-up addresses of tablet logins; no mail is ever sent to them. */
  emailDomain: string;
  /** Verifies the Supabase JWT; null when invalid. */
  authenticate(token: string): Promise<{ id: string } | null>;
  /** bo_pair_start, as the caller. Throws with the database's message and code. */
  start(token: string, shopId: string, deviceId: string, kind: string): Promise<{ id: string; userId: string | null }>;
  /** Auth admin: a confirmed user; returns its id. */
  createUser(email: string, password: string): Promise<string>;
  bind(pairingId: string, userId: string, codeHash: string): Promise<{ expiresAt: string; replacedUserId: string | null }>;
  deleteUser(userId: string): Promise<void>;
  redeem(codeHash: string, ip: string): Promise<{ status: 'ok'; userId: string; deviceId: string; shopName: string } | { status: 'bad' | 'limited' | 'slow' }>;
  /** device_pair_release: gives the code back when the login could not be finished. */
  release?(codeHash: string): Promise<void>;
  /** How long a wrong code waits once the whole server is over its limit. */
  sleep?(ms: number): Promise<void>;
  /** Auth admin: sets the password and returns the login's email. */
  setPassword(userId: string, password: string): Promise<string>;
  log?: (line: string) => void;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info, x-shop-id',
  'access-control-allow-methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BAD_CODE = 'That code is wrong, already used or out of date. Make a new one on the Devices page.';
const TOO_MANY = 'Too many tries. Wait a few minutes and try again.';

async function create(req: Request, body: Record<string, unknown>, deps: PairingDeps): Promise<Response> {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token || !(await deps.authenticate(token))) return json(401, { error: 'sign in required' });
  const { shop_id, device_id, kind = 'device' } = body;
  if (typeof shop_id !== 'string' || !UUID.test(shop_id) || typeof device_id !== 'string' || typeof kind !== 'string') {
    return json(400, { error: 'bad payload' });
  }
  let started: { id: string; userId: string | null };
  try {
    started = await deps.start(token, shop_id, device_id, kind);
  } catch (e) {
    const { message = '', code } = e as { message?: string; code?: string };
    if (code === 'PT402') return json(402, { error: 'the subscription has lapsed' });
    const reason = /^rejected:\s*(.*)$/.exec(message)?.[1];
    if (!reason) throw e;
    return json(reason === 'too many pairing codes' ? 429 : 400, { error: reason });
  }
  const made = started.userId ?? (await deps.createUser(`tablet-${crypto.randomUUID()}@${deps.emailDomain}`, newPassword()));
  const code = newPairingCode();
  let bound: { expiresAt: string; replacedUserId: string | null };
  try {
    bound = await deps.bind(started.id, made, await hashCode(normalizeCode(code)!));
  } catch (e) {
    if (!started.userId) await deps.deleteUser(made).catch(() => {}); // no login is left behind unbound
    throw e;
  }
  if (bound.replacedUserId) await deps.deleteUser(bound.replacedUserId).catch(() => deps.log?.('device-pair: old login not deleted'));
  return json(200, { code, expiresAt: bound.expiresAt });
}

const SLOW_MS = 3000;

async function redeem(req: Request, body: Record<string, unknown>, deps: PairingDeps): Promise<Response> {
  // Supabase sits behind Cloudflare, which sets cf-connecting-ip itself. Elsewhere the last x-forwarded-for entry is the
  // one the nearest proxy added (earlier ones are whatever the caller typed); with neither there is no per-address limit.
  // This limit only slows a guesser down; the code's length and its ten minutes are what protect it.
  const ip = (req.headers.get('cf-connecting-ip') ?? (req.headers.get('x-forwarded-for') ?? '').split(',').at(-1)!).trim();
  const code = normalizeCode(body.code);
  const hash = code ? await hashCode(code) : '';
  const r = await deps.redeem(hash, ip);
  if (r.status === 'slow') await (deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(SLOW_MS);
  if (r.status === 'limited' || r.status === 'slow') return json(429, { error: TOO_MANY });
  if (r.status !== 'ok') return json(400, { error: BAD_CODE });
  const password = newPassword();
  let email: string;
  try {
    email = await deps.setPassword(r.userId, password);
  } catch (e) {
    await deps.release?.(hash).catch(() => deps.log?.('device-pair: code not given back'));
    throw e;
  }
  return json(200, { email, password, deviceId: r.deviceId, shopName: r.shopName });
}

export function createPairingHandler(deps: PairingDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    try {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (body?.action === 'create') return await create(req, body, deps);
      if (body?.action === 'redeem') return await redeem(req, body, deps);
      return json(400, { error: 'bad payload' });
    } catch (e) {
      deps.log?.(`device-pair: ${(e as { code?: string }).code ?? (e as Error).message}`);
      return json(500, { error: 'could not pair the tablet' });
    }
  };
}
