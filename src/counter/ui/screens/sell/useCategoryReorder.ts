import { useEffect, useState, type RefObject } from 'react';
import { saveCategoryOrder } from '../../../services/categoryOrder';
import { ValidationError } from '../../../services/errors';
import { useDeps } from '../../DepsContext';

/** Holding a category chip lifts it: drag to move it, Done saves, Esc or a tap outside the bar puts the old order back. */
export function useCategoryReorder<C extends { id: string }>(categories: C[], barRef: RefObject<HTMLDivElement | null>) {
  const deps = useDeps();
  // The ids in their working order and the order to restore on cancel; null = not reordering.
  const [reorder, setReorder] = useState<{ ids: string[]; before: string[] } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chips = reorder ? reorder.ids.flatMap((id) => categories.filter((c) => c.id === id)) : categories;

  function start(id: string) {
    const ids = categories.map((c) => c.id);
    setReorder({ ids, before: ids });
    setDragId(id);
  }
  function cancel() {
    setError(null);
    setReorder(null);
    setDragId(null);
  }
  async function done() {
    const ids = reorder?.ids;
    if (!ids) return;
    setError(null);
    try {
      await saveCategoryOrder(deps, ids);
      cancel();
    } catch (e) {
      // Stay in reorder mode so the work is not lost; the cashier can try Done again.
      setError(e instanceof ValidationError ? e.message : 'Could not save the order. Try Done again.');
    }
  }

  // While a chip is held down, it follows the finger: it takes the place of the chip under it.
  useEffect(() => {
    if (dragId === null) return;
    const move = (e: PointerEvent) => {
      const el = barRef.current;
      if (!el) return;
      // Swap only when the pointer passes the middle of the chip it is moving over, judged against
      // the layout as it is now (after the last swap), so unequal chips never flip back and forth.
      const nodes = [...el.querySelectorAll<HTMLElement>('[data-chip-id]')];
      const fromIdx = nodes.findIndex((n) => n.dataset.chipId === dragId);
      if (fromIdx < 0) return;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]!;
        const over = node.dataset.chipId;
        if (!over || i === fromIdx) continue;
        const r = node.getBoundingClientRect();
        const mid = (r.left + r.right) / 2;
        if (i > fromIdx ? e.clientX >= mid : e.clientX <= mid) {
          setReorder((cur) => {
            if (!cur) return cur;
            const from = cur.ids.indexOf(dragId);
            const to = cur.ids.indexOf(over);
            if (from < 0 || to < 0 || from === to) return cur;
            const ids = [...cur.ids];
            ids.splice(to, 0, ids.splice(from, 1)[0]!);
            return { ...cur, ids };
          });
          break;
        }
      }
    };
    const up = () => setDragId(null);
    // A finger that has not started scrolling yet should drag the chip, not the bar.
    const noScroll = (e: TouchEvent) => e.cancelable && e.preventDefault();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('touchmove', noScroll, { passive: false });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.removeEventListener('touchmove', noScroll);
    };
  }, [dragId, barRef]);

  // Tapping outside the category bar, or Esc, leaves reorder mode and restores the old order.
  const reordering = reorder !== null;
  useEffect(() => {
    if (!reordering) return;
    const outside = (e: globalThis.PointerEvent) => {
      if (barRef.current?.contains(e.target as Node)) return;
      cancel();
      // The tap that cancels only cancels: swallow the click that follows it.
      const swallow = (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, true), 600);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [reordering, barRef]);

  return { chips, reordering, dragId, grab: setDragId, start, done, error };
}
