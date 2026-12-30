// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/billfiles.
// Deploy with --no-verify-jwt: the scheduler calls it with the x-cron-secret header; every other call checks the JWT itself.
import { createClient } from '@supabase/supabase-js';
import { createBillFileHandler } from '../_shared/billfiles/handler.ts';

const env = (name: string): string => Deno.env.get(name) ?? '';
const url = env('SUPABASE_URL');
const admin = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const bucket = () => admin.storage.from('bill-photos');

async function call(client: typeof admin, name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await client.rpc(name, args);
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  return data;
}

Deno.serve(
  createBillFileHandler({
    cronSecret: env('CRON_SECRET'),
    async authenticate(token) {
      const { data, error } = await admin.auth.getUser(token);
      return error || !data.user ? null : { id: data.user.id };
    },
    asUser: (token, name, args, shop) => call(createClient(url, env('SUPABASE_ANON_KEY'), {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}`, ...(shop === undefined ? {} : { 'x-shop-id': shop }) } },
    }), name, args),
    service: (name, args) => call(admin, name, args),
    async put(path, bytes, mime) {
      // Overwriting happens only for a row still pending, with the very bytes its hash names.
      const { error } = await bucket().upload(path, bytes, { contentType: mime, upsert: true });
      if (error) throw new Error(`upload failed: ${error.message}`);
    },
    async get(path) {
      const { data, error } = await bucket().download(path);
      return error || !data ? null : new Uint8Array(await data.arrayBuffer());
    },
    async remove(paths) {
      const { error } = await bucket().remove(paths);
      if (error) throw new Error(`remove failed: ${error.message}`);
    },
    log: (l) => console.log(l),
  }),
);
