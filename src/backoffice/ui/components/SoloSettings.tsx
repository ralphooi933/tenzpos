// Settings in Solo mode: today's figures (there is no daily email) and how much room the shop's data takes.
import { useEffect, useState } from 'react';
import { deviceWord, onComputer } from '../../../counter/native/platform';
import { deletesShop, mayDelete } from '../../../solo/persist';
import { errorBoxClass, Panel } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';

const megabytes = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`);

export function SoloSettings() {
  const { solo } = useBoDeps();
  const [info, setInfo] = useState<Awaited<ReturnType<NonNullable<typeof solo>['storage']>> | null>(null);
  useEffect(() => {
    let live = true;
    solo?.storage().then((s) => live && setInfo(s), () => undefined);
    return () => {
      live = false;
    };
  }, [solo]);
  return (
    <div className="mt-4 grid max-w-2xl gap-4">
      <Panel className="space-y-2 p-4">
        <h2 className="text-lg font-bold">Today&apos;s report</h2>
        <p className="text-base text-ink-2">There is no daily email on a single {deviceWord()}. Today&apos;s sales are on the Home page.</p>
        <a href="#/dashboard" className="inline-flex min-h-12 items-center rounded-lg border border-line px-4 font-semibold">
          Open today&apos;s report
        </a>
      </Panel>
      {info && (
        <Panel className="space-y-2 p-4">
          <h2 className="text-lg font-bold">{`Space on this ${deviceWord()}`}</h2>
          <p className="text-base">
            {`Your shop's data: ${megabytes(info.dataBytes)}`}
            {info.freeBytes === null ? '' : `. Space left for the app: ${megabytes(info.freeBytes)}`}
          </p>
          {onComputer() && (
            <>
              {info.usedBytes !== null && info.quotaBytes !== null && (
                <>
                  <meter aria-label="Browser storage used" className="h-4 w-full" min={0} max={info.quotaBytes} value={info.usedBytes} />
                  <p className="text-base">{`TenzPOS uses ${megabytes(info.usedBytes)} of the ${megabytes(info.quotaBytes)} this ${deviceWord() === 'computer' ? 'browser' : deviceWord()} allows.`}</p>
                </>
              )}
              {info.kept === true ? (
                <p className="text-base">{`The ${deviceWord() === 'computer' ? 'browser' : deviceWord()} has agreed to keep your shop’s data when the ${deviceWord() === 'computer' ? 'disk' : 'storage'} is full.`}</p>
              ) : (
                <p role="alert" className={`text-base font-semibold ${errorBoxClass}`}>{mayDelete()}</p>
              )}
              <p className="text-base font-semibold text-warn">{deletesShop()}</p>
            </>
          )}
          {info.warning && (
            <p role="alert" className={`text-base font-semibold ${errorBoxClass}`}>
              {info.warning}
            </p>
          )}
        </Panel>
      )}
    </div>
  );
}
