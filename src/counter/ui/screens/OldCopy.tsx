// On a tablet that moved from Solo to a server: what is still only here (photos of the old records, and receipt photos or
// pages that were waiting to be sent), and the button that removes the old records.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { queued, dropSend, type QueuedSend } from '../../../shared/billQueue';
import type { Moved } from '../../../solo/move/afterSwitch';
import { finishQueueMove, noteLeft } from '../../../solo/move/afterSwitch';
import type { MoveServer, Address } from '../../../solo/move/server';
import { Button, errorBoxClass, inputClass } from '../../../ui';
import { useDeps } from '../DepsContext';

export function OldCopy({ makeServer }: { makeServer?: (address: Address) => MoveServer } = {}) {
  const deps = useDeps();
  const moved = useLiveQuery(async () => (await deps.db.meta.get('soloMoved'))?.value as Moved | undefined, [deps]);
  // Receipt photos and bill pages from the Solo back office: this tablet has none, so they are dealt with here.
  const waiting = useLiveQuery(async () => {
    const shop = (await deps.db.meta.get('shopId'))?.value;
    if ((await deps.db.meta.get('appMode') as { value?: { run?: string } } | undefined)?.value?.run === 'device') return [];
    return (await queued()).filter((s) => (s.fn === 'bo_ap_photo' || s.fn === 'bo_money_write') && (!s.shop || s.shop === shop));
  }, [deps]) ?? [];
  const [word, setWord] = useState('');
  const [giveUp, setGiveUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [progress, setProgress] = useState('');
  const [said, setSaid] = useState<{ good: boolean; text: string } | null>(null);
  useEffect(() => {
    void finishQueueMove(deps.db).catch(() => undefined);
  }, [deps]);

  const photos = moved?.photosLeft ?? 0;
  // Closing the screen stops the sending.
  const stopper = useRef<AbortController | null>(null);
  useEffect(() => () => stopper.current?.abort(), []);

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setSaid(null);
    const { signal } = (stopper.current = new AbortController());
    let server: MoveServer | null = null;
    try {
      const [{ supabaseServer }, { sendOffice, sendOldPhotos }] = await Promise.all([
        import('../../../solo/move/server'),
        import('../../../solo/move/leftBehind'),
      ]);
      const config = (await deps.db.meta.get('syncConfig'))?.value as Address | undefined;
      const address = moved?.url && moved.anonKey ? { url: moved.url, anonKey: moved.anonKey } : config;
      const shop = moved?.shop ?? ((await deps.db.meta.get('shopId'))?.value as string | undefined);
      if (!address || !shop) throw new Error('This tablet does not know its server.');
      server = (makeServer ?? supabaseServer)(address);
      await server.signIn(email.trim(), password);
      setPassword('');
      if (waiting.length) await sendOffice(server, shop);
      const problem = photos ? await sendOldPhotos({ server, newShopId: shop, signal, onProgress: (d, t) => setProgress(`Sending photos… ${d} of ${t}`) }) : null;
      if (photos) await noteLeft(deps.db, problem);
      setSaid(problem
        ? { good: false, text: `${problem.left} photos are not on the server yet. ${problem.problem}` }
        : { good: true, text: 'The server has what was sent.' });
    } catch (x) {
      setSaid({ good: false, text: (x instanceof Error ? x.message : String(x)).replace(/^rejected: /, 'The server said: ') });
    } finally {
      // The owner's sign-in was for this sending only, however it ended.
      await server?.signOut().catch(() => undefined);
      setBusy(false);
      setProgress('');
    }
  }

  async function remove() {
    setBusy(true);
    const { removeOldCopy } = await import('../../../solo/move/oldCopy');
    await removeOldCopy();
    await deps.db.meta.delete('soloMoved');
    setDone(true);
    setBusy(false);
  }

  const label = (s: QueuedSend) => (s.fn === 'bo_money_write' ? 'A receipt photo' : 'A page of a supplier’s bill');
  return (
    <>
      {photos || waiting.length || said ? (
        <section aria-label="Photos not on the server" className="mb-4 space-y-3 rounded-2xl border border-warn p-4">
          <h2 className="text-xl font-bold">Photos not on the server</h2>
          {photos ? <p>{photos} bill or receipt photos of the old records are only on this tablet. Business records must be kept for 7 years.</p> : null}
          {waiting.map((w) => (
            <div key={w.id} className="flex flex-wrap items-center gap-3">
              <span>{label(w)}: {w.problem ? `not accepted: ${w.problem}` : w.shop ? 'waiting to be sent' : 'no shop noted'}</span>
              <Button disabled={busy} onClick={() => void dropSend(w.id)}>Remove it</Button>
            </div>
          ))}
          {photos || waiting.some((w) => w.shop) ? (
            <form aria-label="Send the photos that are left" className="space-y-3" onSubmit={(e) => void send(e)}>
              <p>Sign in as the owner of the shop on the server.</p>
              <label className="block font-semibold">
                Your email
                <input className={`${inputClass} mt-1 min-h-12 w-full`} type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
              </label>
              <label className="block font-semibold">
                Password
                <input className={`${inputClass} mt-1 min-h-12 w-full`} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <Button type="submit" variant="primary" disabled={busy || !email.trim() || !password}>Send the photos that are left</Button>
            </form>
          ) : null}
          {progress ? <p role="status">{progress}</p> : null}
          {said ? <p role={said.good ? 'status' : 'alert'} className={said.good ? '' : errorBoxClass}>{said.text}</p> : null}
        </section>
      ) : null}
      {done ? <p role="status">The old copy was removed from this tablet.</p> : null}
      {!done && moved ? (
        <section aria-label="Old copy on this tablet" className="space-y-3 rounded-2xl border border-line p-4">
          <h2 className="text-xl font-bold">Old copy on this tablet</h2>
          <p>
            This shop moved to the server. The records from before are still stored on this tablet. Check that the server has everything you
            need, and keep your backup, before you remove them. This cannot be undone.
          </p>
          {photos ? (
            <label className="flex items-start gap-3 font-semibold">
              <input type="checkbox" className="mt-1 h-6 w-6" checked={giveUp} onChange={(e) => setGiveUp(e.target.checked)} />
              <span>I give up the {photos} photos that are not on the server: removing the old copy loses them.</span>
            </label>
          ) : null}
          <label className="block font-semibold">
            Type REMOVE to confirm
            <input className={`${inputClass} mt-1 min-h-12 w-full`} autoComplete="off" value={word} onChange={(e) => setWord(e.target.value)} />
          </label>
          <Button disabled={busy || word.trim().toUpperCase() !== 'REMOVE' || (photos > 0 && !giveUp)} onClick={() => void remove()}>
            Remove the old copy
          </Button>
        </section>
      ) : null}
    </>
  );
}
