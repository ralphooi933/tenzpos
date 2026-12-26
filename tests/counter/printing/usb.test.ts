import { describe, expect, it } from 'vitest';
import { parsePrinterConfig } from '../../../src/counter/printing/config';
import { UsbTransport, type UsbPrinterPort } from '../../../src/counter/printing/usb';

const ID = { vendorId: 1155, productId: 22304, serialNumber: 'A1' };
const fail = (code: string, written?: number) => Object.assign(new Error(code), { code, ...(written === undefined ? {} : { data: { written } }) });

/** A fake of the native plugin that records what was asked of it. */
function fakePort(over: Partial<UsbPrinterPort> = {}) {
  const calls: string[] = [];
  const writes: number[][] = [];
  const port: UsbPrinterPort = {
    async requestPermission() {
      calls.push('permission');
      return { granted: true };
    },
    async open() {
      calls.push('open');
    },
    async write(o) {
      calls.push('write');
      writes.push([...atob(o.data)].map((c) => c.charCodeAt(0)));
    },
    async close() {
      calls.push('close');
    },
    ...over,
  };
  return { port, calls, writes };
}

describe('UsbTransport', () => {
  it('writes in chunks, then the drawer kick as its own write, then closes', async () => {
    const f = fakePort();
    await new UsbTransport(f.port, ID, { chunkBytes: 4 }).send(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]), Uint8Array.from([27, 112]));
    expect(f.writes).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9], [27, 112]]);
    expect(f.calls).toEqual(['open', 'write', 'write', 'write', 'write', 'close']);
  });

  it('gives up on a write that never answers, and says part of it may be out', async () => {
    let n = 0;
    const f = fakePort({ write: () => (++n === 1 ? Promise.resolve() : new Promise<void>(() => {})) });
    const t = new UsbTransport(f.port, ID, { chunkBytes: 1, writeMs: 5, graceMs: 5 });
    await expect(t.send(Uint8Array.from([1, 2]), Uint8Array.from([3]))).rejects.toMatchObject({ code: 'timeout', partial: true });
    expect(f.calls).toContain('close');
  });

  it.each([
    ['UNPLUGGED', 'unreachable'],
    ['TIMEOUT', 'timeout'],
    ['WRITE_FAILED', 'write_failed'],
  ])('maps a %s write to %s, without the drawer kick', async (native, code) => {
    let writes = 0;
    const f = fakePort({
      write: async () => {
        writes++;
        throw fail(native, 0);
      },
    });
    await expect(new UsbTransport(f.port, ID).send(Uint8Array.from([1]), Uint8Array.from([2]))).rejects.toMatchObject({ code, partial: false });
    expect(writes).toBe(1);
    expect(f.calls.at(-1)).toBe('close');
  });

  it('is partial when the plugin says bytes got out', async () => {
    const f = fakePort({
      write: async () => {
        throw fail('UNPLUGGED', 512);
      },
    });
    await expect(new UsbTransport(f.port, ID).send(Uint8Array.from([1]))).rejects.toMatchObject({ code: 'unreachable', partial: true });
  });

  it.each([
    ['NOT_FOUND', 'unreachable'],
    ['OPEN_FAILED', 'unreachable'],
    ['PERMISSION_DENIED', 'permission_denied'],
  ])('maps a %s on open to %s and writes nothing', async (native, code) => {
    const f = fakePort({
      open: async () => {
        throw fail(native);
      },
    });
    await expect(new UsbTransport(f.port, ID).send(Uint8Array.from([1]))).rejects.toMatchObject({ code });
    expect(f.writes).toEqual([]);
  });

  it('prepare asks for permission, and reports a refusal or a missing cable', async () => {
    const asked: unknown[] = [];
    const f = fakePort({
      requestPermission: async (o) => {
        asked.push(o);
        return { granted: true };
      },
    });
    await new UsbTransport(f.port, ID).prepare();
    expect(asked).toEqual([ID]);
    const no = fakePort({ requestPermission: async () => ({ granted: false }) });
    await expect(new UsbTransport(no.port, ID).prepare()).rejects.toMatchObject({ code: 'permission_denied' });
    const gone = fakePort({
      requestPermission: async () => {
        throw fail('NOT_FOUND');
      },
    });
    await expect(new UsbTransport(gone.port, ID).prepare()).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('works again after the printer is plugged back in, with the same saved id', async () => {
    let plugged = false;
    const f = fakePort({
      open: async () => {
        if (!plugged) throw fail('NOT_FOUND');
      },
    });
    const t = new UsbTransport(f.port, ID);
    await expect(t.send(Uint8Array.from([1]))).rejects.toMatchObject({ code: 'unreachable' });
    plugged = true;
    await t.send(Uint8Array.from([1]));
    expect(f.writes).toEqual([[1]]);
  });
});

describe('USB printer config', () => {
  const config = (connection: unknown) => parsePrinterConfig({ connection });

  it('keeps the ids, the serial number when there is one, and the name', () => {
    expect(config({ kind: 'usb', vendorId: 1155, productId: 22304, serialNumber: 'A1', name: 'P' })?.connection).toEqual({
      kind: 'usb', vendorId: 1155, productId: 22304, serialNumber: 'A1', name: 'P',
    });
    expect(config({ kind: 'usb', vendorId: 0, productId: 65535, serialNumber: '' })?.connection).toEqual({
      kind: 'usb', vendorId: 0, productId: 65535, name: '',
    });
  });

  it('refuses ids that are not USB ids', () => {
    for (const bad of [undefined, -1, 65536, 1.5, '1155']) {
      expect(config({ kind: 'usb', vendorId: bad, productId: 1 })).toBeNull();
      expect(config({ kind: 'usb', vendorId: 1, productId: bad })).toBeNull();
    }
  });
});
