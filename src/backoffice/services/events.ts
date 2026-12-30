import type { PaymentType } from '../../domain/paymentTypes';
import { eventProblem, type EventRecord } from '../../domain/events';
import type { PaymentKind } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Row, unclearAnswer } from '../data/gateway';
import type { BoDeps } from '../deps';
import { discardPhoto, photoProblem } from './catalog';

/* The Event edition in the back office: the current event (through bo_event) and the seller's payment QR pictures. */

const WORDS: Record<string, string> = {
  'an event is already running': 'An event is already running. End it first.',
  'unknown event': 'That event is not there any more',
  'bad qr image': 'That picture cannot be used as a payment QR',
  'bad event name': 'Check the event name',
  'bad event dates': 'Check the first and last day',
};

export function eventMessage(e: unknown): string {
  if (e instanceof GatewayError && e.kind === 'rejected') return WORDS[e.reason] ?? e.reason;
  return e instanceof Error ? e.message : String(e);
}

const asEvent = (r: Row): EventRecord => {
  const c = toCamel(r) as unknown as EventRecord;
  return { ...c, startsOn: String(c.startsOn).slice(0, 10), endsOn: String(c.endsOn).slice(0, 10), floatSen: Number(c.floatSen) };
};

/** Every event of the shop, newest first. */
export async function listEvents(deps: BoDeps): Promise<EventRecord[]> {
  const rows = await selectAll(deps.gw, 'events', { order: [{ col: 'started_at', desc: true }, { col: 'id' }] });
  return rows.map(asEvent);
}

export interface EventInput {
  name: string;
  startsOn: string;
  endsOn: string;
  floatSen: number;
}

async function call(deps: BoDeps, p: Record<string, unknown>): Promise<EventRecord> {
  return asEvent(await deps.gw.rpc<Row>('bo_event', { p }));
}

const fields = (e: EventInput) => ({ name: e.name.trim(), starts_on: e.startsOn, ends_on: e.endsOn, float_sen: e.floatSen });

function check(e: EventInput): void {
  const problem = eventProblem(e);
  if (problem) throw new ValidationError(problem);
}

export async function startEvent(deps: BoDeps, e: EventInput, copyFrom?: string): Promise<EventRecord> {
  check(e);
  return call(deps, { op: 'start', id: deps.newId(), ...fields(e), ...(copyFrom ? { copy_from: copyFrom } : {}) });
}

export async function saveEvent(deps: BoDeps, id: string, e: EventInput): Promise<EventRecord> {
  check(e);
  return call(deps, { op: 'save', id, ...fields(e) });
}

/** `lastDay` is asked for when the event is ended after its planned last day; without it that planned day stays. */
export const endEvent = (deps: BoDeps, id: string, lastDay?: string): Promise<EventRecord> =>
  call(deps, { op: 'end', id, ...(lastDay ? { last_day: lastDay } : {}) });

export type QrType = Pick<PaymentType, 'id' | 'name' | 'kind' | 'qrImageUrl'>;

/** The ways of paying that can show a QR: everything in use that is not cash, card or store credit. */
export async function loadQrTypes(deps: BoDeps): Promise<QrType[]> {
  const rows = await selectAll(deps.gw, 'payment_types', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] });
  return rows
    .filter((r) => r.active !== false && r.kind !== 'cash' && r.kind !== 'card' && r.kind !== 'store_credit')
    .map((r) => ({ id: String(r.id), name: String(r.name), kind: r.kind as PaymentKind, qrImageUrl: typeof r.qr_image_url === 'string' ? r.qr_image_url : null }));
}

async function setQr(deps: BoDeps, id: string, url: string | null): Promise<void> {
  await deps.gw.update('payment_types', { qr_image_url: url, updated_at: deps.now().toISOString() }, [{ col: 'id', op: 'eq', value: id }]);
}

/** Stores the picture like an item photo and puts its address on the payment type. */
export async function uploadQr(deps: BoDeps, type: QrType, file: Blob, ext: string, shopId: string | null): Promise<void> {
  const problem = photoProblem(file);
  if (problem) throw new ValidationError(problem);
  if (!deps.uploadPhoto) throw new ValidationError('Image upload is not available here');
  const url = await deps.uploadPhoto(file, ext, shopId ?? undefined, 'payment-qr-');
  try {
    await setQr(deps, type.id, url);
  } catch (e) {
    // After an unclear answer the payment type may already hold the new picture: delete nothing.
    if (!unclearAnswer(e)) await discardPhoto(deps, url);
    throw e;
  }
  await discardPhoto(deps, type.qrImageUrl);
}

export async function removeQr(deps: BoDeps, type: QrType): Promise<void> {
  await setQr(deps, type.id, null);
  await discardPhoto(deps, type.qrImageUrl);
}
