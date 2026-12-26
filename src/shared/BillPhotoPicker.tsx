import { useRef, useState } from 'react';
import { Button, errorBoxClass } from '../ui';
import { preparePhoto, type PreparedPhoto } from './billPhoto';
import { readable, type Reading } from './billText';
import { readText, type Read } from './readText';

export type Prepare = (file: File) => Promise<PreparedPhoto>;

/**
 * Take or choose one page of a bill. A readable one is taken at once and says "Good"; an unclear one says "Retake" with the
 * reason, and can still be kept (a manager must then accept it). The text is then read on the device, which is advice only:
 * the person need not wait for it, and a reader that is missing or fails changes nothing.
 */
export function BillPhotoPicker({ label, onPhoto, prepare = preparePhoto, keepLabel = 'Keep it anyway (a manager must accept it)', read = readText, onBusy }: {
  label: string; prepare?: Prepare; read?: Read;
  /** `text` is what was read off the picture, when it could be. */
  onPhoto(p: PreparedPhoto, text?: string): void | Promise<void>;
  /** So a form is not saved while its picture is still on the way. */
  onBusy?(busy: boolean): void;
  /** A bill's unclear page waits for a manager; a receipt's does not. */
  keepLabel?: string;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [unclear, setUnclear] = useState<(PreparedPhoto & { text?: string }) | null>(null);
  const [reading, setReading] = useState(false);
  const skip = useRef<() => void>(() => undefined);
  const [good, setGood] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    // So the same file, or a retake with the same name, can be chosen again.
    input.value = '';
    if (!file) return;
    setBusy(true);
    onBusy?.(true);
    setError(null);
    setGood(false);
    setUnclear(null);
    try {
      const p = await prepare(file);
      let text: Reading | null = null;
      if (p.mime.startsWith('image/')) {
        setReading(true);
        text = await Promise.race([
          read(p).catch(() => null),
          new Promise<null>((done) => {
            skip.current = () => done(null);
          }),
        ]);
      }
      if (p.quality === 'good' && text && !readable(text)) setUnclear({ ...p, quality: 'unclear', problem: "We can't read this, please retake." });
      else if (p.quality === 'unclear') setUnclear({ ...p, text: text?.text });
      else {
        await onPhoto(p, text?.text);
        setGood(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
      setBusy(false);
      onBusy?.(false);
    }
  }

  async function keep(p: PreparedPhoto) {
    setUnclear(null);
    setError(null);
    try {
      const { text, ...photo } = p as PreparedPhoto & { text?: string };
      await onPhoto(photo, text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-base font-semibold">{label}</p>
      {/* `capture` opens the camera straight away; without it a tablet may only offer its files. */}
      <input ref={camera} type="file" accept="image/*" capture="environment" disabled={busy} className="sr-only" tabIndex={-1}
        aria-label={`Camera: ${label}`} onChange={(e) => void choose(e.target)} />
      <input ref={files} type="file" accept="image/*,application/pdf" disabled={busy} className="sr-only" tabIndex={-1}
        aria-label={label} onChange={(e) => void choose(e.target)} />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy} onClick={() => camera.current?.click()}>Take a photo</Button>
        <Button disabled={busy} onClick={() => files.current?.click()}>Choose a file</Button>
      </div>
      <p className="text-sm text-ink-2">If the camera does not open, take the photo with your camera app and then tap Choose a file.</p>
      {busy && !reading ? <p role="status">Checking the picture...</p> : null}
      {reading ? (
        <p className="flex flex-wrap items-center gap-2">
          <span role="status">Reading the text...</span>
          <Button onClick={() => skip.current()}>Do not wait</Button>
        </p>
      ) : null}
      {good ? <p role="status" className="text-lg font-bold">Good</p> : null}
      {unclear ? (
        <div role="alert" className="flex flex-col gap-2">
          <p className="text-lg font-bold">{unclear.problem.startsWith("We can't") ? unclear.problem : `Retake: ${unclear.problem}`}</p>
          <div><Button onClick={() => void keep(unclear)}>{keepLabel}</Button></div>
        </div>
      ) : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
    </div>
  );
}
