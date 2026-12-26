import { describe, expect, it } from 'vitest';
import { decideUpdate } from '../../../src/counter/update/decide';
import type { LatestRelease, UpdateState } from '../../../src/counter/update/types';

const rel = (version: string, minNativeBuild = 1): LatestRelease => ({ version, bundleUrl: 'u', sha256: 'h', minNativeBuild, apkUrl: 'apk' });
const base: UpdateState = { currentVersion: '1.0.0', nativeBuild: 1, latest: rel('1.1.0'), downloaded: null, signedIn: false, safe: true };

describe('decideUpdate', () => {
  it('none without a release', () => expect(decideUpdate({ ...base, latest: null })).toEqual({ kind: 'none' }));
  it('none for the same version', () => expect(decideUpdate({ ...base, latest: rel('1.0.0') })).toEqual({ kind: 'none' }));
  it('none for an older release', () => expect(decideUpdate({ ...base, latest: rel('0.9.0') })).toEqual({ kind: 'none' }));
  it('native-needed when the build is too old', () =>
    expect(decideUpdate({ ...base, latest: rel('1.1.0', 5) })).toEqual({ kind: 'native-needed', version: '1.1.0', apkUrl: 'apk' }));
  it('download when newer and not downloaded', () => expect(decideUpdate(base)).toEqual({ kind: 'download', release: rel('1.1.0') }));
  it('none when the downloaded bundle failed', () =>
    expect(decideUpdate({ ...base, downloaded: { id: 'b', version: '1.1.0', failed: true } })).toEqual({ kind: 'none' }));
  it('ready while signed in', () =>
    expect(decideUpdate({ ...base, signedIn: true, downloaded: { id: 'b', version: '1.1.0', failed: false } })).toEqual({ kind: 'ready', version: '1.1.0' }));
  it('ready when locked but unsafe', () =>
    expect(decideUpdate({ ...base, safe: false, downloaded: { id: 'b', version: '1.1.0', failed: false } })).toEqual({ kind: 'ready', version: '1.1.0' }));
  it('apply when locked and safe', () =>
    expect(decideUpdate({ ...base, downloaded: { id: 'b', version: '1.1.0', failed: false } })).toEqual({ kind: 'apply', bundleId: 'b', version: '1.1.0' }));
  it('compares numerically: 1.0.10 is newer than 1.0.9', () =>
    expect(decideUpdate({ ...base, currentVersion: '1.0.9', latest: rel('1.0.10') })).toEqual({ kind: 'download', release: rel('1.0.10') }));
  it('downloads again when the stored bundle is an older version', () =>
    expect(decideUpdate({ ...base, downloaded: { id: 'b', version: '1.0.5', failed: false } })).toEqual({ kind: 'download', release: rel('1.1.0') }));
});
