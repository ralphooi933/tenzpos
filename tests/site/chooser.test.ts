import { describe, expect, it } from 'vitest';
import { questionsFor, recommend } from '../../site/chooser';
import { AVAILABILITY } from '../../site/plans';

const ready = { ...AVAILABILITY, solo: true, event: true, apkUrl: 'https://example.com/a.apk' };

describe('questionsFor', () => {
  it('starts with shop or event and reveals one step at a time', () => {
    expect(questionsFor({})).toEqual(['use']);
    expect(questionsFor({ use: 'shop' })).toEqual(['use', 'devices']);
    expect(questionsFor({ use: 'shop', devices: 'one' })).toEqual(['use', 'devices', 'extras']);
    expect(questionsFor({ use: 'shop', devices: 'many' })).toEqual(['use', 'devices', 'tech']);
    expect(questionsFor({ use: 'event', devices: 'one' })).toEqual(['use', 'devices']);
  });
});

describe('recommend', () => {
  it('waits for every question shown', () => {
    expect(recommend({})).toBeNull();
    expect(recommend({ use: 'shop', devices: 'many' })).toBeNull();
  });

  it.each([
    [{ use: 'shop', devices: 'one', extras: 'no' }, 'solo'],
    [{ use: 'shop', devices: 'one', extras: 'yes', tech: 'yes' }, 'self'],
    [{ use: 'shop', devices: 'one', extras: 'yes', tech: 'no' }, 'hosted'],
    [{ use: 'shop', devices: 'many', tech: 'yes' }, 'self'],
    [{ use: 'shop', devices: 'many', tech: 'no' }, 'hosted'],
    [{ use: 'event', devices: 'one' }, 'event-device'],
    [{ use: 'event', devices: 'many', tech: 'yes' }, 'event-self'],
    [{ use: 'event', devices: 'many', tech: 'no' }, 'event-hosted'],
  ] as const)('%o -> %s', (answers, plan) => {
    expect(recommend(answers)?.plan).toBe(plan);
  });

  it('offers no download while Solo is not built, and offers it once it is', () => {
    const a = { use: 'shop', devices: 'one', extras: 'no' } as const;
    expect(recommend(a, AVAILABILITY)?.cta.href).toBe('#signup');
    expect(recommend(a, AVAILABILITY)?.note).toContain('coming soon');
    expect(recommend(a, ready)?.cta).toEqual({ label: 'Download the app', href: ready.apkUrl });
    expect(recommend(a, ready)?.note).toBe('');
  });

  it('says Event is coming soon until it is built', () => {
    expect(recommend({ use: 'event', devices: 'one' }, AVAILABILITY)?.note).toContain('coming soon');
    expect(recommend({ use: 'event', devices: 'one' }, ready)?.note).toBe('');
  });

  it('gives the event price as a pass that does not renew', () => {
    const r = recommend({ use: 'event', devices: 'many', tech: 'no' })!;
    expect(r.title).toContain('RM20 for 30 days');
    expect(r.why).toContain('does not renew');
  });
});
