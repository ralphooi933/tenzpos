// @vitest-environment jsdom
// The app's WebView drops a download link, so in the app a file is saved or shared by the native plugin.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob, fileNameFor, shareBlob } from '../../src/shared/download';

const state = vi.hoisted(() => ({
  native: true, canSave: true, shared: true as boolean | undefined, fail: false,
  chunks: [] as { id: string; data: string; first: boolean }[], saved: [] as string[], sharedNames: [] as string[],
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => state.native },
  registerPlugin: () => ({
    info: async () => ({ canSave: state.canSave }),
    writeChunk: async (o: { id: string; data: string; first: boolean }) => {
      if (state.fail) throw new Error('no room');
      state.chunks.push(o);
    },
    saveToDownloads: async (o: { name: string }) => void state.saved.push(o.name),
    shareFile: async (o: { name: string }) => {
      state.sharedNames.push(o.name);
      return state.shared === undefined ? undefined : { shared: state.shared };
    },
  }),
}));

beforeEach(() => {
  Object.assign(state, { native: true, canSave: true, shared: true, fail: false, chunks: [], saved: [], sharedNames: [] });
});

describe('getting a file out of the app', () => {
  it.each(['a.xlsx', 'a.zip', 'a.pdf', 'a.csv', 'a.html', 'a.json'])('saves %s in Downloads', async (name) => {
    expect(await downloadBlob(name, new Blob(['x']))).toBe(true);
    expect(state.saved).toEqual([name]);
  });

  it('hands a large file over in pieces that put it back together exactly', async () => {
    const bytes = new Uint8Array(2_000_000).map((_, i) => i % 251);
    await downloadBlob('big.zip', new Blob([bytes]));
    expect(state.chunks.map((c) => c.first)).toEqual([true, false, false]);
    const back = Buffer.concat(state.chunks.map((c) => Buffer.from(c.data, 'base64')));
    expect(back.equals(Buffer.from(bytes))).toBe(true);
  });

  it('uses the share sheet on an older tablet, and a cancelled share is not a success', async () => {
    state.canSave = false;
    expect(await downloadBlob('a.xlsx', new Blob(['x']))).toBe(true);
    state.shared = false;
    expect(await downloadBlob('a.xlsx', new Blob(['x']))).toBe(false);
    // An app too old to say what happened is not believed.
    state.shared = undefined;
    expect(await shareBlob('a.html', new Blob(['x']))).toBe(false);
  });

  it('says a failure out loud and resolves false', async () => {
    state.fail = true;
    const said = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    expect(await downloadBlob('a.pdf', new Blob(['x']))).toBe(false);
    expect(said).toHaveBeenCalledWith(expect.stringContaining('no room'));
  });

  it('keeps letters of any language and drops what a file name cannot hold', async () => {
    expect(fileNameFor('Pesta 灯节/2026: a?.xlsx')).toBe('Pesta 灯节-2026- a-.xlsx');
    expect(fileNameFor('../.hidden.csv')).toBe('-.hidden.csv');
    const long = fileNameFor(`${'灯'.repeat(100)}.pdf`);
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(200);
    expect(long.endsWith('.pdf')).toBe(true);
  });

  it('is an ordinary download in a browser', async () => {
    state.native = false;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => undefined;
    expect(await downloadBlob('a.csv', new Blob(['x']))).toBe(true);
    expect(click).toHaveBeenCalledOnce();
    expect(state.saved).toEqual([]);
  });
});
