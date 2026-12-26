// The very first screen of a new tablet: two plain questions. (No on-device server code is loaded here.)
import { useState } from 'react';
import { BrandLogo } from '../ui';
import type { AppMode, Edition } from '../shared/mode';

function Choice({ title, detail, onClick }: { title: string; detail: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-24 w-full flex-col items-start gap-1 rounded-2xl border-2 border-line bg-surface p-5 text-left hover:border-primary hover:bg-raised"
    >
      <span className="text-2xl font-bold text-ink">{title}</span>
      <span className="text-lg text-ink-2">{detail}</span>
    </button>
  );
}

export function FirstChoice({ onChoose, onRestore, computer = false, problem = null }: {
  onChoose: (mode: AppMode) => void;
  onRestore?: () => void;
  /** In a desktop browser. */
  computer?: boolean;
  /** Why this browser cannot hold a shop, when it cannot. */
  problem?: string | null;
}) {
  const [edition, setEdition] = useState<Edition | null>(null);
  return (
    <main className="min-h-dvh overflow-y-auto bg-canvas p-6 text-ink">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
        <BrandLogo className="mx-auto" />
        {edition === null ? (
          <>
            <h1 className="text-center text-3xl font-bold">What will you use TenzPOS for?</h1>
            <Choice title="A shop or restaurant" detail="You sell at the same place, week after week." onClick={() => setEdition('full')} />
            <Choice title="An event or market stall" detail="A bazaar, fair or pop-up for a few days." onClick={() => setEdition('event')} />
            {onRestore && (
              <Choice title="Restore my shop from a backup" detail="You used TenzPOS before and have a backup." onClick={onRestore} />
            )}
          </>
        ) : (
          <>
            <h1 className="text-center text-3xl font-bold">Where should your shop’s data live?</h1>
            {edition === 'event' && (
              <p className="text-center text-lg text-ink-2">Event gives you big buttons and quick cash and QR payment.</p>
            )}
            {problem ? (
              <div role="alert" className="rounded-2xl border-2 border-warn p-5">
                <p className="text-2xl font-bold">On this computer (free) does not work in this browser</p>
                <p className="text-lg text-ink-2">{problem}</p>
              </div>
            ) : (
              <Choice
                title={computer ? 'On this computer (free)' : 'On this device (free)'}
                detail={
                  computer
                    ? 'No account or email needed. Everything stays in this browser on this computer, and it works without internet once installed.'
                    : 'No account, no email, no internet needed. Everything stays on this tablet.'
                }
                onClick={() => onChoose({ edition, run: 'device' })}
              />
            )}
            <Choice
              title="On a server"
              detail={
                edition === 'event'
                  ? 'You already have an online TenzPOS shop and a tablet login. The owner also chooses Event in the back office, under Settings.'
                  : 'You already have an online TenzPOS shop and a tablet login for it.'
              }
              onClick={() => onChoose({ edition, run: 'server' })}
            />
            <button type="button" onClick={() => setEdition(null)} className="min-h-12 self-center px-4 text-lg font-semibold text-ink-2 underline">
              Back
            </button>
          </>
        )}
      </div>
    </main>
  );
}
