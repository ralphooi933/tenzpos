// The stored first-run choice, in the counter's own database.
import type { Deps } from '../counter/services/deps';
import { isAppMode, type AppMode } from '../shared/mode';

export const MODE_KEY = 'appMode';
const SERVER: AppMode = { edition: 'full', run: 'server' };

/**
 * The mode to start in, or null when the person has to be asked. A tablet that was set up before this choice existed (bound to a
 * server, a kitchen display, or holding staff) is a server tablet and is never asked.
 */
export async function storedMode(deps: Deps, offered: boolean): Promise<AppMode | null> {
  const saved = (await deps.db.meta.get(MODE_KEY))?.value;
  if (isAppMode(saved)) return saved;
  const { db } = deps;
  const inUse =
    (await db.meta.get('syncConfig')) !== undefined ||
    (await db.meta.get('kitchenMode')) !== undefined ||
    (await db.staff.count()) > 0 ||
    ((await db.settings.get('settings'))?.deviceId ?? '') !== '';
  return inUse || !offered ? SERVER : null;
}

export async function saveMode(deps: Deps, mode: AppMode): Promise<void> {
  await deps.db.meta.put({ key: MODE_KEY, value: mode });
}

/** Back to the first question. Only for a tablet with no shop yet. */
export async function forgetMode(deps: Deps): Promise<void> {
  await deps.db.meta.delete(MODE_KEY);
}
