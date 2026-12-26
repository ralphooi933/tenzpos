import { describe, it, expect } from 'vitest';
import { LanTransport, type TcpSocketPort } from '../../../src/counter/printing/lan';
import { PrinterError } from '../../../src/counter/printing/types';

function fakePort(
  o: { connectFails?: number; connectError?: unknown; sendFailsAt?: number; hang?: 'connect' | 'send' | 'disconnect' } = {},
) {
  const calls: string[] = [];
  const sent: string[] = [];
  let connects = 0;
  const port: TcpSocketPort = {
    async connect(a) {
      connects++;
      calls.push(`connect:${a.ipAddress}:${a.port}:${a.timeout}`);
      if (o.hang === 'connect') await new Promise<never>(() => {});
      if (o.connectFails !== undefined && connects <= o.connectFails) throw o.connectError ?? new Error('refused');
      return { client: 7 };
    },
    async send(a) {
      if (o.hang === 'send') await new Promise<never>(() => {});
      if (o.sendFailsAt !== undefined && sent.length === o.sendFailsAt) throw new Error('broken pipe');
      sent.push(a.data);
      calls.push('send');
    },
    async disconnect() {
      calls.push('disconnect');
      if (o.hang === 'disconnect') await new Promise<never>(() => {});
    },
  };
  return { port, calls, sent };
}

const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i % 256);
const unb64 = (s: string): number[] => [...atob(s)].map((c) => c.charCodeAt(0));

describe('LanTransport', () => {
  it('connects once, sends the bytes as base64 in chunks of chunkBytes, and always disconnects', async () => {
    const f = fakePort();
    const data = bytes(3000);
    await new LanTransport(f.port, { host: '192.168.1.50', port: 9100 }, { chunkBytes: 1024 }).send(data);
    expect(f.calls).toEqual(['connect:192.168.1.50:9100:5', 'send', 'send', 'send', 'disconnect']);
    expect(f.sent.flatMap(unb64)).toEqual([...data]);
    expect(unb64(f.sent[0] as string).length).toBe(1024);
  });

  it('disconnects even when send throws', async () => {
    const f = fakePort({ sendFailsAt: 0 });
    await expect(new LanTransport(f.port, { host: 'h', port: 1 }).send(bytes(10))).rejects.toMatchObject({
      code: 'write_failed',
      partial: false,
    });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('retries a failed connect once (printer woke up), then fails with unreachable', async () => {
    const ok = fakePort({ connectFails: 1 });
    await new LanTransport(ok.port, { host: 'h', port: 1 }).send(bytes(5));
    expect(ok.calls.filter((c) => c.startsWith('connect')).length).toBe(2);

    const bad = fakePort({ connectFails: 99 });
    const err = await new LanTransport(bad.port, { host: 'h', port: 1 }).send(bytes(5)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrinterError);
    expect(err).toMatchObject({ code: 'unreachable', partial: false });
    expect(bad.calls.filter((c) => c.startsWith('connect')).length).toBe(2);
    expect(bad.calls).not.toContain('disconnect');
  });

  it('a connect timeout maps to code timeout', async () => {
    const f = fakePort({ connectFails: 99, connectError: Object.assign(new Error('x'), { code: 'TIMEOUT' }) });
    await expect(new LanTransport(f.port, { host: 'h', port: 1 }).send(bytes(5))).rejects.toMatchObject({
      code: 'timeout',
      partial: false,
    });
  });

  it('a failure after the first chunk was sent has partial true', async () => {
    const f = fakePort({ sendFailsAt: 1 });
    await expect(
      new LanTransport(f.port, { host: 'h', port: 1 }, { chunkBytes: 100 }).send(bytes(300)),
    ).rejects.toMatchObject({ code: 'write_failed', partial: true });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('a connect that never answers times out without retrying', async () => {
    const f = fakePort({ hang: 'connect' });
    await expect(
      new LanTransport(f.port, { host: 'h', port: 1 }, { connectMs: 20 }).send(bytes(5)),
    ).rejects.toMatchObject({ code: 'timeout', partial: false });
    expect(f.calls.filter((c) => c.startsWith('connect')).length).toBe(1);
  });

  it('a send that never answers times out and closes the socket', async () => {
    const f = fakePort({ hang: 'send' });
    await expect(
      new LanTransport(f.port, { host: 'h', port: 1 }, { sendMs: 20 }).send(bytes(5)),
    ).rejects.toMatchObject({ code: 'timeout', partial: false });
    expect(f.calls.at(-1)).toBe('disconnect');
  });

  it('a disconnect that never answers does not hang the job', async () => {
    const f = fakePort({ hang: 'disconnect' });
    await new LanTransport(f.port, { host: 'h', port: 1 }, { closeMs: 20 }).send(bytes(5));
  });

  it('close() disconnects a socket a stuck send left open', async () => {
    const f = fakePort({ hang: 'send' });
    const t = new LanTransport(f.port, { host: 'h', port: 1 });
    void t.send(bytes(5)).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    await t.close();
    expect(f.calls).toContain('disconnect');
  });

  it('sends the tail as its own send after every body chunk, on the same socket', async () => {
    const f = fakePort();
    await new LanTransport(f.port, { host: 'h', port: 1 }, { chunkBytes: 100 }).send(bytes(150), Uint8Array.from([9, 9]));
    expect(f.calls).toEqual(['connect:h:1:5', 'send', 'send', 'send', 'disconnect']);
    expect(f.sent.length).toBe(3);
    expect(unb64(f.sent[2] as string)).toEqual([9, 9]);
    expect(f.sent.slice(0, 2).flatMap(unb64)).toEqual([...bytes(150)]);
  });

  it('never sends the tail when the body failed', async () => {
    const f = fakePort({ sendFailsAt: 1 });
    await expect(
      new LanTransport(f.port, { host: 'h', port: 1 }, { chunkBytes: 100 }).send(bytes(300), Uint8Array.from([9])),
    ).rejects.toMatchObject({ code: 'write_failed' });
    expect(f.sent.some((d) => unb64(d).length === 1)).toBe(false);
  });

  it('a tail that fails after the body went out is a partial write_failed', async () => {
    const f = fakePort({ sendFailsAt: 1 });
    await expect(
      new LanTransport(f.port, { host: 'h', port: 1 }).send(bytes(10), Uint8Array.from([9])),
    ).rejects.toMatchObject({ code: 'write_failed', partial: true });
  });
});
