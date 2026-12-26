// The new server, signed in as the owner. Kept apart from the tablet's own login and never saved on the tablet: after a
// restart the owner signs in again.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface Address {
  url: string;
  anonKey: string;
}

export interface MoveServer {
  readonly address: Address;
  signIn(email: string, password: string): Promise<void>;
  /** Ends this sign-in here, and stops it being renewed. */
  signOut(): Promise<void>;
  /** True when the account is ready now; false when the server sent an email to confirm it first. */
  signUp(email: string, password: string): Promise<boolean>;
  rpc(name: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Stores a picture at `path` in the shop's picture folder and returns its public address. */
  upload(path: string, file: Blob): Promise<string>;
  /** Calls one of the server's functions. Absent in tests. */
  invoke?(fn: string, body: Record<string, unknown>): Promise<unknown>;
  /** Moves bill photos that arrived inside the shop's data into the server's file storage. Absent in tests. */
  tidyPhotos?(): Promise<void>;
  /** Makes the login for this tablet (the device-pair function). Returns its one-time code. */
  pairCode(shopId: string, deviceId: string): Promise<string>;
}

/** A server's answer in the server's own words ('rejected: ...'), or that it could not be reached. */
export class MoveError extends Error {
  override name = 'MoveError';
}

export const OFFLINE = 'Cannot reach the server. Check the internet connection, then tap the button again. Nothing is lost.';

const plain = (message: string): MoveError =>
  new MoveError(/fetch|network|abort|timeout/i.test(message) ? OFFLINE : message);

export function supabaseServer(address: Address, client: SupabaseClient = createClient(address.url, address.anonKey, {
  auth: { persistSession: false, autoRefreshToken: true, storageKey: 'tenzpos-move' },
})): MoveServer {
  return {
    address,
    async signIn(email, password) {
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw plain(error.message);
    },
    async signOut() {
      // Renewal stops first: a sign-out that cannot reach the server would otherwise be renewed for as long as the page lives.
      await client.auth.stopAutoRefresh();
      await client.auth.signOut({ scope: 'local' });
    },
    async signUp(email, password) {
      const { data, error } = await client.auth.signUp({ email, password });
      if (error) throw plain(error.message);
      return data.session !== null;
    },
    async rpc(name, args = {}) {
      const { data, error } = await client.rpc(name, args);
      if (error) throw plain(error.message);
      return data;
    },
    async upload(path, file) {
      const { error } = await client.storage.from('product-photos').upload(path, file, { upsert: true, contentType: file.type });
      if (error) throw plain(`A picture could not be copied: ${error.message}`);
      return client.storage.from('product-photos').getPublicUrl(path).data.publicUrl;
    },
    async invoke(fn, body) {
      const { data, error } = await client.functions.invoke(fn, { body });
      if (error) {
        const said = (await (error as { context?: Response }).context?.json?.().catch(() => null)) as { error?: string } | null;
        throw plain(said?.error ?? error.message);
      }
      return data;
    },
    async tidyPhotos() {
      for (let round = 0; round < 200; round += 1) {
        const { data, error } = await client.functions.invoke('bill-files', { body: { action: 'tidy' } });
        const r = data as { moved?: number; left?: number } | null;
        if (error || !r?.left || !r.moved) return;
      }
    },
    async pairCode(shopId, deviceId) {
      const { data, error } = await client.functions.invoke('device-pair', {
        body: { action: 'create', shop_id: shopId, device_id: deviceId, kind: 'device' },
      });
      if (error) {
        const body = (await (error as { context?: Response }).context?.json?.().catch(() => null)) as { error?: string } | null;
        throw plain(body?.error ?? error.message);
      }
      return (data as { code: string }).code;
    },
  };
}
