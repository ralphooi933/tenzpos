/**
 * A screen's "make one change" runner: it runs the change, reloads the screen's data, and shows a failure instead of
 * throwing. Answers whether both worked.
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
    try {
      await change();
      await o.reload();
      return true;
    } catch (e) {
      o.setError(o.explain(e));
      return false;
    } finally {
      o.setBusy?.(false);
    }
  };
}
