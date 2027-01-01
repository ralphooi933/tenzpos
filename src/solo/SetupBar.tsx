// The setup, shown over the real back-office pages: which step this is, what to tap, and the way on. The button to tap is
// marked on the page itself (data-guide); once the step is done, "Next step" is the one that is marked.
import { useEffect, useReducer, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { PGlite } from '@electric-sql/pglite';
import { useDeps } from '../counter/ui/DepsContext';
import { useEdition } from '../shared/useEdition';
import { Button, Icon } from '../ui';
import { guideSteps, loadProgress, officeCounts, type OfficeCounts, type StepId } from './guide';

export interface SetupActions {
  /** Opens the step on its own page. */
  open(id: StepId): void;
  /** Leaves this step (it is marked "Later" when it is not done) and opens the next one. */
  next(id: StepId): Promise<void>;
  /** Puts the bar away. The setup can be opened again. */
  close(): void;
  /** Tells the bar that something was saved. Returns the way to stop listening. */
  onSaved(changed: () => void): () => void;
}

export function SetupBar({ db, path, actions }: { db: PGlite; path: string; actions: SetupActions }) {
  const deps = useDeps();
  const edition = useEdition();
  const [saves, saved] = useReducer((n: number) => n + 1, 0);
  const [listing, setListing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => actions.onSaved(saved), [actions]);
  const [office, setOffice] = useState<OfficeCounts>();
  useEffect(() => {
    let live = true;
    officeCounts(db).then((c) => live && setOffice(c), () => undefined);
    return () => {
      live = false;
    };
  }, [db, path, saves]);
  const state = useLiveQuery(
    async () => (office ? { progress: await loadProgress(deps), steps: await guideSteps(deps, office) } : undefined),
    [deps, edition, office],
  );
  const open = state?.progress.open === true;
  const steps = state?.steps ?? [];
  const at = Math.max(0, steps.findIndex((s) => s.id === state?.progress.step));
  const step = steps[at];
  const here = step?.path === path;
  const mark = open && step && here && !step.done ? step.id : null;
  // On the page's root, so that it reaches the buttons of any page and stops with the bar.
  useEffect(() => {
    if (!mark) return;
    document.documentElement.dataset.setup = mark;
    return () => {
      delete document.documentElement.dataset.setup;
    };
  }, [mark]);
  if (!open || !step) return null;

  const next = async () => {
    setBusy(true);
    try {
      await actions.next(step.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Setup" className="border-b-2 border-live bg-surface px-3 py-3 sm:px-6 print:hidden">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span aria-hidden="true" className={`grid h-11 w-11 shrink-0 place-items-center rounded-full text-lg font-bold ${step.done ? 'bg-live text-on-strong' : 'border-2 border-live text-live'}`}>
          {step.done ? <Icon name="check" /> : at + 1}
        </span>
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-lg font-bold">{`Step ${at + 1} of ${steps.length}: ${step.title}${step.optional ? ' (optional)' : ''}`}</h2>
          <p role="status" className="text-base text-ink-2">{step.done ? 'This step is done. Well done!' : step.how}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {step.done ? (
            <Button variant="primary" disabled={busy} onClick={() => void next()} className="guide-here">Next step</Button>
          ) : (
            <>
              {!here && (
                <Button variant="primary" onClick={() => actions.open(step.id)} className="guide-here">
                  {step.path === null ? 'Go to the counter' : 'Take me there'}
                </Button>
              )}
              <Button disabled={busy} onClick={() => void next()}>{step.optional ? 'Skip' : 'Do this later'}</Button>
            </>
          )}
          <Button variant="ghost" aria-expanded={listing} onClick={() => setListing(!listing)}>All steps</Button>
          <Button variant="ghost" onClick={actions.close}>Close setup</Button>
        </div>
      </div>
      {listing && (
        <ol aria-label="Setup steps" className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map((s, i) => (
            <li key={s.id}>
              <button
                type="button"
                aria-current={s.id === step.id ? 'step' : undefined}
                onClick={() => {
                  setListing(false);
                  actions.open(s.id);
                }}
                className={`flex min-h-14 w-full items-center gap-3 rounded-xl border-2 px-3 py-2 text-left ${s.id === step.id ? 'border-live bg-raised' : 'border-line bg-surface hover:border-live'}`}
              >
                <span aria-hidden="true" className={`grid h-7 w-7 shrink-0 place-items-center rounded-full border-2 text-sm font-bold ${s.done ? 'border-live text-live' : 'border-line'}`}>
                  {s.done ? <Icon name="check" className="h-4 w-4" /> : i + 1}
                </span>
                <span className="flex-1 text-base font-semibold">{s.title}</span>
                <span className="text-sm text-ink-3">{s.done ? 'Done' : s.skipped ? 'Later' : ''}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
