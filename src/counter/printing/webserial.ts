// A receipt printer on a computer's serial or paired Bluetooth port (Web Serial). The bytes are the same as the tablet's.
import { withTimeout } from './timeout';
import { PrinterError, errorInfo, type PrinterTransport, type SerialId } from './types';

/** As much of the browser's SerialPort as is used here. */
export interface SerialPortLike {
  getInfo(): SerialId;
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  writable: WritableStream<Uint8Array> | null;
}
export interface SerialLike {
  getPorts(): Promise<SerialPortLike[]>;
}

const matches = (a: SerialId, b: SerialId): boolean =>
  a.usbVendorId === b.usbVendorId && a.usbProductId === b.usbProductId && a.bluetoothServiceClassId === b.bluetoothServiceClassId;

export class WebSerialTransport implements PrinterTransport {
  private port: SerialPortLike | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;

  constructor(
    private readonly serial: SerialLike | undefined,
    private readonly c: SerialId & { baudRate: number },
    private readonly o: { chunkBytes?: number; writeMs?: number; openMs?: number } = {},
  ) {}

  async send(bytes: Uint8Array, tail?: Uint8Array): Promise<void> {
    if (!this.serial) throw new PrinterError('unsupported');
    const openMs = this.o.openMs ?? 8000;
    const writeMs = this.o.writeMs ?? 15_000;
    const chunk = this.o.chunkBytes ?? 512;
    // The browser only lists ports the owner has chosen before.
    const port = (await this.serial.getPorts()).find((p) => matches(p.getInfo(), this.c));
    if (!port) throw new PrinterError('unreachable');
    let sent = 0;
    try {
      try {
        await withTimeout(port.open({ baudRate: this.c.baudRate }), openMs, 'open');
        this.port = port;
        this.writer = port.writable!.getWriter();
      } catch (e) {
        throw e instanceof PrinterError ? e : new PrinterError('unreachable', false, errorInfo(e).message);
      }
      const writer = this.writer;
      const write = async (data: Uint8Array): Promise<void> => {
        try {
          await withTimeout(writer.write(data.slice()), writeMs, 'write', sent > 0);
          sent++;
        } catch (e) {
          throw e instanceof PrinterError ? e : new PrinterError('write_failed', sent > 0, errorInfo(e).message);
        }
      };
      for (let i = 0; i < bytes.length; i += chunk) await write(bytes.subarray(i, i + chunk));
      // Only after the whole receipt went out, as its own write (the cash drawer kick).
      if (tail && tail.length > 0) await write(tail);
      // Closing the stream waits until everything has left the computer; closing the port alone would drop it.
      try {
        await withTimeout(writer.close(), writeMs, 'write', true);
        writer.releaseLock();
        this.writer = null;
      } catch (e) {
        throw e instanceof PrinterError ? e : new PrinterError('write_failed', true, errorInfo(e).message);
      }
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    const { writer, port } = this;
    this.writer = null;
    this.port = null;
    try {
      if (writer) {
        await withTimeout(writer.abort(), 2000, 'close').catch(() => undefined);
        writer.releaseLock();
      }
      if (port) await withTimeout(port.close(), 2000, 'close');
    } catch {
      // Closing a dead link must not hide the real outcome.
    }
  }
}
