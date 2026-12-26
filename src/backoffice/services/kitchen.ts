import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll } from '../data/gateway';
import type { BoDeps } from '../deps';
import { listDevices } from './devices';

export interface KitchenStation {
  id: string;
  outletId: string;
  name: string;
  sortOrder: number;
  printerDeviceId: string | null;
  amberMin: number;
  redMin: number;
  active: boolean;
}

export interface KitchenSetup {
  stations: KitchenStation[];
  categories: Array<{ id: string; name: string }>;
  items: Array<{ id: string; name: string; categoryId: string }>;
  categoryRoutes: Record<string, string>;
  /** item id -> station id, or null: never to the kitchen. No entry: as its category. */
  itemRoutes: Record<string, string | null>;
  /** Counter tablets of this outlet, any of which can hold a station's printer. */
  printerTablets: string[];
}

const REASONS: Record<string, string> = {
  'bad name': 'Enter a station name of up to 30 characters',
  'that name is already used': 'Another station at this outlet already has that name',
  'bad times': 'Minutes are 1 to 240, and red cannot be earlier than amber',
  'unknown printer tablet': 'That tablet is not a counter tablet of this outlet',
  'unknown station': 'Unknown station',
  'unknown category': 'Unknown category',
  'unknown item': 'Unknown item',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** Stations and routing of one outlet, switched-off stations too. */
export async function loadKitchen(deps: BoDeps, outletId: string): Promise<KitchenSetup> {
  const here = { filters: [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] };
  const byName = { order: [{ col: 'name' }, { col: 'id' }] };
  const [stations, categoryRows, itemRows, categories, items, devices] = await Promise.all([
    selectAll(deps.gw, 'kitchen_stations', { ...here, ...byName }),
    selectAll(deps.gw, 'kitchen_category_routes', { ...here, order: [{ col: 'category_id' }] }),
    selectAll(deps.gw, 'kitchen_item_routes', { ...here, order: [{ col: 'item_id' }] }),
    selectAll(deps.gw, 'categories', byName),
    selectAll(deps.gw, 'items', byName),
    listDevices(deps),
  ]);
  return {
    stations: stations
      .map((r) => toCamel(r) as unknown as KitchenStation)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    categories: categories.map((r) => ({ id: String(r.id), name: String(r.name) })),
    items: items.map((r) => ({ id: String(r.id), name: String(r.name), categoryId: String(r.category_id) })),
    categoryRoutes: Object.fromEntries(categoryRows.map((r) => [String(r.category_id), String(r.station_id)])),
    itemRoutes: Object.fromEntries(itemRows.map((r) => [String(r.item_id), r.station_id == null ? null : String(r.station_id)])),
    printerTablets: devices
      .filter((d) => d.role !== 'kitchen' && d.revokedAt === null && (d.outletId === undefined || d.outletId === outletId))
      .map((d) => d.deviceId),
  };
}

export function saveStation(
  deps: BoDeps,
  s: {
    id?: string; outletId: string; name: string; printerDeviceId: string | null; amberMin: number; redMin: number;
    sortOrder?: number; active?: boolean;
  },
): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_save_kitchen_station', {
      p: {
        ...(s.id ? { id: s.id } : {}), outlet_id: s.outletId, name: s.name, printer_device_id: s.printerDeviceId,
        amber_min: s.amberMin, red_min: s.redMin, sort_order: s.sortOrder ?? 0, active: s.active ?? true,
      },
    });
  });
}

export function routeCategory(deps: BoDeps, outletId: string, categoryId: string, stationId: string | null): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_save_kitchen_route', { p: { outlet_id: outletId, category_id: categoryId, station_id: stationId } });
  });
}

/** `choice`: 'inherit' (as its category), 'none' (never to the kitchen) or a station id. */
export function routeItem(deps: BoDeps, outletId: string, itemId: string, choice: string): Promise<void> {
  const route = choice === 'inherit' || choice === 'none' ? { mode: choice } : { mode: 'station', station_id: choice };
  return readable(async () => {
    await deps.gw.rpc('bo_save_kitchen_route', { p: { outlet_id: outletId, item_id: itemId, ...route } });
  });
}
