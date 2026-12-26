import { withTimeout } from './timeout';
import { PrinterError, errorInfo, type PrinterTransport } from './types';

export interface TcpSocketPort {
  connect(o: { ipAddress: string; port: number; timeout: number }): Promise<{ client: number }>;
  /** `data` is base64. */
  send(o: { client: number; data: string }): Promise<void>;
  disconnect(o: { client: number }): Promise<void>;
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export class LanTransport implements PrinterTransport {
  private readonly chunkBytes: number;
  private readonly connectTimeoutS: number;
  private readonly retries: number;
  private readonly connectMs: number;
  private readonly sendMs: number;
  private readonly closeMs: number;
  /** The open socket, so `close()` can drop one a stuck `send` left behind. */
  private client: number | null = null;

  constructor(
    private readonly port: TcpSocketPort,
    private readonly c: { host: string; port: number },
    o: {
      chunkBytes?: number;
      connectTimeoutS?: number;
      retries?: number;
      /** Hard limits on each native call, in case the plugin never answers. */
      connectMs?: number;
      sendMs?: number;
      closeMs?: number;
    } = {},
  ) {
    this.chunkBytes = o.chunkBytes ?? 1024;
    this.connectTimeoutS = o.connectTimeoutS ?? 5;
    this.retries = o.retries ?? 1;
    this.connectMs = o.connectMs ?? (this.connectTimeoutS + 3) * 1000;
    this.sendMs = o.sendMs ?? 5000;
    this.closeMs = o.closeMs ?? 2000;
  }

  async send(bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    let client: number | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries && client === null; attempt++) {
      const pending = this.port.connect({ ipAddress: this.c.host, port: this.c.port, timeout: this.connectTimeoutS });
      try {
        client = (await withTimeout(pending, this.connectMs, 'connect')).client;
      } catch (e) {
        lastError = e;
        if (e instanceof PrinterError) {
          // The plugin never answered. If it connects later, do not leave that socket open.
          pending.then((r) => this.port.disconnect({ client: r.client })).catch(() => undefined);
          break;
        }
      }
    }
    if (client === null) {
      if (lastError instanceof PrinterError) throw lastError;
      const { code, message } = errorInfo(lastError);
      const timedOut = /timeout|timed out/i.test(`${code} ${message}`);
      throw new PrinterError(timedOut ? 'timeout' : 'unreachable', false, message);
    }
    this.client = client;
    let sentChunks = 0;
    try {
      for (let i = 0; i < bytes.length; i += this.chunkBytes) {
        await withTimeout(
          this.port.send({ client, data: toBase64(bytes.subarray(i, i + this.chunkBytes)) }),
          this.sendMs,
          'send',
          sentChunks > 0,
        );
        sentChunks++;
      }
      // Only after the whole receipt went out, as its own write.
      if (tail && tail.length > 0) {
        await withTimeout(this.port.send({ client, data: toBase64(tail) }), this.sendMs, 'send', true);
      }
    } catch (e) {
      if (e instanceof PrinterError) throw e;
      throw new PrinterError('write_failed', sentChunks > 0, errorInfo(e).message);
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    if (client === null) return;
    this.client = null;
    try {
      await withTimeout(this.port.disconnect({ client }), this.closeMs, 'disconnect');
    } catch {
      // Closing a dead socket must not hide the real outcome.
    }
  }
}
