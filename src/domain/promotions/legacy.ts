import type { Campaign, Promotion, PromotionRule, PromotionScope } from '../types';
import { parseInstant } from '../time';
import { discountTypeOf } from './schedule';

/** A promotion as tablets stored it before campaigns became the parent (it had its own schedule and switch). */
export interface LegacyPromotion {
  id: string;
  name: string;
  rule: { type: string; [k: string]: unknown };
  scope: PromotionScope;
  startsAt: string;
  endsAt: string;
  daysOfWeek: number[] | null;
  startTime: string | null;
  endTime: string | null;
  active: boolean;
  campaignId?: string | null;
}

/** A campaign as tablets stored it before the campaign module (dates, days, window and a switch only). */
export interface LegacyCampaign {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  daysOfWeek: number[] | null;
  startTime: string | null;
  endTime: string | null;
  active: boolean;
}

/** True for a stored promotion row that predates discount conditions. */
export const isLegacyPromotion = (row: unknown): row is LegacyPromotion =>
  typeof row === 'object' && row !== null && (row as { discountType?: unknown }).discountType === undefined;

/** True for a stored campaign row that predates the campaign module. */
export const isLegacyCampaign = (row: unknown): row is LegacyCampaign =>
  typeof row === 'object' && row !== null && (row as { isDraft?: unknown }).isDraft === undefined;

const later = (a: string, b: string): string => (parseInstant(a) >= parseInstant(b) ? a : b);
const earlier = (a: string, b: string): string => (parseInstant(a) <= parseInstant(b) ? a : b);

/** A legacy campaign as a campaign of the new shape (same schedule and switch). */
export function upgradeCampaign(c: LegacyCampaign, createdAt: string): Campaign {
  const restricted = c.daysOfWeek !== null || c.startTime !== null;
  return {
    id: c.id,
    name: c.name,
    description: '',
    triggerType: 'making_order',
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    timeLimitationType: restricted ? 'custom' : 'all_time',
    daysOfWeek: c.daysOfWeek,
    startTime: c.startTime,
    endTime: c.endTime,
    targetAudienceType: 'all',
    targetAudienceConfig: {},
    locationScope: 'all',
    locationIds: [],
    promotionImage: null,
    active: c.active,
    isDraft: false,
    createdAt,
  };
}

/** The rule a legacy promotion becomes: a buy-X-get-Y rule says getQty and has a reward. */
function upgradeRule(rule: LegacyPromotion['rule']): PromotionRule {
  if (rule.type === 'buy_x_get_y') {
    return { type: 'buy_x_get_y', buyQty: rule.buyQty as number, getQty: (rule.getQty ?? rule.freeQty) as number, reward: { type: 'free' } };
  }
  return rule as unknown as PromotionRule;
}

/**
 * Turns tablet rows of the old shape into the new model, the way the server migration does, including
 * which promotions stay in their campaign (those that ran at least as widely and were on); every other
 * promotion gets its own campaign ('cmp-<promotion id>': its schedule narrowed to the overlap with its
 * old campaign, off if either was off or the two never overlap). Campaigns that have
 * no condition left in them stay as they are. A promotion that no discount type fits ran never, so it is dropped.
 * The next pull replaces all of this with the server's version.
 */
export function upgradeLegacyPromotions(
  promotions: LegacyPromotion[],
  campaigns: LegacyCampaign[],
  createdAt: string,
): { promotions: Promotion[]; campaigns: Campaign[] } {
  const byId = new Map(campaigns.map((c) => [c.id, c]));
  const outCampaigns: Campaign[] = campaigns.map((c) => upgradeCampaign(c, createdAt));
  const outPromotions: Promotion[] = [];

  for (const p of promotions) {
    const c = p.campaignId != null ? byId.get(p.campaignId) : undefined;
    const rule = upgradeRule(p.rule);
    const discountType = discountTypeOf({ rule, scope: p.scope });
    if (discountType === null) continue;
    const base = { id: p.id, name: p.name, rule, scope: p.scope, optionalSettings: {}, displayOrder: 0 };

    if (c !== undefined) {
      // Same rule as the SQL migration: it stays in its campaign when it ran at least as widely as the
      // campaign did and was on.
      const stays =
        p.active &&
        parseInstant(p.startsAt) <= parseInstant(c.startsAt) &&
        parseInstant(p.endsAt) >= parseInstant(c.endsAt) &&
        (p.daysOfWeek === null || (c.daysOfWeek !== null && c.daysOfWeek.every((d) => (p.daysOfWeek as number[]).includes(d)))) &&
        (p.startTime === null ||
          (c.startTime !== null && c.endTime !== null && p.endTime !== null && p.startTime <= c.startTime && p.endTime >= c.endTime));
      if (stays) {
        outPromotions.push({ ...base, discountType, campaignId: c.id });
        continue;
      }
    }

    let startsAt = p.startsAt;
    let endsAt = p.endsAt;
    let days = p.daysOfWeek;
    let st = p.startTime;
    let et = p.endTime;
    let active = p.active;
    if (c !== undefined) {
      startsAt = later(p.startsAt, c.startsAt);
      endsAt = earlier(p.endsAt, c.endsAt);
      days = p.daysOfWeek === null ? c.daysOfWeek : c.daysOfWeek === null ? p.daysOfWeek : p.daysOfWeek.filter((d) => (c.daysOfWeek as number[]).includes(d));
      st = p.startTime === null ? c.startTime : c.startTime === null ? p.startTime : later2(p.startTime, c.startTime);
      et = p.endTime === null ? c.endTime : c.endTime === null ? p.endTime : earlier2(p.endTime, c.endTime);
      const empty =
        parseInstant(endsAt) < parseInstant(startsAt) || (days !== null && days.length === 0) || (st !== null && et !== null && st >= et);
      if (empty) {
        startsAt = p.startsAt; endsAt = p.endsAt; days = p.daysOfWeek; st = p.startTime; et = p.endTime;
      }
      active = p.active && c.active && !empty;
    } else if (p.campaignId != null) {
      active = false; // its campaign is gone (the server's foreign key makes this impossible): it never applied
    }
    outPromotions.push({ ...base, discountType, campaignId: `cmp-${p.id}` });
    outCampaigns.push(
      upgradeCampaign({ id: `cmp-${p.id}`, name: p.name, startsAt, endsAt, daysOfWeek: days, startTime: st, endTime: et, active }, createdAt),
    );
  }
  return { promotions: outPromotions, campaigns: outCampaigns };
}

// 'HH:MM' text compares correctly as text.
const later2 = (a: string, b: string): string => (a >= b ? a : b);
const earlier2 = (a: string, b: string): string => (a <= b ? a : b);
