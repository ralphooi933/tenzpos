import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { toMyt } from '../../../domain';
import { Button, errorBoxClass, inputClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { endEvent, runningEvent } from '../../services/events';
import { useApproval } from '../components/Approval';
import { Dialog } from '../components/Dialog';
import { useDeps } from '../DepsContext';

export function EndEventButton({ staff, shiftOpen }: { staff: Staff; shiftOpen: boolean }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const event = useLiveQuery(() => runningEvent(deps), [deps]);
  const today = toMyt(deps.now()).dateISO;
  // Ended after the planned last day: ask which day it really was, so later shop sales stay out of the event's report.
  const late = !!event && today > event.endsOn;
  const [lastDay, setLastDay] = useState<string | null>(null);

  function end() {
    approval.require('stock_in', (by) => {
      endEvent(deps, { staffId: staff.id, ...(by ? { approvedBy: by.id } : {}), ...(late ? { lastDay: lastDay ?? event.endsOn } : {}) })
        .then(() => setAsking(false))
        .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not end the event'));
    });
  }

  return (
    <>
      <Button size="lg" onClick={() => setAsking(true)} className="text-lg font-semibold">
        End the event
      </Button>
      {asking && (
        <Dialog title="End the event?" onClose={() => setAsking(false)}>
          {shiftOpen ? (
            <p className="text-lg text-ink">
              First close today: count the cash. When you sign in again, tap "End the event" on the first screen.
            </p>
          ) : (
            <>
              <p className="mb-4 text-lg text-ink">Your sales are kept. You can start a new event at any time.</p>
              {late && (
                <label className="mb-4 block text-lg font-semibold text-ink-2">
                  Which was the last day of the event?
                  <input
                    type="date"
                    className={`${inputClass} min-h-14 w-full text-xl`}
                    min={event.startsOn}
                    max={today}
                    value={lastDay ?? event.endsOn}
                    onChange={(e) => setLastDay(e.target.value)}
                  />
                </label>
              )}
              <p role="alert" className={`mb-3 min-h-6 text-lg ${error ? errorBoxClass : ''}`}>
                {error}
              </p>
              <Button variant="primary" size="lg" onClick={end} className="w-full text-xl">
                Yes, end it
              </Button>
            </>
          )}
        </Dialog>
      )}
      {approval.dialog}
    </>
  );
}
