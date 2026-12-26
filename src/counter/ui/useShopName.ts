import { useLiveQuery } from 'dexie-react-hooks';
import { useDeps } from './DepsContext';

/** The shop's name from this tablet's synced settings (the shop the tablet is bound to); "TenzPOS" before the first sync. */
export function useShopName(): string {
  const deps = useDeps();
  const name = useLiveQuery(async () => (await deps.db.settings.get('settings'))?.businessName, [deps]);
  return name?.trim() ? name.trim() : 'TenzPOS';
}
