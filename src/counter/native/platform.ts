import { Capacitor } from '@capacitor/core';
import { appleDevice, type AppleDevice } from '../../shared/apple';
import { onDevice } from '../../shared/mode';

/** True inside the Capacitor Android shell, false in a browser and under test. */
export function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

/** Solo in a browser (a computer, or an iPad or iPhone from its Home Screen icon): the shop lives in this browser, and printing goes through the browser. */
export function onComputer(): boolean {
  return onDevice() && !isNative();
}

/** What to call the thing in front of the person. */
export type DeviceWord = 'computer' | 'tablet' | AppleDevice;
export function deviceWord(): DeviceWord {
  return onComputer() ? (appleDevice() ?? 'computer') : 'tablet';
}

/**
 * Keeps the screen awake and calls `onForeground` whenever the app returns to the foreground.
 * A no-op off native. The plugins load lazily, so a browser never pulls in native code.
 */
export function startNativeShell(o: { onForeground: () => void }): () => void {
  if (!isNative()) return () => {};
  let stopped = false;
  let teardown: (() => Promise<void>) | null = null;

  void (async () => {
    const [{ App }, { KeepAwake }] = await Promise.all([
      import('@capacitor/app'),
      import('@capacitor-community/keep-awake'),
    ]);
    let awake = false;
    try {
      await KeepAwake.keepAwake();
      awake = true;
    } catch (e) {
      console.warn('keep-awake unavailable', e);
    }
    const handle = await App.addListener('resume', () => {
      if (!stopped) o.onForeground();
    });
    teardown = async () => {
      await handle.remove();
      if (awake) await KeepAwake.allowSleep().catch(() => undefined);
    };
    if (stopped) await teardown();
  })().catch((e: unknown) => console.warn('native shell failed to start', e));

  return () => {
    if (stopped) return;
    stopped = true;
    if (teardown) void teardown();
  };
}
