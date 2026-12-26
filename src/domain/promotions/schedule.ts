import type { BxgyReward, Campaign, CampaignStatus, DiscountType, Promotion } from '../types';
import { DISCOUNT_TYPES } from '../types';
import { parseInstant, toMyt } from '../time';

/** Parses 'HH:MM' (00:00-23:59) to minutes since midnight; null when invalid. */
function parseHHMM(s: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

type Window = Pick<Campaign, 'startsAt' | 'endsAt'>;

/** True from startsAt up to (not including) endsAt; a null endsAt never ends. Unparseable dates fail closed. */
function isWithinDates(c: Window, now: Date): boolean {
  const start = parseInstant(c.startsAt);
  if (Number.isNaN(start)) return false;
  const t = now.getTime();
  if (t < start) return false;
  if (c.endsAt === null) return true;
  const end = parseInstant(c.endsAt);
  if (Number.isNaN(end)) return false;
  return t < end;
}

/** Weekday and daily window. 'all_time' ignores them. A malformed custom window fails closed. */
function isInTimeLimitation(c: Campaign, now: Date): boolean {
  if (c.timeLimitationType === 'all_time') return true;
  const myt = toMyt(now);
  if (c.daysOfWeek !== null && !c.daysOfWeek.includes(myt.dayOfWeek)) return false;
  if ((c.startTime === null) !== (c.endTime === null)) return false; // half-set window: fail closed
  if (c.startTime !== null && c.endTime !== null) {
    const s = parseHHMM(c.startTime);
    const e = parseHHMM(c.endTime);
    if (s === null || e === null) return false;
    if (myt.minutes < s || myt.minutes >= e) return false;
  }
  return true;
}

/**
 * Whether the till may apply the campaign now: switched on, not a draft, inside its dates and its
 * time limitation, and for everyone. A member or custom audience is not applicable (no members yet).
 * Location is ignored: there is one shop.
 */
export function isCampaignActive(c: Campaign, now: Date): boolean {
  if (!c.active || c.isDraft) return false;
  if (c.targetAudienceType !== 'all') return false;
  return isWithinDates(c, now) && isInTimeLimitation(c, now);
}

/** Draft, then Disabled (off), then Scheduled (not started), then Expired (ended), else Active. Dates only: the daily window is not part of it. */
export function campaignStatus(c: Campaign, now: Date): CampaignStatus {
  if (c.isDraft) return 'draft';
  if (!c.active) return 'disabled';
  const start = parseInstant(c.startsAt);
  if (!Number.isNaN(start) && now.getTime() < start) return 'scheduled';
  if (c.endsAt !== null) {
    const end = parseInstant(c.endsAt);
    if (!Number.isNaN(end) && now.getTime() >= end) return 'expired';
  }
  return 'active';
}

/**
 * A condition runs only while its campaign does. `campaigns` is the device's campaign list; a
 * condition whose campaign is not in it fails closed.
 */
export function isPromotionActive(p: Promotion, now: Date, campaigns: readonly Campaign[] = []): boolean {
  const c = campaigns.find((x) => x.id === p.campaignId);
  return c !== undefined && isCampaignActive(c, now);
}

const isPosInt = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n >= 1;
const isNonNegInt = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const isStringArray = (a: unknown): boolean => Array.isArray(a) && a.every((x) => typeof x === 'string' && x !== '');

export const MAX_DESCRIPTION = 500;

function validateSchedule(c: Campaign): string[] {
  const errors: string[] = [];
  const start = parseInstant(c.startsAt);
  if (Number.isNaN(start)) errors.push('Start date must be an ISO instant with an explicit offset (Z or +HH:MM)');
  if (c.endsAt !== null) {
    const end = parseInstant(c.endsAt);
    if (Number.isNaN(end)) errors.push('End date must be an ISO instant with an explicit offset (Z or +HH:MM)');
    else if (!Number.isNaN(start) && end < start) errors.push('End date must not be before the start date');
  }

  if (c.timeLimitationType !== 'all_time' && c.timeLimitationType !== 'custom') {
    errors.push('Time limitation must be all_time or custom');
  } else if (c.timeLimitationType === 'all_time') {
    if (c.daysOfWeek !== null || c.startTime !== null || c.endTime !== null) {
      errors.push('All-time campaigns have no days or time window');
    }
  } else {
    if (c.daysOfWeek === null && c.startTime === null && c.endTime === null) {
      errors.push('A custom time limitation needs days or a time window');
    }
    if ((c.startTime === null) !== (c.endTime === null)) {
      errors.push('Start time and end time must both be set or both be empty');
    } else if (c.startTime !== null && c.endTime !== null) {
      const s = parseHHMM(c.startTime);
      const e = parseHHMM(c.endTime);
      if (s === null) errors.push('Start time must be HH:MM (00:00-23:59)');
      if (e === null) errors.push('End time must be HH:MM (00:00-23:59)');
      if (s !== null && e !== null && s >= e) errors.push('Start time must be before end time (overnight windows are not supported)');
    }
    if (c.daysOfWeek !== null) {
      if (c.daysOfWeek.length === 0) errors.push('Days of week must not be empty');
      if (c.daysOfWeek.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) errors.push('Days of week must be integers 0-6');
    }
  }
  return errors;
}

/**
 * Errors that stop a campaign from being saved (empty = fine). `conditions` are its discount
 * conditions: a draft may have none; anything else needs at least one, and each must be valid.
 */
export function validateCampaign(c: Campaign, conditions: readonly Promotion[]): string[] {
  const errors: string[] = [];
  if (c.name.trim() === '') errors.push('Name is required');
  if ((c.description ?? '').length > MAX_DESCRIPTION) errors.push(`Description must be at most ${MAX_DESCRIPTION} characters`);
  if (c.triggerType !== 'making_order') errors.push('Trigger must be making_order');
  errors.push(...validateSchedule(c));
  if (!['all', 'member_segment', 'custom'].includes(c.targetAudienceType)) errors.push('Target audience is not valid');
  if (c.targetAudienceConfig === null || typeof c.targetAudienceConfig !== 'object' || Array.isArray(c.targetAudienceConfig)) {
    errors.push('Target audience configuration must be an object');
  }
  if (c.locationScope !== 'all' && c.locationScope !== 'selected') errors.push('Location scope is not valid');
  else if (!isStringArray(c.locationIds)) errors.push('Location ids must be a list of ids');
  else if (c.locationScope === 'selected' && c.locationIds.length === 0) errors.push('Choose at least one location');
  if (c.promotionImage !== null && (typeof c.promotionImage !== 'string' || c.promotionImage.trim() === '')) {
    errors.push('Promotion image must be a link or empty');
  }
  if (!c.isDraft && conditions.length === 0) errors.push('Add at least one discount condition');
  conditions.forEach((p, i) => {
    for (const e of validateCondition(p)) errors.push(`Condition ${i + 1}: ${e}`);
  });
  return errors;
}

function validateReward(r: BxgyReward | undefined, errors: string[]): void {
  if (r === undefined || r === null || typeof r !== 'object') {
    errors.push('reward is required');
    return;
  }
  if (r.type === 'percent') {
    if (!(Number.isInteger(r.bp) && r.bp >= 1 && r.bp <= 10000)) errors.push('reward percent must be an integer between 1 and 10000 basis points');
  } else if (r.type === 'fixed_price') {
    if (!isNonNegInt(r.sen)) errors.push('reward price must be a non-negative integer');
  } else if (r.type !== 'free') {
    errors.push('reward must be free, percent or fixed_price');
  }
}

const validIds = (v: unknown, c: unknown): boolean => isStringArray(v) && isStringArray(c);

/** The discount type a rule and scope belong to; null when the combination is not one. */
export function discountTypeOf(p: Pick<Promotion, 'rule' | 'scope'>): DiscountType | null {
  const { rule, scope } = p;
  if (scope.kind === 'cart') return rule.type === 'percent_off' || rule.type === 'amount_off' ? 'bill_discount' : null;
  switch (rule.type) {
    case 'percent_off':
    case 'amount_off':
      return 'item_discount';
    case 'fixed_price':
      return 'different_price';
    case 'buy_x_get_y':
      return 'bxgy_mixed';
    case 'bxgy_same':
      return 'bxgy_same';
    case 'bxgy_different':
      return 'bxgy_different';
    case 'bundle_price':
    case 'combo_fixed':
      return 'combo';
  }
}

/** Errors that make a condition unusable (empty = fine). Shared by the back office, the server checks and the till. */
export function validateCondition(p: Promotion): string[] {
  const errors: string[] = [];
  const { rule, scope } = p;
  if (typeof p.campaignId !== 'string' || p.campaignId === '') errors.push('campaign is required');
  if (!DISCOUNT_TYPES.includes(p.discountType)) {
    errors.push('discount type is not valid');
    return errors;
  }
  if (!rule || typeof rule !== 'object' || !scope || typeof scope !== 'object') {
    errors.push('rule and scope are required');
    return errors;
  }
  if (!isNonNegInt(p.displayOrder)) errors.push('display order must be a non-negative integer');
  if (discountTypeOf(p) !== p.discountType) {
    errors.push(`rule ${rule.type} on scope ${scope.kind} does not fit ${p.discountType}`);
    return errors;
  }

  const needsScopeItems = scope.kind === 'items' && rule.type !== 'bxgy_different' && rule.type !== 'combo_fixed';
  if (scope.kind === 'items') {
    if (!validIds(scope.variantIds, scope.categoryIds)) errors.push('scope variant and category ids must be lists of ids');
    else if (needsScopeItems && scope.variantIds.length === 0 && scope.categoryIds.length === 0) {
      errors.push('items scope needs at least one variant or category');
    }
  }

  switch (rule.type) {
    case 'percent_off':
      if (!(Number.isInteger(rule.bp) && rule.bp >= 1 && rule.bp <= 10000)) errors.push('bp must be an integer between 1 and 10000');
      break;
    case 'amount_off':
      if (!isPosInt(rule.sen)) errors.push('amount must be a positive integer');
      break;
    case 'fixed_price':
      if (!isNonNegInt(rule.sen)) errors.push('price must be a non-negative integer');
      break;
    case 'buy_x_get_y':
    case 'bxgy_same':
    case 'bxgy_different':
      if (!isPosInt(rule.buyQty)) errors.push('buyQty must be an integer >= 1');
      if (!isPosInt(rule.getQty)) errors.push('getQty must be an integer >= 1');
      if (rule.type === 'buy_x_get_y') {
        if (rule.reward !== undefined) validateReward(rule.reward, errors);
      } else {
        validateReward(rule.reward, errors);
      }
      if (rule.type === 'bxgy_different') {
        if (!validIds(rule.rewardVariantIds, rule.rewardCategoryIds)) errors.push('reward set must be lists of ids');
        else if (rule.rewardVariantIds.length === 0 && rule.rewardCategoryIds.length === 0) {
          errors.push('reward set needs at least one variant or category');
        }
        if (scope.kind === 'items' && scope.variantIds.length === 0 && scope.categoryIds.length === 0) {
          errors.push('buy set needs at least one variant or category');
        }
      }
      break;
    case 'bundle_price':
      if (!isPosInt(rule.qty)) errors.push('qty must be an integer >= 1');
      if (!isNonNegInt(rule.sen)) errors.push('price must be a non-negative integer');
      break;
    case 'combo_fixed':
      if (!isNonNegInt(rule.sen)) errors.push('price must be a non-negative integer');
      if (!Array.isArray(rule.slots) || rule.slots.length < 2) errors.push('a combo needs at least two slots');
      else {
        rule.slots.forEach((s, i) => {
          if (!s || !validIds(s.variantIds, s.categoryIds)) errors.push(`slot ${i + 1} must be lists of ids`);
          else if (s.variantIds.length === 0 && s.categoryIds.length === 0) errors.push(`slot ${i + 1} needs at least one variant or category`);
        });
      }
      break;
  }

  const o = p.optionalSettings;
  if (o === null || typeof o !== 'object' || Array.isArray(o)) {
    errors.push('optional settings must be an object');
  } else {
    if (o.maxSets !== undefined && !isPosInt(o.maxSets)) errors.push('max sets must be an integer >= 1');
    if (o.minSpendSen !== undefined && !isPosInt(o.minSpendSen)) errors.push('minimum spend must be an integer >= 1');
    if (o.capSen !== undefined && !isPosInt(o.capSen)) errors.push('cap must be an integer >= 1');
  }
  return errors;
}
