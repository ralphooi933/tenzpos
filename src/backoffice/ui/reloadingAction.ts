/**
 * A screen's "make one change" runner: it runs the change, reloads the screen's data, and shows a failure instead of
 * throwing. Answers whether both worked. After a failure the data is reloaded too: the change may have been saved and only
 * its answer lost, and then it should be seen.
 */
export function reloadingAction(o: {
  reload: () => Promise<unknown>;
  setError: (error: string | null) => void;
  explain: (e: unknown) => string;
  setBusy?: (busy: boolean) => void;
}): (change: () => Promise<unknown>) => Promise<boolean> {
  return async (change) => {
    o.setError(null);
    o.setBusy?.(true);
    let changed = false;
    try {
      await change();
      changed = true;
      await o.reload();
      return true;
    } catch (e) {
      if (!changed) await o.reload().catch(() => undefined);
      o.setError(o.explain(e));
      return false;
    } finally {
      o.setBusy?.(false);
    }
  };
}
