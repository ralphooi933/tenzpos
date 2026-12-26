import type { SupabaseClient } from '@supabase/supabase-js';
import type { LatestRelease } from './types';

interface ReleaseRow {
  version: string;
  bundle_url: string;
  sha256: string;
  min_native_build: number;
  apk_url: string | null;
}

/** The newest published release, or null when there is none. Throws on an RPC error. */
export async function fetchLatestRelease(client: SupabaseClient): Promise<LatestRelease | null> {
  const { data, error } = await client.rpc('latest_app_release');
  if (error) throw error;
  if (!data) return null;
  const r = data as ReleaseRow;
  return { version: r.version, bundleUrl: r.bundle_url, sha256: r.sha256, minNativeBuild: Number(r.min_native_build), apkUrl: r.apk_url ?? null };
}
