import { describe, expect, it } from 'vitest';
import { browserProblem, isDesktopBrowser, type BrowserEnv } from '../../src/solo/capability';
import { deviceModeOffered } from '../../src/shared/mode';

const ua = (userAgent: string, maxTouchPoints = 0) => ({ userAgent, maxTouchPoints });
const good: BrowserEnv = { secure: true, compileWasm: () => undefined, openDatabase: async () => undefined, locks: true };

describe('which browsers are offered "On this computer"', () => {
  it.each([
    ['Windows Chrome', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36', 0, true],
    ['Mac Safari', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18 Safari/605.1.15', 0, true],
    ['Chromebook with touch', 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/140 Safari/537.36', 10, true],
    ['Linux Firefox', 'Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0', 0, true],
    ['Android tablet', 'Mozilla/5.0 (Linux; Android 15; Tab) AppleWebKit/537.36 Chrome/140 Safari/537.36', 5, false],
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', 5, false],
    ['iPad posing as a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18 Safari/605.1.15', 5, false],
  ])('%s', (_name, agent, touch, expected) => {
    expect(isDesktopBrowser(ua(agent, touch))).toBe(expected);
  });

  it('is offered in the app and on a computer only', () => {
    expect(deviceModeOffered(true)).toBe(true);
    expect(deviceModeOffered(false, true)).toBe(true);
    expect(deviceModeOffered(false, false)).toBe(false);
  });

  it('says in plain words why a browser cannot hold a shop', async () => {
    expect(await browserProblem(good)).toBeNull();
    const blocked = () => {
      throw new Error('CompileError: blocked by CSP');
    };
    expect(await browserProblem({ ...good, compileWasm: blocked })).toMatch(/too old/);
    expect(await browserProblem({ ...good, locks: false })).toMatch(/too old/);
    expect(await browserProblem({ ...good, secure: false })).toMatch(/https/);
    expect(await browserProblem({ ...good, openDatabase: () => Promise.reject(new Error('no')) })).toMatch(/private or incognito/);
  });
});
