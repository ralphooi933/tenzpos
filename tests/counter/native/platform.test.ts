import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  native: false,
  resume: null as null | (() => void),
  removed: 0,
  keepAwake: vi.fn(async () => {}),
  allowSleep: vi.fn(async () => {}),
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => state.native } }));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (_e: string, fn: () => void) => {
      state.resume = fn;
      return { remove: async () => { state.removed++; } };
    }),
  },
}));
vi.mock('@capacitor-community/keep-awake', () => ({
  KeepAwake: { keepAwake: state.keepAwake, allowSleep: state.allowSleep },
}));

import { isNative, startNativeShell } from '../../../src/counter/native/platform';
import { makeNativeTransport } from '../../../src/counter/native/printers';
import { PrinterError } from '../../../src/counter/printing/types';

beforeEach(() => {
  state.native = false;
  state.resume = null;
  state.removed = 0;
  state.keepAwake.mockClear();
  state.allowSleep.mockClear();
});

describe('off native', () => {
  it('isNative is false, makeNativeTransport throws PrinterError unsupported', () => {
    expect(isNative()).toBe(false);
    let err: unknown;
    try {
      makeNativeTransport({ kind: 'lan', host: '192.168.1.50', port: 9100 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PrinterError);
    expect((err as PrinterError).code).toBe('unsupported');
  });

  it('startNativeShell does nothing and returns a callable stop', async () => {
    const onForeground = vi.fn();
    const stop = startNativeShell({ onForeground });
    await new Promise((r) => setTimeout(r, 10));
    expect(state.keepAwake).not.toHaveBeenCalled();
    expect(state.resume).toBeNull();
    expect(() => stop()).not.toThrow();
    expect(onForeground).not.toHaveBeenCalled();
  });
});

describe('on native', () => {
  it('enables keep-awake, calls onForeground on resume, and stop removes the listener and releases keep-awake', async () => {
    state.native = true;
    const onForeground = vi.fn();
    const stop = startNativeShell({ onForeground });
    await vi.waitFor(() => {
      expect(state.keepAwake).toHaveBeenCalledTimes(1);
      expect(state.resume).not.toBeNull();
    });
    state.resume!();
    expect(onForeground).toHaveBeenCalledTimes(1);
    stop();
    await vi.waitFor(() => {
      expect(state.removed).toBe(1);
      expect(state.allowSleep).toHaveBeenCalledTimes(1);
    });
  });

  it('a stop called before the plugins finish loading still cleans up', async () => {
    state.native = true;
    const stop = startNativeShell({ onForeground: () => {} });
    stop();
    await vi.waitFor(() => {
      expect(state.removed).toBe(1);
      expect(state.allowSleep).toHaveBeenCalledTimes(1);
    });
  });

  it('a keep-awake failure does not break the resume listener', async () => {
    state.native = true;
    state.keepAwake.mockRejectedValueOnce(new Error('unsupported'));
    const onForeground = vi.fn();
    startNativeShell({ onForeground });
    await vi.waitFor(() => expect(state.resume).not.toBeNull());
    state.resume!();
    expect(onForeground).toHaveBeenCalledTimes(1);
  });
});
