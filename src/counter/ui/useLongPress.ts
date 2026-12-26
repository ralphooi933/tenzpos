import { useCallback, useEffect, useRef, type PointerEvent, type MouseEvent } from 'react';

export interface LongPressOptions {
  /** Hold time before onLong fires. Default 500 ms. */
  ms?: number;
  /** Movement in px that turns the hold into a scroll or drag and cancels it. Default 10. */
  tolerance?: number;
}

export interface LongPressHandlers {
  onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onContextMenu: (e: MouseEvent<HTMLElement>) => void;
  /** Swallows the click that ends a hold that fired, so a hold never also taps. Capture phase. */
  onClickCapture: (e: MouseEvent<HTMLElement>) => void;
}

/**
 * Press-and-hold for any element: spread the result on it. After `ms` of holding still (the pointer
 * moving no more than `tolerance` px), `onLong` runs once and the click that follows the release
 * is swallowed. Moving further, lifting early, leaving the element or a cancelled pointer (the
 * browser took the touch for a scroll) ends the hold with nothing run, and a plain tap clicks as
 * usual. Only the primary button or a touch/pen contact starts a hold.
 */
export function useLongPress(onLong: () => void, { ms = 500, tolerance = 10 }: LongPressOptions = {}): LongPressHandlers {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const latest = useRef(onLong);
  latest.current = onLong;

  const clear = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  }, []);
  useEffect(() => clear, [clear]);

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      clear();
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        start.current = null;
        fired.current = true;
        latest.current();
      }, ms);
    },
    [clear, ms],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const s = start.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > tolerance) clear();
    },
    [clear, tolerance],
  );

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
    onContextMenu: (e) => {
      // A long touch opens the browser's context menu on some tablets.
      if (fired.current || timer.current !== null) e.preventDefault();
    },
    onClickCapture: (e) => {
      if (!fired.current) return;
      fired.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
