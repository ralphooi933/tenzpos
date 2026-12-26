import { describe, it, expect } from 'vitest';
import { parsePrinterConfig, loadPrinterConfig, savePrinterConfig } from '../../../src/counter/printing/config';
import { testDeps } from '../helpers';

describe('parsePrinterConfig', () => {
  it.each([
    [{ connection: { kind: 'lan', host: '192.168.1', port: 9100 } }],
    [{ connection: { kind: 'lan', host: '192.168.1.256', port: 9100 } }],
    [{ connection: { kind: 'lan', host: '192.168.1.50', port: 0 } }],
    [{ connection: { kind: 'lan', host: '192.168.1.50', port: 70000 } }],
    [{ connection: { kind: 'lan', host: '192.168.1.50', port: 91.5 } }],
    [{ connection: { kind: 'bluetooth', address: '', name: 'x' } }],
    [{ connection: { kind: 'bluetooth', address: 'AA:BB:CC:DD:EE', name: 'x' } }],
    [{ kind: 'lan', host: '192.168.1.50', port: 9100 }],
    ['junk'],
    [null],
    [{ connection: { kind: 'lan', host: '192.168.1.50', port: 9100 }, cut: 'sideways', kickDrawer: false }],
    [{ connection: { kind: 'lan', host: '192.168.1.50', port: 9100 }, kickDrawer: 'yes' }],
  ])('rejects %j', (bad) => expect(parsePrinterConfig(bad)).toBeNull());

  it('defaults cut to full and kickDrawer to false, and upper-cases the Bluetooth address', () => {
    expect(parsePrinterConfig({ connection: { kind: 'lan', host: '192.168.1.50', port: 9100 } })).toEqual({
      connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
      cut: 'full',
      kickDrawer: false,
    });
    expect(
      parsePrinterConfig({
        connection: { kind: 'bluetooth', address: 'aa:bb:cc:dd:ee:0f', name: 'LP8801' },
        cut: 'none',
        kickDrawer: true,
      }),
    ).toEqual({
      connection: { kind: 'bluetooth', address: 'AA:BB:CC:DD:EE:0F', name: 'LP8801' },
      cut: 'none',
      kickDrawer: true,
    });
  });
});

describe('printer config storage', () => {
  it('round-trips through meta and a corrupt stored value loads as null', async () => {
    const deps = testDeps();
    expect(await loadPrinterConfig(deps)).toBeNull();
    const c = {
      connection: { kind: 'lan' as const, host: '10.0.0.8', port: 9100 },
      cut: 'partial' as const,
      kickDrawer: true,
    };
    await savePrinterConfig(deps, c);
    expect(await loadPrinterConfig(deps)).toEqual(c);
    await deps.db.meta.put({ key: 'printerConfig', value: { connection: { kind: 'lan', host: 'x', port: 1 } } });
    expect(await loadPrinterConfig(deps)).toBeNull();
  });

  it('refuses to save an invalid config', async () => {
    const deps = testDeps();
    await expect(
      savePrinterConfig(deps, { connection: { kind: 'lan', host: 'nope', port: 9100 }, cut: 'full', kickDrawer: false }),
    ).rejects.toThrow();
  });
});
