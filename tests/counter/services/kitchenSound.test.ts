import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  kitchenAlerts, loadSoundSettings, saveSoundSettings, type AlertMemory, type AlertPoll,
} from '../../../src/counter/services/kitchenSound';

const NOW = Date.parse('2026-12-24T12:00:00Z');
type T = AlertPoll['open'][number];
const ticket = (id: string, minutes = 1, kind: T['kind'] = 'new', stationId = 'hot'): T => ({
  id, stationId, kind, sentAt: new Date(NOW - minutes * 60_000).toISOString(),
});
const poll = (open: T[], recall: T[] = [], later = 0): AlertPoll => ({
  now: new Date(NOW + later * 60_000).toISOString(),
  stations: [{ id: 'hot', redMin: 20 }, { id: 'bar', redMin: 6 }],
  open,
  recall,
});

/** Runs polls in turn and returns what each sounded like. */
function run(...polls: AlertPoll[]) {
  let memory: AlertMemory | null = null;
  return polls.map((p) => {
    const r = kitchenAlerts(memory, p);
    memory = r.memory;
    return [r.ticket, r.overdue] as const;
  });
}
const SILENT = [null, false] as const;

describe('which sounds a poll calls for', () => {
  it('is silent on the first load, whatever is there', () => {
    expect(run(poll([ticket('1'), ticket('2', 30), ticket('3', 1, 'void'), ticket('4', 1, 'moved')]))).toEqual([SILENT]);
  });

  it('chimes once for a new ticket', () => {
    const open = [ticket('1'), ticket('2')];
    expect(run(poll([ticket('1')]), poll(open), poll(open))).toEqual([SILENT, ['new', false], SILENT]);
    expect(run(poll([]), poll([ticket('1')]))).toEqual([SILENT, ['new', false]]);
  });

  it('is urgent for a void or a moved ticket', () => {
    expect(run(poll([]), poll([ticket('1', 1, 'void')]))[1]).toEqual(['urgent', false]);
    expect(run(poll([]), poll([ticket('1', 1, 'moved')]))[1]).toEqual(['urgent', false]);
  });

  it('gives one sound for several at once, urgent winning in either order', () => {
    expect(run(poll([]), poll([ticket('1'), ticket('2'), ticket('3')]))[1]).toEqual(['new', false]);
    expect(run(poll([]), poll([ticket('1', 1, 'void'), ticket('2')]))[1]).toEqual(['urgent', false]);
    expect(run(poll([]), poll([ticket('1'), ticket('2', 1, 'moved')]))[1]).toEqual(['urgent', false]);
  });

  // A failed poll never reaches the decision, so a missed one and a long outage differ only in what the next good one shows.
  it('sounds once for what arrived during an outage', () => {
    const before = [ticket('1')];
    const several = [...before, ticket('2'), ticket('3'), ticket('4')];
    expect(run(poll(before), poll(several, [], 10), poll(several, [], 10.1))).toEqual([SILENT, ['new', false], SILENT]);
    expect(run(poll(before), poll([...several, ticket('5', 1, 'void')], [], 10))[1]).toEqual(['urgent', false]);
    // One that turned red while the screen could not see it is reminded of then.
    expect(run(poll([ticket('1', 15)]), poll([ticket('1', 15)], [], 10))[1]).toEqual([null, true]);
  });

  it('reminds once when a ticket turns red', () => {
    const open = [ticket('1', 19)];
    expect(run(poll(open), poll(open, [], 0.5), poll(open, [], 1), poll(open, [], 2), poll(open, [], 3))).toEqual([
      SILENT, SILENT, [null, true], SILENT, SILENT,
    ]);
  });

  it("uses each station's own red time, and 20 minutes for an unknown station", () => {
    const open = [ticket('1', 5, 'new', 'bar'), ticket('2', 19, 'new', 'gone')];
    expect(run(poll(open), poll(open, [], 1), poll(open, [], 2))).toEqual([SILENT, [null, true], SILENT]);
  });

  it('does not remind again for what was already red when the screen opened', () => {
    const open = [ticket('1', 25)];
    expect(run(poll(open), poll(open, [], 1))).toEqual([SILENT, SILENT]);
  });

  it('gives an already red new ticket its arrival sound only', () => {
    const open = [ticket('1', 40)];
    expect(run(poll([]), poll(open), poll(open))).toEqual([SILENT, ['new', false], SILENT]);
  });

  it('reports a new ticket and another turning red in the same poll', () => {
    expect(run(poll([ticket('1', 19)]), poll([ticket('1', 19), ticket('2', 0)], [], 1))[1]).toEqual(['new', true]);
  });

  it('stays silent when a ticket disappears and reappears', () => {
    const t = ticket('1');
    expect(run(poll([]), poll([t]), poll([], [t]), poll([t]), poll([]), poll([t]))).toEqual([
      SILENT, ['new', false], SILENT, SILENT, SILENT, SILENT,
    ]);
    // Done before the screen opened, then undone.
    expect(run(poll([], [t]), poll([t]))).toEqual([SILENT, SILENT]);
    // Turned red while done: undoing it is not news.
    expect(run(poll([ticket('1', 19)]), poll([], [ticket('1', 19)], 1), poll([ticket('1', 19)], [], 1.5))).toEqual([SILENT, SILENT, SILENT]);
  });
});

describe('sound settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const DEFAULTS = { on: true, volume: 'medium', overdue: true };

  it('are kept on the device, with safe defaults', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
    expect(loadSoundSettings()).toEqual(DEFAULTS);
    saveSoundSettings({ on: false, volume: 'high', overdue: false });
    expect(loadSoundSettings()).toEqual({ on: false, volume: 'high', overdue: false });
    for (const bad of ['{', 'null', '5', '{"on":"no","volume":"deafening","overdue":0}']) {
      data.set('kitchenSound', bad);
      expect(loadSoundSettings()).toEqual(DEFAULTS);
    }
  });

  it('survive storage that fails', () => {
    const fail = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: fail, setItem: fail });
    expect(loadSoundSettings()).toEqual(DEFAULTS);
    expect(() => saveSoundSettings({ on: false, volume: 'low', overdue: true })).not.toThrow();
  });
});
