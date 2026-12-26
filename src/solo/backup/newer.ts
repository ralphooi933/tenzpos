// Is there a backup of this shop newer than the one about to be restored? Only a warning, so anything that cannot be asked is
// left out: the Drive list when it was read, the copies saved on this device, and the shop's own last backup.
import type { Deps } from '../../counter/services/deps';
import type { DriveFile } from './drive';
import type { BackupHeader } from './format';
import type { BackupPlatform } from './platform';
import { loadState } from './service';

export async function newerBackup(deps: Deps, platform: BackupPlatform, header: BackupHeader, inDrive: DriveFile[], existing: boolean): Promise<string | null> {
  const times = inDrive.filter((f) => f.shopId === header.shopId).map((f) => f.createdAt);
  try {
    const tag = `-${header.shopId.slice(0, 8)}-`;
    times.push(...(await platform.files.list()).filter((f) => f.good && f.name.includes(tag)).map((f) => f.createdAt));
    if (existing && (await deps.db.meta.get('shopId'))?.value === header.shopId) {
      const last = (await loadState(deps)).lastGoodAt;
      if (last) times.push(last);
    }
  } catch (e) {
    console.warn(e);
  }
  // A file's own date and the date it was listed with are not to the same second.
  const limit = Date.parse(header.createdAt) + 60_000;
  return times.filter((t) => Date.parse(t) > limit).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}
