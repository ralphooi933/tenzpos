import { describe, expect, it } from 'vitest';
import { DriveError, driveFileName, driveSoFarName, uploadToDrive } from '../../supabase/functions/_shared/report/drive.ts';

const URL_ = 'https://script.google.com/macros/s/SECRET_DEPLOYMENT_ID/exec';
const TOKEN = 'tok_SENTINEL_SECRET_VALUE';
const bytes = new Uint8Array([1, 2, 3, 250]);

const fakeFetch = (res: () => Response | Promise<Response>, seen: { init?: RequestInit; url?: string } = {}): typeof fetch =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url);
    seen.init = init;
    return res();
  }) as typeof fetch;

const up = (f: typeof fetch) => uploadToDrive({ url: URL_, token: TOKEN, fileName: 'a.xlsx', bytes, fetch: f });

async function failure(f: typeof fetch): Promise<DriveError> {
  try {
    await up(f);
  } catch (e) {
    return e as DriveError;
  }
  throw new Error('expected a failure');
}

describe('uploadToDrive', () => {
  it('posts { token, fileName, base64 } and returns the file id', async () => {
    const seen: { init?: RequestInit; url?: string } = {};
    const out = await up(fakeFetch(() => new Response(JSON.stringify({ ok: true, fileId: 'F1' })), seen));
    expect(out).toEqual({ fileId: 'F1' });
    expect(seen.init?.method).toBe('POST');
    expect(seen.init?.redirect).toBe('follow');
    expect(JSON.parse(String(seen.init?.body))).toEqual({ token: TOKEN, fileName: 'a.xlsx', base64: 'AQID+g==' });
  });

  it('accepts the answer that follows the Apps Script 302 (a 200 from the redirected URL)', async () => {
    const res = new Response(JSON.stringify({ ok: true, fileId: 'F2' }), { status: 200 });
    Object.defineProperty(res, 'redirected', { value: true });
    expect(await up(fakeFetch(() => res))).toEqual({ fileId: 'F2' });
  });

  it('refuses ok:false, a missing fileId, a non-200, non-JSON and a network error, without leaking secrets', async () => {
    const cases: Array<() => Response | Promise<Response>> = [
      () => new Response(JSON.stringify({ ok: false, error: 'unauthorized' })),
      () => new Response(JSON.stringify({ ok: true })),
      () => new Response('nope', { status: 500 }),
      () => new Response('<html>login</html>'),
      () => {
        throw new TypeError(`fetch failed for ${URL_} with ${TOKEN}`);
      },
    ];
    for (const c of cases) {
      const e = await failure(fakeFetch(c));
      expect(e).toBeInstanceOf(DriveError);
      expect(e.message).toMatch(/^drive: /);
      expect(e.message).not.toContain(TOKEN);
      expect(e.message).not.toContain('SECRET_DEPLOYMENT_ID');
    }
  });

  it('keeps path characters out of the file name and never leaves it blank', () => {
    expect(driveFileName('A/B: "C"', '2026-12-06')).toBe('A B C sales 2026-12-06.xlsx');
    expect(driveFileName('  ', '2026-12-06')).toBe('TenzPOS sales 2026-12-06.xlsx');
  });

  it('names the files', () => {
    expect(driveFileName('Kedai Ali', '2026-12-06')).toBe('Kedai Ali sales 2026-12-06.xlsx');
    expect(driveSoFarName('Kedai Ali', '2026-12-06', new Date('2026-12-06T07:42:00Z'))).toBe('Kedai Ali sales 2026-12-06 (so far 15.42).xlsx');
  });
});
