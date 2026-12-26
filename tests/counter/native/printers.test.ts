import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A fake that behaves like @e-is/capacitor-bluetooth-serial 8.0.0 on Android 12+. */
const bt = vi.hoisted(() => ({
  sdk: 33,
  powerOn: true,
  permissionGranted: false,
  userGrants: true,
  calls: [] as string[],
  written: [] as number[][],
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock('@e-is/capacitor-bluetooth-serial', () => {
  const enabled = () => bt.permissionGranted && bt.powerOn;
  return {
    BluetoothSerial: {
      async requestPermissions() {
        bt.calls.push('requestPermissions');
        bt.permissionGranted = bt.userGrants;
        return { 'bluetooth-31': bt.permissionGranted ? 'granted' : 'denied' };
      },
      async isEnabled() {
        bt.calls.push('isEnabled');
        return { enabled: enabled() };
      },
      async enable() {
        bt.calls.push('enable');
        if (enabled()) return { enabled: true };
        // API 33+ cannot switch Bluetooth on from an app.
        if (bt.sdk >= 33) return { enabled: false };
        return { enabled: bt.powerOn };
      },
      async scan() {
        bt.calls.push('scan');
        if (!enabled()) throw new Error('Bluetooth is disabled');
        return { devices: [{ name: 'LP8801', id: 'x', address: 'aa:bb:cc:dd:ee:ff', class: 0, uuid: '', rssi: 0 }] };
      },
      async connect() {
        bt.calls.push('connect');
        if (!enabled()) throw new Error('Bluetooth is disabled');
      },
      async write(o: { value: number[] }) {
        bt.calls.push('write');
        bt.written.push(o.value);
      },
      async disconnect() {
        bt.calls.push('disconnect');
      },
    },
  };
});

import { listPairedPrinters, makeNativeTransport, requestBluetoothAccess } from '../../../src/counter/native/printers';

beforeEach(() => {
  bt.sdk = 33;
  bt.powerOn = true;
  bt.permissionGranted = false;
  bt.userGrants = true;
  bt.calls = [];
  bt.written = [];
});

describe('native Bluetooth printing on Android 12+', () => {
  it('asks for the Nearby devices permission before anything else when listing printers', async () => {
    const list = await listPairedPrinters();
    expect(bt.calls[0]).toBe('requestPermissions');
    expect(bt.calls.indexOf('requestPermissions')).toBeLessThan(bt.calls.indexOf('isEnabled'));
    expect(list).toEqual([{ address: 'AA:BB:CC:DD:EE:FF', name: 'LP8801' }]);
  });

  it('maps a denied permission to permission_denied with a clear message', async () => {
    bt.userGrants = false;
    const err = await listPairedPrinters().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'permission_denied' });
    expect((err as Error).message).toContain('Allow Nearby devices for this app in Settings');
    expect(bt.calls).not.toContain('scan');
  });

  it('reports bluetooth_off (not permission) when permission is granted but Bluetooth is off on API 33', async () => {
    bt.powerOn = false;
    await expect(listPairedPrinters()).rejects.toMatchObject({ code: 'bluetooth_off' });
    expect(bt.calls).not.toContain('scan');
  });

  it('a print requests permission first, then connects and writes', async () => {
    const t = makeNativeTransport({ kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:FF', name: 'LP8801' });
    await t.send(Uint8Array.from([1, 2, 3]));
    expect(bt.calls[0]).toBe('requestPermissions');
    expect(bt.calls).toContain('connect');
    expect(bt.written).toEqual([[1, 2, 3]]);
  });

  it('a print with the permission denied fails with permission_denied and never connects', async () => {
    bt.userGrants = false;
    const t = makeNativeTransport({ kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:FF', name: 'LP8801' });
    await expect(t.send(Uint8Array.from([1]))).rejects.toMatchObject({ code: 'permission_denied' });
    expect(bt.calls).not.toContain('connect');
  });

  it('a print with Bluetooth off fails with bluetooth_off', async () => {
    bt.powerOn = false;
    const t = makeNativeTransport({ kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:FF', name: 'LP8801' });
    await expect(t.send(Uint8Array.from([1]))).rejects.toMatchObject({ code: 'bluetooth_off' });
  });

  it('prepare() on a Bluetooth transport asks for permission without connecting', async () => {
    const t = makeNativeTransport({ kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:FF', name: 'LP8801' });
    await t.prepare?.();
    expect(bt.calls).toEqual(['requestPermissions', 'isEnabled']);
  });

  it('requestBluetoothAccess asks at setup time and reports a denial', async () => {
    await requestBluetoothAccess();
    expect(bt.permissionGranted).toBe(true);
    bt.permissionGranted = false;
    bt.userGrants = false;
    await expect(requestBluetoothAccess()).rejects.toMatchObject({ code: 'permission_denied' });
  });
});
