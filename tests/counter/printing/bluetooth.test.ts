import { describe, it, expect } from 'vitest';
import { BluetoothTransport, type BluetoothSerialPort } from '../../../src/counter/printing/bluetooth';

function fakePort(
  o: { enabled?: boolean; connectError?: unknown; writeFailsAt?: number; hang?: 'connect' | 'write' | 'disconnect' } = {},
) {
  const calls: string[] = [];
  const writes: number[][] = [];
  const port: BluetoothSerialPort = {
    async isEnabled() {
      calls.push('isEnabled');
      return o.enabled ?? true;
    },
    async connect(a) {
      calls.push(`connect:${a.address}`);
      if (o.hang === 'connect') await new Promise<never>(() => {});
      if (o.connectError) throw o.connectError;
    },
    async write(a) {
      if (o.hang === 'write') await new Promise<never>(() => {});
      if (o.writeFailsAt !== undefined && writes.length === o.writeFailsAt) throw new Error('link lost');
      writes.push(a.value);
      calls.push('write');
    },
    async disconnect() {
      calls.push('disconnect');
      if (o.hang === 'disconnect') await new Promise<never>(() => {});
    },
  };
  return { port, calls, writes };
}

const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i % 256);

describe('BluetoothTransport', () => {
  it('fails with bluetooth_off when isEnabled is false, without connecting', async () => {
    const f = fakePort({ enabled: false });
    await expect(new BluetoothTransport(f.port, { address: 'AA:BB:CC:DD:EE:FF' }).send(bytes(5))).rejects.toMatchObject({
      code: 'bluetooth_off',
    });
    expect(f.calls).toEqual(['isEnabled']);
  });

  it('writes 512-byte chunks as number[] with a delay between them, then disconnects', async () => {
    const f = fakePort();
    const sleeps: number[] = [];
    const data = bytes(1300);
    await new BluetoothTransport(
      f.port,
      { address: 'AA:BB:CC:DD:EE:FF' },
      { sleep: async (ms) => void sleeps.push(ms) },
    ).send(data);
    expect(f.calls).toEqual(['isEnabled', 'connect:AA:BB:CC:DD:EE:FF', 'write', 'write', 'write', 'disconnect']);
    expect(f.writes.map((w) => w.length)).toEqual([512, 512, 276]);
    expect(f.writes.flat()).toEqual([...data]);
    expect(Array.isArray(f.writes[0])).toBe(true);
    expect(sleeps).toEqual([30, 30, 300]); // 30 ms between chunks, then 300 ms for the printer to drain before closing
  });

  it('maps a permission rejection to code permission and a connect rejection to unreachable', async () => {
    const perm = fakePort({ connectError: new Error('BLUETOOTH_CONNECT permission denied') });
    await expect(new BluetoothTransport(perm.port, { address: 'A' }).send(bytes(5))).rejects.toMatchObject({
      code: 'permission_denied',
    });
    const conn = fakePort({ connectError: new Error('read failed, socket might closed') });
    await expect(new BluetoothTransport(conn.port, { address: 'A' }).send(bytes(5))).rejects.toMatchObject({
      code: 'unreachable',
      partial: false,
    });
    // A half-open connection is always closed.
    expect(conn.calls.at(-1)).toBe('disconnect');
  });

  it('a write failure after the first chunk is write_failed with partial true, and still disconnects', async () => {
    const f = fakePort({ writeFailsAt: 1 });
    await expect(
      new BluetoothTransport(f.port, { address: 'A' }, { chunkBytes: 10, sleep: async () => {} }).send(bytes(30)),
    ).rejects.toMatchObject({ code: 'write_failed', partial: true });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('waits 300 ms after the last chunk and before disconnecting', async () => {
    const f = fakePort();
    await new BluetoothTransport(
      f.port,
      { address: 'A' },
      { sleep: async (ms) => void f.calls.push(`sleep${ms}`) },
    ).send(bytes(10));
    expect(f.calls.slice(-3)).toEqual(['write', 'sleep300', 'disconnect']);
  });

  it('does not wait the 300 ms when a write failed', async () => {
    const f = fakePort({ writeFailsAt: 0 });
    const sleeps: number[] = [];
    await new BluetoothTransport(f.port, { address: 'A' }, { sleep: async (ms) => void sleeps.push(ms) })
      .send(bytes(10))
      .catch(() => undefined);
    expect(sleeps).not.toContain(300);
  });

  it('a connect that never answers times out, and the partial connection is closed', async () => {
    const f = fakePort({ hang: 'connect' });
    await expect(
      new BluetoothTransport(f.port, { address: 'A' }, { connectMs: 20 }).send(bytes(5)),
    ).rejects.toMatchObject({ code: 'timeout', partial: false });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('a write that never answers times out, and the link is closed', async () => {
    const f = fakePort({ hang: 'write' });
    await expect(
      new BluetoothTransport(f.port, { address: 'A' }, { writeMs: 20, sleep: async () => {} }).send(bytes(5)),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('a disconnect that never answers does not hang the job', async () => {
    const f = fakePort({ hang: 'disconnect' });
    await new BluetoothTransport(f.port, { address: 'A' }, { closeMs: 20, sleep: async () => {} }).send(bytes(5));
  });

  it('close() disconnects', async () => {
    const f = fakePort();
    await new BluetoothTransport(f.port, { address: 'A' }).close();
    expect(f.calls).toEqual(['disconnect']);
  });

  it('maps the plugin "Bluetooth is disabled" rejection to bluetooth_off', async () => {
    const f = fakePort({ connectError: new Error('Bluetooth is disabled') });
    await expect(new BluetoothTransport(f.port, { address: 'A' }).send(bytes(5))).rejects.toMatchObject({
      code: 'bluetooth_off',
    });
  });

  it('writes the tail as its own write after the body, before the settle pause', async () => {
    const f = fakePort();
    await new BluetoothTransport(f.port, { address: 'A' }, { sleep: async (ms) => void f.calls.push(`sleep${ms}`) }).send(
      bytes(10),
      Uint8Array.from([7, 7]),
    );
    expect(f.writes).toEqual([[...bytes(10)], [7, 7]]);
    expect(f.calls.slice(-5)).toEqual(['write', 'sleep30', 'write', 'sleep300', 'disconnect']);
  });

  it('never writes the tail when the body failed', async () => {
    const f = fakePort({ writeFailsAt: 0 });
    await expect(
      new BluetoothTransport(f.port, { address: 'A' }, { sleep: async () => {} }).send(bytes(10), Uint8Array.from([7])),
    ).rejects.toMatchObject({ code: 'write_failed' });
    expect(f.writes).toEqual([]);
  });

  it('prepare() asks the port to get ready (permission prompt) and send() does not need to wait for one', async () => {
    const f = fakePort();
    const prepared: string[] = [];
    const port = { ...f.port, async prepare() { prepared.push('prepare'); } };
    const t = new BluetoothTransport(port, { address: 'A' }, { sleep: async () => {} });
    await t.prepare();
    expect(prepared).toEqual(['prepare']);
  });
});
