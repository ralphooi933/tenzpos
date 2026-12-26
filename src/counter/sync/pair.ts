// Trades the one-time code from the back office's Devices page for this tablet's login (Edge Function device-pair).
import { ValidationError } from '../services/errors';

export interface PairedLogin {
  email: string;
  password: string;
  deviceId: string;
  shopName: string;
}

export async function redeemPairingCode(url: string, anonKey: string, code: string, doFetch: typeof fetch = fetch): Promise<PairedLogin> {
  let res: Response;
  try {
    res = await doFetch(`${url.replace(/\/+$/, '')}/functions/v1/device-pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: anonKey, authorization: `Bearer ${anonKey}` },
      body: JSON.stringify({ action: 'redeem', code }),
    });
  } catch {
    throw new ValidationError('Cannot reach the server. Check the Server URL and the internet connection.');
  }
  const body = (await res.json().catch(() => null)) as (Partial<PairedLogin> & { error?: string }) | null;
  if (!res.ok || !body?.email || !body.password || !body.deviceId) {
    throw new ValidationError(body?.error ?? 'The server could not pair this tablet. Try again.');
  }
  return { email: body.email, password: body.password, deviceId: body.deviceId, shopName: body.shopName ?? '' };
}
