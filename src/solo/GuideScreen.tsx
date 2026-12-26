// The setup guide: a checklist that can be left at any point and taken up again.
import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { BrandLogo, Button, errorBoxClass, Icon } from '../ui';
import { onComputer } from '../counter/native/platform';
import { InstallCard } from '../pwa/InstallCard';
import { useDeps } from '../counter/ui/DepsContext';
import { useShopName } from '../counter/ui/useShopName';
import { useEdition } from '../shared/useEdition';
import { BackupStep } from './BackupStep';
import { KeepDataWarning } from './KeepData';
import { PlannedCounts } from './PlannedCounts';
import { guideSteps, loadProgress, nextStep, saveProgress, type StepId } from './guide';
import { CounterHelp } from '../help/CounterHelp';

export interface GuideActions {
  /** Opens a back-office screen (asks for an owner's or manager's PIN first). */
  openOffice(path: string): void;
  /** Adds the sample menu (asks for the owner's PIN first). */
  addSample(): Promise<void>;
  removeSample(): Promise<void>;
  /** Opens the guided printer set-up (asks for an owner's or manager's PIN first). */
  openPrinter(): void;
  /** To the counter. */
  close(): void;
}

const big = 'min-h-14 text-xl font-semibold';

/** What the chosen step says and offers. */
function StepBody({ id, event, shopName, hasEndedEvent, hasSample, busy, run, actions }: {
  id: StepId;
  event: boolean;
  shopName: string;
  /** An earlier event's menu can be brought back. */
  hasEndedEvent: boolean;
  hasSample: boolean;
  busy: boolean;
  run(job: () => Promise<void>): Promise<void>;
  actions: GuideActions;
}) {
  const deps = useDeps();
  switch (id) {
    case 'shop':
      return (
        <>
          <p className="text-lg">{`Done: your ${event ? 'stall' : 'shop'} is called ${shopName}, and your owner PIN is set.`}</p>
          <Button className={big} onClick={() => actions.openOffice('/settings')}>{event ? 'Change stall details' : 'Change shop details'}</Button>
        </>
      );
    case 'items':
      return (
        <>
          <p className="text-lg">Tap <strong>Add my own items</strong>, then <strong>Add item</strong>. Or start with a sample menu and change it later.</p>
          {event && hasEndedEvent && (
            <p className="text-lg">
              Your last event’s menu is still here. When you start the event, tick <strong>Start from my last event’s menu</strong> to bring
              back its prices and counts.
            </p>
          )}
          <Button variant="primary" className={big} onClick={() => actions.openOffice('/catalog')}>Add my own items</Button>
          {hasSample ? (
            <Button className={big} disabled={busy} onClick={() => void run(actions.removeSample)}>Remove the sample menu</Button>
          ) : (
            <Button className={big} disabled={busy} onClick={() => void run(actions.addSample)}>Start from a sample menu</Button>
          )}
        </>
      );
    case 'staff':
      return (
        <>
          <p className="text-lg">Tap <strong>Add staff</strong>. Give each person their own 6-number PIN.</p>
          <Button variant="primary" className={big} onClick={() => actions.openOffice('/staff')}>Add staff</Button>
        </>
      );
    case 'printer':
      return (
        <>
          <p className="text-lg">Turn the printer on, then tap <strong>Set up my printer</strong>. It takes you through connecting it and a test print.</p>
          <Button variant="primary" className={big} onClick={actions.openPrinter}>Set up my printer</Button>
        </>
      );
    case 'backup':
      return <BackupStep />;
    case 'stock':
      return <PlannedCounts onCounter={actions.close} />;
    case 'qr':
      return (
        <>
          <p className="text-lg">
            Save the QR picture from your bank or e-wallet app, tap <strong>Add my QR picture</strong>, then <strong>Add picture</strong>. TenzPOS
            does not check that money arrived: look at your phone before you tap <strong>Paid</strong>.
          </p>
          <Button variant="primary" className={big} onClick={() => actions.openOffice('/event')}>Add my QR picture</Button>
        </>
      );
    case 'start':
      return (
        <>
          <ol className="list-decimal space-y-2 pl-6 text-lg">
            <li>Tap <strong>Go to the counter</strong> and enter your PIN.</li>
            <li>
              Fill in the event’s name, dates and starting cash, then tap <strong>Start event</strong>. If the till is already open, tap{' '}
              <strong>Event</strong> on the left first.
            </li>
            <li>Each day, count your cash to open the day, and again to close it.</li>
          </ol>
          <Button variant="primary" className={big} onClick={actions.close}>Go to the counter</Button>
        </>
      );
    case 'books':
      return (
        <>
          <p className="text-lg">
            Choose the first day to record and everything from that day is filled in. You can leave it for later: nothing is lost.
            No accountant has checked how TenzPOS does this, so check the figures before you rely on them.
          </p>
          <Button
            variant="primary"
            className={big}
            onClick={() => void run(async () => {
              await saveProgress(deps, { booksSeen: true });
              actions.openOffice('/books');
            })}
          >
            Open bookkeeping
          </Button>
        </>
      );
    case 'sale':
      return (
        <>
          <ol className="list-decimal space-y-2 pl-6 text-lg">
            <li>Tap <strong>Go to the counter</strong> and enter your PIN.</li>
            {event ? (
              <li>
                Tap <strong>No event today: just open the till</strong>, type the cash you have, then tap <strong>Open shift</strong>.
              </li>
            ) : (
              <li>Type the cash you have in the drawer, then tap <strong>Open shift</strong>.</li>
            )}
            <li>Tap an item, tap <strong>Pay</strong>, and choose <strong>Cash</strong>.</li>
            <li>A test sale counts in your reports. To undo it, tap <strong>Transaction</strong>, pick the sale and refund it.</li>
          </ol>
          <Button variant="primary" className={big} onClick={actions.close}>Go to the counter</Button>
        </>
      );
  }
}

export function GuideScreen({ step, onStep, actions }: { step: StepId; onStep: (s: StepId) => void; actions: GuideActions }) {
  const deps = useDeps();
  const shopName = useShopName();
  const edition = useEdition();
  const event = edition === 'event';
  const steps = useLiveQuery(() => guideSteps(deps), [deps, edition]);
  const lastEvent = useLiveQuery(() => deps.db.events.where('status').equals('ended').count(), [deps]);
  const sample = useLiveQuery(async () => (await loadProgress(deps)).sample, [deps]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!steps) return null;
  const current = steps.find((s) => s.id === step) ?? steps[0]!;
  const number = steps.indexOf(current) + 1;

  async function run(job: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await job();
    } catch {
      setError('That did not work. Tap the button again. If it keeps happening, close the app and open it again.');
    } finally {
      setBusy(false);
    }
  }

  async function later() {
    // The page changes at once: after the save, it could undo a tap on another step made in between.
    setError(null);
    onStep(nextStep(steps!, current.id));
    await deps.db.transaction('rw', deps.db.meta, async () => {
      const skipped = (await loadProgress(deps)).skipped;
      await saveProgress(deps, { skipped: [...new Set([...skipped, current.id])] });
    });
  }

  return (
    <main className="h-dvh overflow-y-auto bg-canvas p-6 text-ink">
      <div className="mx-auto max-w-5xl">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <BrandLogo />
          <div className="flex items-center gap-3">
            <CounterHelp screen="counter:guide" staff={null} />
            <Button className={big} onClick={actions.close}>Go to the counter</Button>
          </div>
        </div>
        <h1 className="mt-4 text-3xl font-bold">Setup guide</h1>
        <p className="text-lg text-ink-2">
          {`${steps.filter((s) => s.done).length} of ${steps.length} done. You can leave at any time and come back: tap Setup guide in the menu.`}
        </p>
        {onComputer() && (
          <div className="mt-4 space-y-3">
            <KeepDataWarning onBackup={() => onStep('backup')} />
            <InstallCard />
          </div>
        )}
        <div className="mt-4 grid gap-4 lg:grid-cols-[2fr_3fr]">
          <ol aria-label="Setup steps" className="space-y-2">
            {steps.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={s.id === current.id ? 'step' : undefined}
                  onClick={() => {
                    setError(null);
                    onStep(s.id);
                  }}
                  className={`flex min-h-16 w-full items-center gap-3 rounded-2xl border-2 px-4 py-2 text-left ${s.id === current.id ? 'border-primary bg-raised' : 'border-line bg-surface'}`}
                >
                  <span aria-hidden="true" className={`grid h-9 w-9 shrink-0 place-items-center rounded-full border-2 text-lg font-bold ${s.done ? 'border-live text-live' : 'border-line'}`}>
                    {s.done ? <Icon name="check" className="h-5 w-5" /> : i + 1}
                  </span>
                  <span className="flex-1 text-lg font-semibold">{s.title}</span>
                  <span className="text-base text-ink-3">{s.done ? 'Done' : s.skipped ? 'Later' : 'Not done'}</span>
                </button>
              </li>
            ))}
          </ol>
          <section aria-label={current.title} className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
            <p className="text-base text-ink-2">{`Step ${number} of ${steps.length}`}</p>
            <h2 className="text-2xl font-bold">{current.title}</h2>
            <p className="text-lg text-ink-2">{`Why this matters: ${current.why}`}</p>
            {current.done && current.id !== 'shop' && <p role="status" className="text-lg font-semibold text-live">This step is done.</p>}
            <StepBody
              id={current.id} event={event} shopName={shopName} hasEndedEvent={!!lastEvent} hasSample={!!sample} busy={busy}
              run={run} actions={actions}
            />
            <p role="alert" className={`min-h-6 text-lg ${error ? errorBoxClass : ''}`}>{error}</p>
            {!current.done ? (
              <Button className={big} onClick={() => void later()}>Do this later</Button>
            ) : (
              <Button className={big} onClick={() => onStep(nextStep(steps, current.id))}>Next step</Button>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
