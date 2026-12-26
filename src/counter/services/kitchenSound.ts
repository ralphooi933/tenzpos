/* Sound alerts for the kitchen display: which sounds a poll calls for (pure), the per-device settings, and Web Audio tones. */

export interface SoundSettings {
  on: boolean;
  volume: 'low' | 'medium' | 'high';
  /** The one chime when a ticket turns red. */
  overdue: boolean;
}

const DEFAULTS: SoundSettings = { on: true, volume: 'medium', overdue: true };
const KEY = 'kitchenSound';
/** When a ticket's station is unknown; the server's own default. */
const RED_MIN = 20;

export function loadSoundSettings(): SoundSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SoundSettings> | null;
    return {
      on: typeof v?.on === 'boolean' ? v.on : DEFAULTS.on,
      volume: v?.volume === 'low' || v?.volume === 'high' ? v.volume : DEFAULTS.volume,
      overdue: typeof v?.overdue === 'boolean' ? v.overdue : DEFAULTS.overdue,
    };
  } catch {
    return DEFAULTS;
  }
}

export function saveSoundSettings(s: SoundSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Storage is full or blocked: the choice lasts until the screen is closed.
  }
}

interface AlertTicket {
  id: string;
  stationId: string;
  kind: 'new' | 'void' | 'moved';
  sentAt: string;
}

export interface AlertPoll {
  now: string;
  stations: ReadonlyArray<{ id: string; redMin: number }>;
  open: readonly AlertTicket[];
  recall: readonly AlertTicket[];
}

export interface AlertMemory {
  /** Every ticket ever seen here, so one that was done and undone does not sound again. */
  known: ReadonlySet<string>;
  /** Tickets whose turning red is already dealt with. */
  reminded: ReadonlySet<string>;
}

export interface Alerts {
  /** At most one per poll; a VOID or MOVED ticket wins over a new one. */
  ticket: 'urgent' | 'new' | null;
  overdue: boolean;
}

/**
 * What one successful poll should sound like, given what the earlier ones showed. Only the first poll of all (`memory` null)
 * just takes note of what is there; after an outage, whatever arrived during it still sounds.
 */
export function kitchenAlerts(memory: AlertMemory | null, poll: AlertPoll): Alerts & { memory: AlertMemory } {
  const silent = memory === null;
  const known = new Set(memory?.known);
  const reminded = new Set(memory?.reminded);
  const now = Date.parse(poll.now);
  const late = (t: AlertTicket) =>
    now - Date.parse(t.sentAt) >= (poll.stations.find((s) => s.id === t.stationId)?.redMin ?? RED_MIN) * 60_000;
  let ticket: Alerts['ticket'] = null;
  let overdue = false;
  for (const t of poll.open) {
    const fresh = !known.has(t.id);
    if (!silent && fresh) ticket = t.kind !== 'new' || ticket === 'urgent' ? 'urgent' : 'new';
    // A ticket that arrives already red has just had its own sound.
    if (!silent && !fresh && late(t) && !reminded.has(t.id)) overdue = true;
  }
  for (const t of [...poll.open, ...poll.recall]) {
    known.add(t.id);
    if (late(t)) reminded.add(t.id);
  }
  return { ticket, overdue, memory: { known, reminded } };
}

export type Tone = Alerts['ticket'] | 'overdue' | 'test';

/** [pitch in Hz, start and length in seconds] */
const TONES: Record<NonNullable<Tone>, { wave: OscillatorType; level: number; notes: Array<[number, number, number]> }> = {
  new: { wave: 'sine', level: 1, notes: [[880, 0, 0.25], [1175, 0.2, 0.5]] },
  urgent: { wave: 'square', level: 0.6, notes: [0, 1, 2, 3, 4, 5].map((i): [number, number, number] => [i % 2 ? 740 : 988, i * 0.18, 0.17]) },
  overdue: { wave: 'triangle', level: 1, notes: [[523, 0, 0.35], [392, 0.4, 0.6]] },
  test: { wave: 'sine', level: 1, notes: [[880, 0, 0.25], [1175, 0.2, 0.5]] },
};
const LEVEL: Record<SoundSettings['volume'], number> = { low: 0.15, medium: 0.4, high: 1 };
/** Longer than the longest alert above, so a reminder in the same poll is heard after it. */
const AFTER_S = 1.3;

export interface KitchenSound {
  supported(): boolean;
  /** True only when a sound would be heard now. */
  running(): boolean;
  /** Creates the audio context; `changed` is called whenever it starts or stops being able to play. */
  open(changed: () => void): void;
  /** Must be called from a tap. Resolves true once sound can play. */
  unlock(): Promise<boolean>;
  play(alerts: Alerts | 'test', volume: SoundSettings['volume']): void;
  close(): void;
}

export function createKitchenSound(): KitchenSound {
  let ctx: AudioContext | null = null;
  let notify = () => {};

  const create = () => {
    try {
      ctx = new AudioContext();
      ctx.onstatechange = () => notify();
    } catch {
      ctx = null;
    }
  };
  const running = () => ctx?.state === 'running';

  const tone = (name: NonNullable<Tone>, volume: SoundSettings['volume'], delay: number) => {
    const audio = ctx!;
    const { wave, level, notes } = TONES[name];
    const peak = LEVEL[volume] * level;
    for (const [pitch, start, length] of notes) {
      const at = audio.currentTime + delay + start;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = wave;
      osc.frequency.value = pitch;
      // An envelope, or every note starts and ends with a click.
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(peak, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(at);
      osc.stop(at + length + 0.02);
    }
  };

  return {
    supported: () => typeof AudioContext !== 'undefined',
    running,
    open(changed) {
      notify = changed;
      create();
      changed();
    },
    async unlock() {
      if (!ctx || ctx.state === 'closed') create();
      try {
        await ctx?.resume();
      } catch {
        // Still locked: the prompt stays up.
      }
      notify();
      return running();
    },
    play(alerts, volume) {
      // Nothing is queued while locked, or it would all sound at once on the next tap.
      if (!running()) return;
      try {
        if (alerts === 'test') return tone('test', volume, 0);
        if (alerts.ticket) tone(alerts.ticket, volume, 0);
        if (alerts.overdue) tone('overdue', volume, alerts.ticket ? AFTER_S : 0);
      } catch {
        // A sound that fails must not stop the board.
      }
    },
    close() {
      notify = () => {};
      void ctx?.close().catch(() => {});
      ctx = null;
    },
  };
}
