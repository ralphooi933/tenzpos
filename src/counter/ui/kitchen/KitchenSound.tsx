import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, inputClass } from '../../../ui';
import {
  createKitchenSound, kitchenAlerts, loadSoundSettings, saveSoundSettings,
  type AlertMemory, type AlertPoll, type SoundSettings,
} from '../../services/kitchenSound';

/* The sound side of the kitchen display: the hook it feeds its polls to, the unlock prompt and the settings. */

export function useKitchenSound() {
  const [sound] = useState(createKitchenSound);
  const [settings, setSettings] = useState(loadSoundSettings);
  const [running, setRunning] = useState(false);
  // The screen asks for one tap even where the tablet would play without it: the test chime shows it can be heard.
  const [tapped, setTapped] = useState(false);
  const current = useRef(settings);
  const memory = useRef<AlertMemory | null>(null);

  useEffect(() => {
    sound.open(() => setRunning(sound.running()));
    return () => sound.close();
  }, [sound]);

  /** After every successful poll. */
  const heard = useCallback((poll: AlertPoll) => {
    const { memory: next, ticket, overdue } = kitchenAlerts(memory.current, poll);
    memory.current = next;
    setRunning(sound.running());
    const s = current.current;
    if (s.on) sound.play({ ticket, overdue: overdue && s.overdue }, s.volume);
  }, [sound]);

  /** From a tap only. */
  const unlock = () => {
    void sound.unlock().then((ok) => {
      if (!ok) return;
      setTapped(true);
      sound.play('test', current.current.volume);
    });
  };

  const change = (patch: Partial<SoundSettings>) => {
    const next = { ...current.current, ...patch };
    current.current = next;
    setSettings(next);
    saveSoundSettings(next);
    // Turning sound on or picking a volume is a tap too, so let it be heard.
    if (next.on && (patch.on !== undefined || patch.volume !== undefined)) unlock();
  };

  const supported = sound.supported();
  return { settings, change, unlock, heard, supported, locked: supported && settings.on && !(tapped && running) };
}

type Sound = ReturnType<typeof useKitchenSound>;

export function SoundPrompt({ sound }: { sound: Sound }) {
  if (!sound.locked) return null;
  return (
    <Button variant="primary" onClick={sound.unlock} className="mb-3 min-h-20 w-full text-2xl font-extrabold">
      Tap to turn on sound
    </Button>
  );
}

export function SoundSettingsPanel({ sound }: { sound: Sound }) {
  const { settings, change } = sound;
  const row = 'flex min-h-12 items-center gap-3 text-lg font-semibold';
  return (
    <section aria-label="Sound settings" className="mb-3 flex flex-wrap items-center gap-x-8 gap-y-2 rounded-2xl bg-surface p-3">
      <label className={row}>
        <input type="checkbox" className="size-7" checked={settings.on} onChange={(e) => change({ on: e.target.checked })} />
        Sound
      </label>
      <label className={row}>
        Volume
        <select
          className={inputClass}
          value={settings.volume}
          disabled={!settings.on}
          onChange={(e) => change({ volume: e.target.value as SoundSettings['volume'] })}
        >
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </label>
      <label className={row}>
        <input
          type="checkbox"
          className="size-7"
          checked={settings.overdue}
          disabled={!settings.on}
          onChange={(e) => change({ overdue: e.target.checked })}
        />
        Chime when an order turns red
      </label>
      {!sound.supported && <p className="text-lg text-warn">This device cannot play sound.</p>}
    </section>
  );
}
