import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ native: false }));
vi.mock('../../../src/counter/native/platform', () => ({ isNative: () => state.native }));

import { createPrintService } from '../../../src/counter/printing/service';
import { savePrinterConfig } from '../../../src/counter/printing/config';
import { testDeps } from '../helpers';

beforeEach(() => {
  state.native = false;
});

describe('print service on the web build', () => {
  it('is not configured in a browser even with a saved config, and configured in the tablet app', async () => {
    const deps = testDeps();
    await savePrinterConfig(deps, {
      connection: { kind: 'lan', host: '192.168.1.50', port: 9100 },
      cut: 'full',
      kickDrawer: false,
    });
    const svc = createPrintService(deps, () => ({ send: async () => {} }), { appVersion: '1.0.0' });
    expect(await svc.isConfigured()).toBe(false);
    state.native = true;
    expect(await svc.isConfigured()).toBe(true);
  });

  it('is not configured on the tablet until a printer is saved', async () => {
    state.native = true;
    const svc = createPrintService(testDeps(), () => ({ send: async () => {} }), { appVersion: '1.0.0' });
    expect(await svc.isConfigured()).toBe(false);
  });
});
