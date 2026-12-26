// The counter's "?": who is reading (from the signed-in person) and where an unanswered question goes.
import { useMemo } from 'react';
import type { Staff } from '../counter/db/schema';
import { useSync } from '../counter/ui/SyncContext';
import { appMode } from '../shared/mode';
import type { Reader } from './content';
import { HelpButton } from './HelpButton';

export function CounterHelp({ screen, staff, className }: { screen: string; staff: Staff | null; className?: string }) {
  const { client } = useSync();
  const { run, edition } = appMode();
  const selfhost = import.meta.env.VITE_BILLING_MODE === 'selfhost';
  const reader: Reader = {
    run: run === 'device' ? 'solo' : selfhost ? 'selfhost' : 'hosted',
    edition,
    // At the PIN screen nobody is signed in, and that is where an owner who forgot the PIN or needs a backup asks. The
    // articles are the same words for every shop, so showing the owner's gives nothing away.
    role: !staff || staff.role === 'owner' ? 'owner' : 'cashier',
  };
  const hosted = reader.run === 'hosted';
  const send = useMemo(
    () =>
      hosted && client
        ? async (question: string) => {
            const { error } = await client.rpc('help_question', { p: { question } });
            if (error) throw new Error(error.message);
          }
        : null,
    [hosted, client],
  );
  return <HelpButton screen={screen} reader={reader} send={send} className={className} />;
}
