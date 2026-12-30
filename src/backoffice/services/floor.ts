import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError } from '../data/gateway';
import { selectAll } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface FloorArea {
  id: string;
  outletId: string;
  name: string;
  sortOrder: number;
  active: boolean;
}

export interface DiningTable {
  id: string;
  outletId: string;
  areaId: string;
  name: string;
  seats: number;
  posX: number;
  posY: number;
  active: boolean;
}

const REASONS: Record<string, string> = {
  'bad name': 'Enter a shorter name (areas up to 40 characters, tables up to 20)',
  'that name is already used': 'Another table at this outlet already has that name',
  'that area name is already used': 'Another area at this outlet already has that name',
  'the table has an open order': 'This table has an open order. Take payment or move it first.',
  'a table there has an open order': 'A table in this area has an open order. Take payment or move it first.',
  'unknown area': 'Unknown area',
  'unknown table': 'Unknown table',
  'bad payload': 'Seats are 1 to 100, and the column and row 0 to 99',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** The areas and tables of one outlet, switched-off ones too. */
export async function loadFloor(deps: BoDeps, outletId: string): Promise<{ areas: FloorArea[]; tables: DiningTable[] }> {
  const at = { filters: [{ col: 'outlet_id', op: 'eq' as const, value: outletId }], order: [{ col: 'name' }, { col: 'id' }] };
  const [areas, tables] = await Promise.all([selectAll(deps.gw, 'floor_areas', at), selectAll(deps.gw, 'dining_tables', at)]);
  return {
    areas: areas.map((r) => toCamel(r) as unknown as FloorArea).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    tables: tables
      .map((r) => toCamel(r) as unknown as DiningTable)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  };
}

export function saveArea(deps: BoDeps, a: { id?: string; outletId: string; name: string; active?: boolean }): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_save_floor_area', {
      p: { ...(a.id ? { id: a.id } : {}), outlet_id: a.outletId, name: a.name, active: a.active ?? true },
    });
  });
}

export function saveTable(
  deps: BoDeps,
  t: { id?: string; areaId: string; name: string; seats: number; posX: number; posY: number; active?: boolean },
): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_save_table', {
      p: {
        ...(t.id ? { id: t.id } : {}), area_id: t.areaId, name: t.name, seats: t.seats, pos_x: t.posX, pos_y: t.posY,
        active: t.active ?? true,
      },
    });
  });
}
