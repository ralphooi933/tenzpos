// The back-office home in Solo mode: the setup checklist and a gentle reminder about what is important and unfinished.
import { useEffect, useState } from 'react';
import { Button, Icon, Panel } from '../../../ui';
import type { SoloGuideItem } from '../../deps';
import { useBoDeps } from '../BoDepsContext';
import { deviceWord } from '../../../counter/native/platform';

export function SoloHome() {
  const { solo } = useBoDeps();
  const [state, setState] = useState<{ steps: SoloGuideItem[]; reminderDismissed: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    solo?.guide().then((s) => live && setState(s), () => undefined);
    return () => {
      live = false;
    };
  }, [solo]);
  if (!solo || !state) return null;

  // The owner PIN is set when the shop is made; backup is the other thing a shop must not forget.
  const important = state.steps.filter((s) => (s.id === 'shop' || s.id === 'backup') && !s.done);
  return (
    <div className="mt-3 grid items-start gap-3 lg:grid-cols-2">
      {solo.backup && <div className="lg:col-span-2">{solo.backup()}</div>}
      {important.length > 0 && !state.reminderDismissed && (
        <Panel className="space-y-2 border border-warn p-4">
          <h2 className="text-lg font-bold">Still to do</h2>
          {important.map((s) => (
            <p key={s.id} className="text-base">
              <strong>{s.title}</strong>
              {s.id === 'backup' && `: there is no backup yet, so your records exist only on this ${deviceWord()}. Tap this step below to set it up.`}
            </p>
          ))}
          <Button
            className="min-h-12"
            onClick={() => {
              setState({ ...state, reminderDismissed: true });
              void solo.dismissReminder();
            }}
          >
            Hide this reminder
          </Button>
        </Panel>
      )}
      {state.steps.some((s) => !s.done) && (
      <Panel className="space-y-1 p-4">
        <h2 className="text-lg font-bold">Setup</h2>
        <p className="text-base text-ink-2">{`${state.steps.filter((s) => s.done).length} of ${state.steps.length} done. Tap a step to open it.`}</p>
        <ul>
          {state.steps.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => solo.openGuide(s.id)}
                className="flex min-h-12 w-full items-center gap-3 rounded-lg px-2 text-left text-base hover:bg-raised"
              >
                <span aria-hidden="true" className={`grid h-6 w-6 shrink-0 place-items-center rounded-full border ${s.done ? 'border-live text-live' : 'border-line'}`}>
                  {s.done ? <Icon name="check" className="h-4 w-4" /> : null}
                </span>
                <span className="flex-1">{s.title}</span>
                <span className="text-sm text-ink-3">{s.done ? 'Done' : 'Not done'}</span>
              </button>
            </li>
          ))}
        </ul>
      </Panel>
      )}
    </div>
  );
}
