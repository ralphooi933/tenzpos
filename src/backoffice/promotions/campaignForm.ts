import type { BxgyReward, Campaign, DiscountType, Promotion, PromotionRule } from '../../domain/types';
import { formatRM, type Sen } from '../../domain/money';
import { formatDateDMY, mytInstant, toMyt } from '../../domain/time';
import { MAX_DESCRIPTION } from '../../domain/promotions/schedule';
import { formatBp, mytDayAfter, mytLastDay, parsePercentBp } from '../format';
import type { CampaignInput, ConditionInput } from '../services/promotions';

/** Form state for the campaign wizard, and the pure conversions to and from the saved shapes. */

export interface SetPick {
  variantIds: string[];
  categoryIds: string[];
}

export type RewardForm = { kind: 'free' } | { kind: 'percent'; pct: string } | { kind: 'fixed'; sen: Sen | null };

export interface ConditionForm {
  key: string;
  id?: string;
  name: string;
  type: DiscountType;
  /** Bill and item discount: percent or a ringgit amount. */
  valueMode: 'percent' | 'amount';
  pct: string;
  amount: Sen | null;
  /** The items and categories the condition works on (bill discount has none). */
  set: SetPick;
  buyQty: string;
  getQty: string;
  reward: RewardForm;
  /** Buy X get Y (different set): where the reward comes from. */
  rewardSet: SetPick;
  comboMode: 'any' | 'fixed';
  comboQty: string;
  slots: SetPick[];
  /** Combo price (either mode) and the price of "use different price". */
  price: Sen | null;
  maxOn: boolean;
  max: string;
  minOn: boolean;
  min: Sen | null;
  capOn: boolean;
  cap: Sen | null;
}

export interface CampaignForm {
  name: string;
  description: string;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  timeType: 'all_time' | 'custom';
  days: number[];
  from: string;
  to: string;
  promotionImage: string | null;
}

export const TYPE_LABEL: Record<DiscountType, string> = {
  bill_discount: 'Bill discount',
  item_discount: 'Item discount',
  bxgy_same: 'Buy X Get Y (same product)',
  bxgy_different: 'Buy X Get Y (different set)',
  bxgy_mixed: 'Buy X Get Y (mixed)',
  combo: 'Combo',
  different_price: 'Use different price',
};

export const TYPE_HINT: Record<DiscountType, string> = {
  bill_discount: 'Percent or ringgit off the whole bill.',
  item_discount: 'Percent or ringgit off chosen items or categories.',
  bxgy_same: 'Buy 2 Tausa, get 1 Tausa free.',
  bxgy_different: 'Buy from one set, get a reward from another.',
  bxgy_mixed: 'Any items from one set; the cheapest get the reward.',
  combo: 'Any N items for one price, or one item from each slot.',
  different_price: 'A fixed price for chosen items.',
};

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let keySeed = 0;
export const nextKey = (): string => `c${++keySeed}`;

const emptySet = (): SetPick => ({ variantIds: [], categoryIds: [] });

export function newCondition(type: DiscountType): ConditionForm {
  return {
    key: nextKey(),
    name: TYPE_LABEL[type],
    type,
    valueMode: 'percent',
    pct: '',
    amount: null,
    set: emptySet(),
    buyQty: '1',
    getQty: '1',
    reward: { kind: 'free' },
    rewardSet: emptySet(),
    comboMode: 'any',
    comboQty: '2',
    slots: [emptySet(), emptySet()],
    price: null,
    maxOn: false,
    max: '1',
    minOn: false,
    min: null,
    capOn: false,
    cap: null,
  };
}

export function newCampaignForm(todayISO: string): CampaignForm {
  return {
    name: '',
    description: '',
    startDate: todayISO,
    startTime: '',
    endDate: '',
    endTime: '',
    timeType: 'all_time',
    days: [],
    from: '',
    to: '',
    promotionImage: null,
  };
}

// ---- Time helpers ----------------------------------------------------------------------------

const pad = (n: number): string => String(n).padStart(2, '0');
const hhmm = (minutes: number): string => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** Start options of the daily window, every 15 minutes. */
export const WINDOW_STARTS: string[] = Array.from({ length: 96 }, (_, i) => hhmm(i * 15));
/** End options: every 15 minutes after midnight, and the last minute of the day. */
export const WINDOW_ENDS: string[] = [...Array.from({ length: 95 }, (_, i) => hhmm((i + 1) * 15)), '23:59'];

export function startsAtOf(f: CampaignForm): string | null {
  return f.startDate === '' ? null : mytInstant(f.startDate, f.startTime || '00:00');
}

/** An end date alone runs through that day; with a time it ends at that moment. Null = never ends. */
export function endsAtOf(f: CampaignForm): string | null {
  if (f.endDate === '') return null;
  return f.endTime ? mytInstant(f.endDate, f.endTime) : mytDayAfter(f.endDate);
}

export function fromCampaign(c: Campaign): CampaignForm {
  const start = toMyt(new Date(c.startsAt));
  const f: CampaignForm = {
    name: c.name,
    description: c.description,
    startDate: start.dateISO,
    startTime: start.minutes === 0 ? '' : hhmm(start.minutes),
    endDate: '',
    endTime: '',
    timeType: c.timeLimitationType,
    days: c.daysOfWeek ? [...c.daysOfWeek].sort() : [],
    from: c.startTime ?? '',
    to: c.endTime ?? '',
    promotionImage: c.promotionImage,
  };
  if (c.endsAt !== null) {
    const end = toMyt(new Date(c.endsAt));
    if (end.minutes === 0) f.endDate = mytLastDay(c.endsAt);
    else {
      f.endDate = end.dateISO;
      f.endTime = hhmm(end.minutes);
    }
  }
  return f;
}

export function toCampaignInput(
  f: CampaignForm,
  base: Campaign | null,
  opts: { isDraft: boolean; promotionImage: string | null; active?: boolean },
): CampaignInput {
  const custom = f.timeType === 'custom';
  return {
    id: base?.id,
    name: f.name.trim(),
    description: f.description,
    triggerType: 'making_order',
    startsAt: startsAtOf(f) ?? '',
    endsAt: endsAtOf(f),
    timeLimitationType: f.timeType,
    daysOfWeek: custom && f.days.length > 0 ? [...f.days].sort() : null,
    startTime: custom && f.from !== '' ? f.from : null,
    endTime: custom && f.to !== '' ? f.to : null,
    targetAudienceType: base?.targetAudienceType ?? 'all',
    targetAudienceConfig: base?.targetAudienceConfig ?? {},
    locationScope: base?.locationScope ?? 'all',
    locationIds: base?.locationIds ?? [],
    promotionImage: opts.promotionImage,
    // The switch is the owner's: a save keeps the campaign's current On/Off state (a duplicate stays Off
    // until the owner turns it on). A brand-new campaign starts On.
    active: opts.active ?? (base === null ? true : base.active),
    isDraft: opts.isDraft,
  };
}

// ---- Validation ------------------------------------------------------------------------------

export type GeneralErrors = Partial<Record<'name' | 'description' | 'startDate' | 'endDate', string>>;
export type TermsErrors = Partial<Record<'days' | 'window', string>>;
export type CondField =
  | 'value'
  | 'set'
  | 'buyQty'
  | 'getQty'
  | 'reward'
  | 'rewardSet'
  | 'comboQty'
  | 'slots'
  | 'price'
  | 'max'
  | 'min'
  | 'cap';
export type CondErrors = Partial<Record<CondField, string>>;

export function validateGeneral(f: CampaignForm): GeneralErrors {
  const e: GeneralErrors = {};
  if (f.name.trim() === '') e.name = 'Campaign name is required';
  if (f.description.length > MAX_DESCRIPTION) e.description = `At most ${MAX_DESCRIPTION} characters`;
  const start = startsAtOf(f);
  if (f.startDate === '') e.startDate = 'Start date is required';
  else if (start === null) e.startDate = 'Enter a real date';
  if (f.endDate === '' && f.endTime !== '') e.endDate = 'Choose an end date, or clear the end time';
  else if (f.endDate !== '') {
    const end = endsAtOf(f);
    if (end === null) e.endDate = 'Enter a real date';
    else if (start !== null && end < start) e.endDate = 'End date must not be before the start date';
  }
  return e;
}

export function validateTerms(f: CampaignForm): TermsErrors {
  const e: TermsErrors = {};
  if (f.timeType !== 'custom') return e;
  if (f.days.length === 0 && f.from === '' && f.to === '') e.days = 'Pick at least one day or a time window';
  if ((f.from === '') !== (f.to === '')) e.window = 'Set both the start and the end of the time window';
  else if (f.from !== '' && f.to !== '' && f.from >= f.to) e.window = 'The window must start before it ends';
  return e;
}

const isQty = (s: string): boolean => /^\d+$/.test(s.trim()) && Number(s) >= 1;
const emptyPick = (s: SetPick): boolean => s.variantIds.length === 0 && s.categoryIds.length === 0;
const NO_SET = 'Choose at least one item or category';
const QTY = 'Enter a whole number, 1 or more';

export function validateConditionForm(c: ConditionForm): CondErrors {
  const e: CondErrors = {};
  const t = c.type;
  if (t === 'bill_discount' || t === 'item_discount') {
    if (c.valueMode === 'percent') {
      if (parsePercentBp(c.pct) === null) e.value = 'Enter a percentage from 0.01 to 100';
    } else if (c.amount === null || c.amount < 1) e.value = 'Enter an amount above RM0.00';
  }
  if (t !== 'bill_discount' && t !== 'combo' && emptyPick(c.set)) e.set = NO_SET;
  if (t === 'bxgy_same' || t === 'bxgy_different' || t === 'bxgy_mixed') {
    if (!isQty(c.buyQty)) e.buyQty = QTY;
    if (!isQty(c.getQty)) e.getQty = QTY;
    if (c.reward.kind === 'percent' && parsePercentBp(c.reward.pct) === null) e.reward = 'Enter a percentage from 0.01 to 100';
    if (c.reward.kind === 'fixed' && c.reward.sen === null) e.reward = 'Enter the reward price';
  }
  if (t === 'bxgy_different' && emptyPick(c.rewardSet)) e.rewardSet = NO_SET;
  if (t === 'combo') {
    if (c.price === null) e.price = 'Enter the combo price';
    if (c.comboMode === 'any') {
      if (!isQty(c.comboQty)) e.comboQty = QTY;
      if (emptyPick(c.set)) e.set = NO_SET;
    } else if (c.slots.length < 2) e.slots = 'A fixed combo needs at least two slots';
    else if (c.slots.some(emptyPick)) e.slots = 'Every slot needs at least one item or category';
  }
  if (t === 'different_price' && c.price === null) e.price = 'Enter the price';
  if (c.maxOn && t !== 'bill_discount' && !isQty(c.max)) e.max = QTY;
  if (c.minOn && (c.min === null || c.min < 1)) e.min = 'Enter an amount above RM0.00';
  if (c.capOn && (c.cap === null || c.cap < 1)) e.cap = 'Enter an amount above RM0.00';
  return e;
}

export const hasErrors = (e: object): boolean => Object.keys(e).length > 0;

// ---- Conversions -----------------------------------------------------------------------------

const rewardOf = (r: RewardForm): BxgyReward =>
  r.kind === 'free'
    ? { type: 'free' }
    : r.kind === 'percent'
      ? { type: 'percent', bp: parsePercentBp(r.pct) ?? 0 }
      : { type: 'fixed_price', sen: r.sen ?? 0 };

const rewardForm = (r: BxgyReward | undefined): RewardForm =>
  !r || r.type === 'free'
    ? { kind: 'free' }
    : r.type === 'percent'
      ? { kind: 'percent', pct: formatBp(r.bp) }
      : { kind: 'fixed', sen: r.sen };

/** The saved shape of a condition. Lenient about unfinished fields (they become 0): validate first when saving. */
export function toConditionInput(c: ConditionForm): ConditionInput {
  const qty = (s: string): number => Math.max(1, Math.trunc(Number(s)) || 1);
  const set = { kind: 'items' as const, variantIds: c.set.variantIds, categoryIds: c.set.categoryIds };
  let rule: PromotionRule;
  let scope: ConditionInput['scope'] = set;
  switch (c.type) {
    case 'bill_discount':
      scope = { kind: 'cart' };
    // falls through
    case 'item_discount':
      rule = c.valueMode === 'percent' ? { type: 'percent_off', bp: parsePercentBp(c.pct) ?? 0 } : { type: 'amount_off', sen: c.amount ?? 0 };
      break;
    case 'bxgy_same':
      rule = { type: 'bxgy_same', buyQty: qty(c.buyQty), getQty: qty(c.getQty), reward: rewardOf(c.reward) };
      break;
    case 'bxgy_different':
      rule = {
        type: 'bxgy_different',
        buyQty: qty(c.buyQty),
        getQty: qty(c.getQty),
        reward: rewardOf(c.reward),
        rewardVariantIds: c.rewardSet.variantIds,
        rewardCategoryIds: c.rewardSet.categoryIds,
      };
      break;
    case 'bxgy_mixed':
      rule = { type: 'buy_x_get_y', buyQty: qty(c.buyQty), getQty: qty(c.getQty), reward: rewardOf(c.reward) };
      break;
    case 'combo':
      if (c.comboMode === 'any') rule = { type: 'bundle_price', qty: qty(c.comboQty), sen: c.price ?? 0 };
      else {
        rule = { type: 'combo_fixed', slots: c.slots.map((s) => ({ variantIds: s.variantIds, categoryIds: s.categoryIds })), sen: c.price ?? 0 };
        scope = { kind: 'items', variantIds: [], categoryIds: [] };
      }
      break;
    case 'different_price':
      rule = { type: 'fixed_price', sen: c.price ?? 0 };
      break;
  }
  const optionalSettings: ConditionInput['optionalSettings'] = {};
  if (c.maxOn && c.type !== 'bill_discount') optionalSettings.maxSets = qty(c.max);
  if (c.minOn) optionalSettings.minSpendSen = c.min ?? 0;
  if (c.capOn) optionalSettings.capSen = c.cap ?? 0;
  return { id: c.id, name: c.name || TYPE_LABEL[c.type], discountType: c.type, rule, scope, optionalSettings };
}

export function fromCondition(p: Promotion): ConditionForm {
  const c = newCondition(p.discountType);
  c.id = p.id;
  c.name = p.name;
  const { rule, scope } = p;
  if (scope.kind === 'items') c.set = { variantIds: [...scope.variantIds], categoryIds: [...scope.categoryIds] };
  switch (rule.type) {
    case 'percent_off':
      c.valueMode = 'percent';
      c.pct = formatBp(rule.bp);
      break;
    case 'amount_off':
      c.valueMode = 'amount';
      c.amount = rule.sen;
      break;
    case 'fixed_price':
      c.price = rule.sen;
      break;
    case 'buy_x_get_y':
    case 'bxgy_same':
    case 'bxgy_different':
      c.buyQty = String(rule.buyQty);
      c.getQty = String(rule.getQty);
      c.reward = rewardForm(rule.reward);
      if (rule.type === 'bxgy_different') c.rewardSet = { variantIds: [...rule.rewardVariantIds], categoryIds: [...rule.rewardCategoryIds] };
      break;
    case 'bundle_price':
      c.comboMode = 'any';
      c.comboQty = String(rule.qty);
      c.price = rule.sen;
      break;
    case 'combo_fixed':
      c.comboMode = 'fixed';
      c.slots = rule.slots.map((s) => ({ variantIds: [...s.variantIds], categoryIds: [...s.categoryIds] }));
      c.price = rule.sen;
      break;
  }
  const o = p.optionalSettings ?? {};
  if (o.maxSets !== undefined) {
    c.maxOn = true;
    c.max = String(o.maxSets);
  }
  if (o.minSpendSen !== undefined) {
    c.minOn = true;
    c.min = o.minSpendSen;
  }
  if (o.capSen !== undefined) {
    c.capOn = true;
    c.cap = o.capSen;
  }
  return c;
}

// ---- Wording ---------------------------------------------------------------------------------

const rewardText = (r: BxgyReward | undefined): string =>
  !r || r.type === 'free' ? 'free' : r.type === 'percent' ? `at ${formatBp(r.bp)}% off` : `at ${formatRM(r.sen)}`;

/** The value of a condition in a few words: "10% off", "Buy 2 get 1 free", "Any 3 for RM5.00". */
export function valueText(p: Pick<ConditionInput, 'rule'>): string {
  const r = p.rule;
  switch (r.type) {
    case 'percent_off':
      return `${formatBp(r.bp)}% off`;
    case 'amount_off':
      return `${formatRM(r.sen)} off`;
    case 'fixed_price':
      return `${formatRM(r.sen)} each`;
    case 'buy_x_get_y':
    case 'bxgy_same':
    case 'bxgy_different':
      return `Buy ${r.buyQty} get ${r.getQty} ${rewardText(r.reward)}`;
    case 'bundle_price':
      return `Any ${r.qty} for ${formatRM(r.sen)}`;
    case 'combo_fixed':
      return `${r.slots.length} items for ${formatRM(r.sen)}`;
  }
}

/** "Combo | RM8.00 | No minimum spend | Capped at RM5.00 | Max 2 sets". */
export function conditionLine(p: Pick<ConditionInput, 'discountType' | 'rule' | 'optionalSettings'>, valueOverride?: string): string {
  const o = p.optionalSettings;
  const parts = [TYPE_LABEL[p.discountType], valueOverride ?? valueText(p)];
  parts.push(o.minSpendSen !== undefined ? `Minimum spend ${formatRM(o.minSpendSen)}` : 'No minimum spend');
  if (o.capSen !== undefined) parts.push(`Capped at ${formatRM(o.capSen)}`);
  if (o.maxSets !== undefined) parts.push(`Max ${o.maxSets} set${o.maxSets === 1 ? '' : 's'}`);
  return parts.join(' | ');
}

/** "13/11/2025 - Never ends" with times only when set. */
export function periodText(f: Pick<CampaignForm, 'startDate' | 'startTime' | 'endDate' | 'endTime'>): string {
  const start = f.startDate === '' ? 'Start date not set' : `${formatDateDMY(f.startDate)}${f.startTime ? ` ${f.startTime}` : ''}`;
  const end = f.endDate === '' ? 'Never ends' : `${formatDateDMY(f.endDate)}${f.endTime ? ` ${f.endTime}` : ''}`;
  return `${start} – ${end}`;
}

export function timeLimitText(f: Pick<CampaignForm, 'timeType' | 'days' | 'from' | 'to'>): string {
  if (f.timeType === 'all_time') return 'All time';
  const days = f.days.length === 0 || f.days.length === 7 ? 'Every day' : [...f.days].sort().map((d) => DAY_NAMES[d]).join(', ');
  return f.from !== '' && f.to !== '' ? `${days}, ${f.from}–${f.to}` : days;
}

