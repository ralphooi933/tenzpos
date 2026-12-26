import { useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { nextWorkingDay, toMyt } from "../../../../domain";
import { openPreorders, pickupDay } from "../../../services/preorders";
import { useDeps } from "../../DepsContext";

/** The overdue and upcoming orders, and the list of the chosen pickup day. */
export function usePickupLists() {
  const deps = useDeps();
  const [chosen, setChosen] = useState<string | null>(null);
  // What is typed in the date box, which may not be a whole date yet.
  const [typed, setTyped] = useState<string | null>(null);

  // What does not depend on the chosen day: today, the next working day, and the overdue orders.
  const base = useLiveQuery(async () => {
    const today = toMyt(deps.now()).dateISO;
    const settings = await deps.db.settings.get("settings");
    const next =
      nextWorkingDay(
        today,
        settings?.closedWeekdays ?? [],
        settings?.holidays ?? [],
      ) ?? today;
    const [groups, todays] = await Promise.all([
      openPreorders(deps),
      pickupDay(deps, today),
    ]);
    return {
      today,
      next,
      settings,
      overdue: groups.overdue,
      upcoming: groups.upcoming,
      hasToday: todays.orders.length > 0,
    };
  }, [deps]);
  const day =
    chosen ?? (base ? (base.hasToday ? base.today : base.next) : null);
  const list = useLiveQuery(
    () => (day ? pickupDay(deps, day) : undefined),
    [deps, day],
  );

  /** A day picked with a button. */
  function showDay(date: string) {
    setChosen(date);
    setTyped(null);
  }
  /** Typing in the date box: the list moves once the date is whole. */
  function typeDay(text: string) {
    setTyped(text);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) setChosen(text);
  }

  return { base, day, list, dateText: typed ?? day ?? "", showDay, typeDay };
}
