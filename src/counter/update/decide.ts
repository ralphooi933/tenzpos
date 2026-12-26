import { compareVersions } from '../../shared/appVersion';
import type { UpdateDecision, UpdateState } from './types';

/** What to do about an update, given everything known right now. Pure. */
export function decideUpdate(s: UpdateState): UpdateDecision {
  const { latest, downloaded } = s;
  if (!latest || compareVersions(latest.version, s.currentVersion) <= 0) return { kind: 'none' };
  if (latest.minNativeBuild > s.nativeBuild) return { kind: 'native-needed', version: latest.version, apkUrl: latest.apkUrl };
  if (downloaded?.version === latest.version) {
    if (downloaded.failed) return { kind: 'none' };
    if (!s.signedIn && s.safe) return { kind: 'apply', bundleId: downloaded.id, version: latest.version };
    return { kind: 'ready', version: latest.version };
  }
  return { kind: 'download', release: latest };
}
