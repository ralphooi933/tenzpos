// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/pairing.
// Deploy with --no-verify-jwt: a tablet redeeming its code is not signed in; 'create' checks the caller's JWT itself.
import { createClient } from '@supabase/supabase-js';
import { createPairingHandler } from '../_shared/pairing/handlers.ts';

const env = (name: string): string => Deno.env.get(name) ?? '';
const url = env('SUPABASE_URL');
const admin = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

function fail(what: string, error: { code?: string; message?: string }): never {
  throw Object.assign(new Error(error.message?.startsWith('rejected:') ? error.message : `${what}_failed`), { code: error.code });
}
async function service<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(name, args);
  if (error) fail(name, error);
  return data as T;
}

Deno.serve(
  createPairingHandler({
    emailDomain: env('DEVICE_EMAIL_DOMAIN') || 'devices.tenzpos.invalid',
    async authenticate(token) {
      const { data, error } = await admin.auth.getUser(token);
      return error || !data.user ? null : { id: data.user.id };
    },
    async start(token, shopId, deviceId, kind) {
      // As the caller, so the database sees who is asking.
      const asUser = createClient(url, env('SUPABASE_ANON_KEY'), {
        auth: { persistSession: false },
        global: { headers: { Authorization: `Bearer ${token}` } },
      });
      const { data, error } = await asUser.rpc('bo_pair_start', { p_shop: shopId, p_device_id: deviceId, p_kind: kind });
      if (error) fail('bo_pair_start', error);
      return data as { id: string; userId: string | null };
    },
    async createUser(email, password) {
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error || !data.user) fail('create_user', error ?? {});
      return data.user.id;
    },
    bind: (pairingId, userId, codeHash) => service('device_pair_bind', { p_id: pairingId, p_user: userId, p_code_hash: codeHash }),
    async deleteUser(userId) {
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) fail('delete_user', error);
    },
    redeem: (codeHash, ip) => service('device_pair_redeem', { p_code_hash: codeHash, p_ip: ip }),
    release: async (codeHash) => void (await service('device_pair_release', { p_code_hash: codeHash })),
    async setPassword(userId, password) {
      const { data, error } = await admin.auth.admin.updateUserById(userId, { password });
      if (error || !data.user?.email) fail('set_password', error ?? {});
      return data.user.email!;
    },
    log: (l) => console.log(l),
  }),
);
