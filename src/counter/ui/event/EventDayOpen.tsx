import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { toMyt } from '../../../domain';
import { Button } from '../../../ui';
import type { Staff } from '../../db/schema';
import { eventDayNumber, runningEvent } from '../../services/events';
import { useDeps } from '../DepsContext';
import { OpenShift } from '../screens/OpenShift';
import { EndEventButton } from './EndEventButton';
import { EventStart } from './EventStart';

/** What an event counter shows with no day open: start an event, or open (or end) today's day of the one that is on. */
export function EventDayOpen({ staff, onLock, beforeOpen }: { staff: Staff; onLock: () => void; beforeOpen: () => Promise<void> }) {
  const deps = useDeps();
  const [skip, setSkip] = useState(false);
  const event = useLiveQuery(() => runningEvent(deps), [deps]);
  if (event === undefined) return <div className="min-h-screen bg-canvas" />;
  if (event === null && !skip) {
    return (
      <main className="flex h-screen flex-col items-center gap-3 overflow-y-auto bg-canvas p-6">
        <EventStart staff={staff} />
        <div className="flex gap-3">
          <Button size="lg" onClick={onLock} className="text-lg font-semibold">
            Lock
          </Button>
          <Button variant="ghost" size="lg" onClick={() => setSkip(true)} className="text-lg font-semibold">
            No event today: just open the till
          </Button>
        </div>
      </main>
    );
  }
  if (event === null) return <OpenShift staff={staff} onLock={onLock} beforeOpen={beforeOpen} />;
  return (
    <div className="relative">
      <OpenShift
        key={event.id}
        staff={staff}
        onLock={onLock}
        beforeOpen={beforeOpen}
        initialFloatSen={event.floatSen}
        title={`${event.name}: day ${eventDayNumber(event, toMyt(deps.now()).dateISO)}`}
        hint="Count the cash in your box, then open the day"
        button="Open the day"
      />
      <div className="absolute right-4 top-4">
        <EndEventButton staff={staff} shiftOpen={false} />
      </div>
    </div>
  );
}
