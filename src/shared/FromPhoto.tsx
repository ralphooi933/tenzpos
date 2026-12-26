import { useRef, useState } from 'react';
import { Button } from '../ui';

/**
 * Keeps track of the fields a photo filled in. Each stays marked until the person says it is right, or changes it; the form
 * does not save while one is marked. A field already typed in (or filled) is never filled again. Kept in a ref as well,
 * because a photo is read after the form has moved on.
 */
export function useFromPhoto<K extends string>(already: K[] = []) {
  const taken = useRef(new Set<K>(already));
  const [marked, setMarked] = useState<ReadonlySet<K>>(new Set());
  const unmark = (k: K) => setMarked((old) => (old.has(k) ? new Set([...old].filter((x) => x !== k)) : old));
  return {
    has: (k: K) => marked.has(k),
    any: marked.size > 0,
    fill<V>(k: K, value: V | undefined, set: (v: V) => void) {
      if (value === undefined || taken.current.has(k)) return;
      taken.current.add(k);
      set(value);
      setMarked((old) => new Set(old).add(k));
    },
    /** The person typed in the field. */
    typed(k: K) {
      taken.current.add(k);
      unmark(k);
    },
    /** The person checked it and it is right. */
    right: unmark,
    reset(keep: K[] = []) {
      taken.current = new Set(keep);
      setMarked(new Set());
    },
  };
}

export function FromPhoto({ show, name, onRight }: { show: boolean; name: string; onRight(): void }) {
  if (!show) return null;
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
      <span role="status">Read from the photo. Check the {name}.</span>
      <Button className="text-sm" onClick={onRight}>The {name} is right</Button>
    </span>
  );
}

export const CHECK_FIRST = 'Check what was read from the photo, then save.';
