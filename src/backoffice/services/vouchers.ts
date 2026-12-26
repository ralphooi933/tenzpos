import type { Voucher, VoucherKind } from '../../domain/types';
import type { Sen } from '../../domain/money';
import { normalizeVoucherCode, validateVoucher } from '../../domain/vouchers';
import { parseInstant } from '../../domain/time';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { ValidationError } from '../../counter/services/errors';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadCatalog } from './catalog';

export interface VoucherInput {
  id?: string;
  code: string;
  kind: VoucherKind;
  minSpendSen: Sen;
  expiresAt: string | null;
  maxUses: number;
  active: boolean;
}

export type StoredVoucher = Voucher & { id: string };

const DUPLICATE = 'Code already used';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const asVoucher = (r: Row): StoredVoucher => {
  const c = toCamel(r);
  return {
    id: c.id as string,
    code: c.code as string,
    kind: c.kind as VoucherKind,
    minSpendSen: c.minSpendSen as number,
    expiresAt: c.expiresAt === null || c.expiresAt === undefined ? null : new Date(c.expiresAt as string).toISOString(),
    maxUses: c.maxUses as number,
    usedCount: c.usedCount as number,
    active: c.active as boolean,
  };
};

export async function listVouchers(deps: BoDeps): Promise<StoredVoucher[]> {
  const rows = await selectAll(deps.gw, 'vouchers', { order: [{ col: 'code' }, { col: 'id' }] });
  return rows.map(asVoucher);
}

/** 8 characters with no 0/O/1/I, easy to read out over the counter. `random` is injectable for tests. */
export function generateVoucherCode(random: () => number = Math.random): string {
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += CODE_ALPHABET[Math.min(CODE_ALPHABET.length - 1, Math.floor(random() * CODE_ALPHABET.length))];
  }
  return out;
}

export async function saveVoucher(deps: BoDeps, v: VoucherInput): Promise<StoredVoucher> {
  const code = normalizeVoucherCode(v.code);
  const id = v.id ?? deps.newId();
  const [existingRow] = v.id
    ? await deps.gw.select('vouchers', { filters: [{ col: 'id', op: 'eq', value: v.id }], limit: 1 })
    : [];
  const usedCount = existingRow ? asVoucher(existingRow).usedCount : 0;

  const errors: string[] = [];
  if (code === '') errors.push('Code is required');
  errors.push(
    ...validateVoucher({
      code,
      kind: v.kind,
      minSpendSen: v.minSpendSen,
      expiresAt: v.expiresAt,
      maxUses: v.maxUses,
      usedCount,
      active: v.active,
    }),
  );
  if (v.expiresAt !== null && Number.isNaN(parseInstant(v.expiresAt))) {
    errors.push('expiresAt must be an ISO instant with an explicit offset (Z or +HH:MM)');
  }
  if (Number.isInteger(v.maxUses) && v.maxUses >= 1 && v.maxUses < usedCount) {
    errors.push(`Max uses cannot be below the ${usedCount} already used`);
  }
  if (errors.length > 0) throw new ValidationError(errors.join('; '));

  if (v.kind.type === 'free_item') {
    const variantId = v.kind.variantId;
    const variant = (await loadCatalog(deps)).variants.find((x) => x.id === variantId);
    if (!variant) throw new ValidationError('Unknown variant for the free item');
    if (variant.isClearance) throw new ValidationError('The free item cannot be a clearance item');
  }

  const clash = await deps.gw.select('vouchers', {
    filters: [
      { col: 'code', op: 'eq', value: code },
      { col: 'id', op: 'neq', value: id },
    ],
    limit: 1,
  });
  if (clash.length > 0) throw new ValidationError(DUPLICATE);

  // No used_count here: the server owns it (the sale RPC increments it), so an edit never resets it.
  let saved: Row | undefined;
  try {
    [saved] = await deps.gw.upsert(
      'vouchers',
      [
        toSnake({
          id,
          code,
          kind: v.kind,
          minSpendSen: v.minSpendSen,
          expiresAt: v.expiresAt,
          maxUses: v.maxUses,
          active: v.active,
          updatedAt: deps.now().toISOString(),
        }),
      ],
      'id',
    );
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'constraint' && /code/i.test(e.reason)) {
      throw new ValidationError(DUPLICATE);
    }
    throw e;
  }
  return asVoucher(saved!);
}
