import { useEffect } from 'react';
import { sendBills } from '../../services/billSend';
import { useDeps } from '../DepsContext';
import { useSync } from '../SyncContext';

/** Sends waiting bill photos when the app starts, when the connection returns and every few minutes. Shows nothing. */
export function BillSender() {
  const { transport } = useSync();
  const { db } = useDeps();
  useEffect(() => {
    if (!transport) return;
    // A device without its own store (or a failed send) is tried again next time.
    const go = () => void sendBills(transport, db).catch(() => undefined);
    go();
    const timer = window.setInterval(go, 3 * 60_000);
    window.addEventListener('online', go);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', go);
    };
  }, [transport, db]);
  return null;
}
