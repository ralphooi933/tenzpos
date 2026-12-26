import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface OutletRow {
  id: string;
  name: string;
  code: string;
  address: string;
  phone: string;
  active: boolean;
  isDefault: boolean;
  sortOrder: number;
}

/** What a shop's outlets mean for the screens: a picker and extra columns appear only when it has more than one active outlet. */
export interface OutletSet {
  /** Every outlet, the default first, then by sort order and name (switched-off ones too: history still names them). */
  all: OutletRow[];
  /** The active ones, in the same order. */
  active: OutletRow[];
  multi: boolean;
  nameOf(id: string | null | undefined): string;
}

const REASONS: Record<string, string> = {
  'bad name': 'Enter a name for the outlet (up to 80 characters)',
  'bad code': 'The short code is 1 to 8 letters or digits',
  'that name is already used': 'Another outlet already has that name',
  'that code is already used': 'Another outlet already has that short code',
  'unknown outlet': 'Unknown outlet',
  'outlet is switched off': 'That outlet is switched off',
  'outlet required': 'Choose an outlet',
  'the default outlet cannot be switched off': 'The default outlet cannot be switched off. Make another outlet the default first.',
  'move its devices to another outlet first': 'Move this outlet\'s tablets to another outlet first.',
  'it has open pre-orders': 'This outlet still has open pre-orders. Collect or cancel them first.',
  'it has an open shift': 'This outlet has a shift open. Close it first.',
  'the device has an open shift': 'That tablet has a shift open. Close the shift on the tablet and sync first.',
  'unknown device': 'Unknown device.',
};

/** A server rejection becomes a ValidationError with a sentence the owner can act on. */
export async function readableOutlet<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function outletRow(r: Row): OutletRow {
  const c = toCamel(r);
  return {
    id: text(c.id),
    name: text(c.name),
    code: text(c.code),
    address: text(c.address),
    phone: text(c.phone),
    active: c.active === true,
    isDefault: c.isDefault === true,
    sortOrder: Number(c.sortOrder ?? 0),
  };
}

export function outletSet(rows: OutletRow[]): OutletSet {
  const all = [...rows].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const active = all.filter((o) => o.active);
  const names = new Map(all.map((o) => [o.id, o.name]));
  return { all, active, multi: active.length > 1, nameOf: (id) => (id ? names.get(id) ?? '' : '') };
}

export async function loadOutlets(deps: BoDeps): Promise<OutletSet> {
  const rows = await deps.gw.select('outlets', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] });
  return outletSet(rows.map(outletRow));
}

export interface OutletDraft {
  id?: string;
  name: string;
  code: string;
  address: string;
  phone: string;
}

export async function saveOutlet(deps: BoDeps, d: OutletDraft): Promise<OutletRow> {
  const name = d.name.trim();
  if (name === '' || name.length > 80) throw new ValidationError(REASONS['bad name']!);
  const code = d.code.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,8}$/.test(code)) throw new ValidationError(REASONS['bad code']!);
  const p: Record<string, unknown> = { name, code, address: d.address.trim(), phone: d.phone.trim() };
  if (d.id) p.id = d.id;
  const r = await readableOutlet(() => deps.gw.rpc<Row>('bo_save_outlet', { p }));
  return outletRow(r);
}

export async function setDefaultOutlet(deps: BoDeps, id: string): Promise<void> {
  await readableOutlet(() => deps.gw.rpc('bo_set_default_outlet', { p_outlet: id }));
}

export async function setOutletActive(deps: BoDeps, id: string, active: boolean): Promise<void> {
  await readableOutlet(() => deps.gw.rpc('bo_set_outlet_active', { p_outlet: id, p_active: active }));
}

/** Moves a tablet to another outlet. The server refuses while it knows the tablet has a shift open. */
export async function moveDevice(deps: BoDeps, deviceId: string, outletId: string): Promise<void> {
  await readableOutlet(() => deps.gw.rpc('bo_move_device', { p_device_id: deviceId, p_outlet: outletId }));
}
