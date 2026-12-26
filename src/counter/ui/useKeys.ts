// The few keyboard shortcuts for a computer: Enter to pay, and typing on the number pads. Esc closing a box is Dialog's.
import { useEffect, useRef, type RefObject } from 'react';

/** On screen, and not behind a box that is open over it. */
function inFront(el: Element | null): boolean {
  if (!el || el.closest('[hidden]')) return false;
  const boxes = document.querySelectorAll('[role="dialog"]');
  return boxes.length === 0 || el.closest('[role="dialog"]') === boxes[boxes.length - 1];
}

function onKey(handle: (e: KeyboardEvent) => void): () => void {
  const listener = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    // Typing in a box is never a shortcut.
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    handle(e);
  };
  document.addEventListener('keydown', listener);
  return () => document.removeEventListener('keydown', listener);
}

/** True when the person moved here with the keyboard, so Enter belongs to that button and not to the shortcut. */
function reachedByKeyboard(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || !target.closest('button, a')) return false;
  try {
    return target.matches(':focus-visible');
  } catch {
    return true;
  }
}

/** Enter does `run` (null: nothing to do now). `ref` is any element of the screen or box the shortcut belongs to. */
export function useEnterKey(ref: RefObject<Element | null>, run: (() => void) | null): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(
    () =>
      onKey((e) => {
        // A held key repeats: it must not pay and then complete.
        if (e.key !== 'Enter' || e.repeat || !latest.current || !inFront(ref.current) || reachedByKeyboard(e.target)) return;
        // Also stops the button last clicked from being pressed again.
        e.preventDefault();
        latest.current();
      }),
    [ref],
  );
}

/** Number keys and Backspace work a number pad. */
export function usePadKeys(ref: RefObject<Element | null>, pad: { digit(d: string): void; back(): void }): void {
  const latest = useRef(pad);
  latest.current = pad;
  useEffect(
    () =>
      onKey((e) => {
        const digit = /^[0-9]$/.test(e.key);
        if ((!digit && e.key !== 'Backspace') || !inFront(ref.current)) return;
        e.preventDefault();
        if (digit) latest.current.digit(e.key);
        else latest.current.back();
      }),
    [ref],
  );
}
