import { afterEach, describe, expect, it } from 'vitest';
import { eventFeaturesEnabled } from '../../src/shared/eventFlag';
import { has, setEdition, setMode, subscribeMode, type Edition, type Feature, type RunMode } from '../../src/shared/mode';

const ONLINE: Feature[] = ['qrOrdering', 'kitchenDisplay', 'outlets', 'team', 'billing', 'devices', 'reportEmail', 'serverLink'];
const DEVICE: Feature[] = ['setupGuide', 'storageMeter'];
const SHOP: Feature[] = ['members', 'vouchers', 'advancedPromotions', 'tables', 'purchasing', 'recipes', 'stockTakes', 'reservations', 'einvoice', 'auditLog', 'customRoles'];
const ALL = [...ONLINE, ...DEVICE, ...SHOP];

afterEach(() => setMode({ edition: 'full', run: 'server' }));

describe('the feature table', () => {
  it.each<[Edition, RunMode, Feature[]]>([
    ['full', 'server', [...ONLINE, ...SHOP]],
    ['full', 'device', [...DEVICE, ...SHOP]],
    ['event', 'server', ['team', 'billing', 'devices', 'reportEmail', 'serverLink']],
    ['event', 'device', DEVICE],
  ])('%s on %s has exactly its features', (edition, run, expected) => {
    setMode({ edition, run });
    expect(ALL.filter(has).sort()).toEqual([...expected].sort());
    expect(eventFeaturesEnabled()).toBe(edition === 'event');
  });

  it('tells listeners when the edition changes, and the old test override is gone', () => {
    let calls = 0;
    const stop = subscribeMode(() => calls++);
    setEdition('full');
    expect(calls).toBe(0);
    localStorageLike();
    expect(eventFeaturesEnabled()).toBe(false);
    setEdition('event');
    expect(calls).toBe(1);
    stop();
    setEdition('full');
    expect(calls).toBe(1);
  });
});

/** The old switch: a value in localStorage turns nothing on any more. */
function localStorageLike() {
  (globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => '1' };
}
