import { withTimeout } from './timeout';
import { PrinterError, errorInfo, type PrinterTransport } from './types';

export interface BluetoothSerialPort {
  /** Permission prompt and Bluetooth-on check; may wait for the user. */
  prepare?(): Promise<void>;
  isEnabled(): Promise<boolean>;
  connect(o: { address: string }): Promise<void>;
  write(o: { address: string; value: number[] }): Promise<void>;
  disconnect(o: { address: string }): Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class BluetoothTransport implements PrinterTransport {
  private readonly chunkBytes: number;
  private readonly delayMs: number;
  private readonly settleMs: number;
  private readonly connectMs: number;
  private readonly writeMs: number;
  private readonly closeMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly port: BluetoothSerialPort,
    private readonly c: { address: string },
    o: {
      chunkBytes?: number;
      delayMs?: number;
      /** Pause after the last chunk, so the printer's buffer drains before the link is closed. */
      settleMs?: number;
      /** Hard limits on each native call, in case the plugin never answers. */
      connectMs?: number;
      writeMs?: number;
      closeMs?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.chunkBytes = o.chunkBytes ?? 512;
    this.delayMs = o.delayMs ?? 30;
    this.settleMs = o.settleMs ?? 300;
    this.connectMs = o.connectMs ?? 10_000;
    this.writeMs = o.writeMs ?? 5000;
    this.closeMs = o.closeMs ?? 2000;
    this.sleep = o.sleep ?? realSleep;
  }

  async send(bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    const { address } = this.c;
    let enabled: boolean;
    try {
      // Not timed separately: on first use this waits for the user to answer the permission prompt.
      enabled = await this.port.isEnabled();
    } catch (e) {
      throw this.classify(e, 'unreachable', false);
    }
    if (!enabled) throw new PrinterError('bluetooth_off');
    let sentChunks = 0;
    // Connect is inside the try so a half-open connection (connect failed or timed out) is always closed.
    try {
      try {
        await withTimeout(this.port.connect({ address }), this.connectMs, 'connect');
      } catch (e) {
        throw this.classify(e, 'unreachable', false);
      }
      try {
        for (let i = 0; i < bytes.length; i += this.chunkBytes) {
          if (sentChunks > 0) await this.sleep(this.delayMs);
          await withTimeout(
            this.port.write({ address, value: Array.from(bytes.subarray(i, i + this.chunkBytes)) }),
            this.writeMs,
            'write',
            sentChunks > 0,
          );
          sentChunks++;
        }
        // Only after the whole receipt was written, as its own write.
        if (tail && tail.length > 0) {
          await this.sleep(this.delayMs);
          await withTimeout(this.port.write({ address, value: Array.from(tail) }), this.writeMs, 'write', true);
        }
      } catch (e) {
        // A Bluetooth write resolves once the data is handed to the radio, so write_failed is unreliable:
        // a printer that is off or out of range often "succeeds" here and prints nothing.
        throw this.classify(e, 'write_failed', sentChunks > 0);
      }
      await this.sleep(this.settleMs);
    } finally {
      await this.close();
    }
  }

  async prepare(): Promise<void> {
    await this.port.prepare?.();
  }

  async close(): Promise<void> {
    try {
      await withTimeout(this.port.disconnect({ address: this.c.address }), this.closeMs, 'disconnect');
    } catch {
      // Closing a dead link must not hide the real outcome.
    }
  }

  private classify(e: unknown, fallback: 'unreachable' | 'write_failed', partial: boolean): PrinterError {
    if (e instanceof PrinterError) return e;
    const { code, message } = errorInfo(e);
    if (/bluetooth is disabled/i.test(message)) return new PrinterError('bluetooth_off', partial);
    if (/permission|denied/i.test(`${code} ${message}`)) return new PrinterError('permission_denied', partial, message);
    return new PrinterError(fallback, partial, message);
  }
}
