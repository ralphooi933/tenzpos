// "There is a newer TenzPOS": only in the free Android app, on the screens before selling.
import { useEffect, useState } from 'react';
import { isNative } from '../counter/native/platform';
import { APP_VERSION } from '../shared/appVersion';
import { Button } from '../ui';
import { askLater, newApk, type NewApk } from './apkUpdate';

export function ApkNotice({ onBackup, check = newApk }: { onBackup: () => void; check?: (current: string) => Promise<NewApk | null> }) {
  const [found, setFound] = useState<NewApk | null>(null);
  useEffect(() => {
    if (!isNative()) return;
    let live = true;
    void check(APP_VERSION).then((f) => live && setFound(f));
    return () => {
      live = false;
    };
  }, [check]);
  if (!found) return null;
  return (
    <section aria-label="App update" className="mb-3 space-y-3 rounded-2xl border-2 border-live bg-surface p-4 text-left text-ink">
      <h2 className="text-lg font-bold">{`A new TenzPOS is ready (${found.version})`}</h2>
      <ol className="list-decimal space-y-1 pl-6 text-base">
        <li>Make a backup first.</li>
        <li>Tap <strong>Get the new version</strong> and download the file that ends in .apk.</li>
        <li>Open the file and tap <strong>Update</strong>.</li>
      </ol>
      <p className="text-base font-semibold text-warn">Do not remove the old app. Removing it deletes your shop from this tablet.</p>
      <div className="flex flex-wrap gap-3">
        <Button variant="primary" onClick={onBackup}>Make a backup</Button>
        <a href={found.url} target="_blank" rel="noopener noreferrer" className="flex min-h-12 items-center rounded-xl border border-line bg-surface px-4 font-semibold hover:bg-raised">
          Get the new version
        </a>
        <Button
          variant="ghost"
          onClick={() => {
            askLater();
            setFound(null);
          }}
        >
          Later
        </Button>
      </div>
    </section>
  );
}
