import { describe, expect, it, vi } from 'vitest';
import { photoCall } from '../../src/shared/billFiles';

const refuse = (r: string) => new Error(`rejected: ${r}`);

describe('photo calls', () => {
  it('stay with the database until it says it keeps files, and go straight to the function after that', async () => {
    const solo = {};
    const fn = vi.fn();
    expect(await photoCall(solo, async () => ({ status: 'ok' }), fn, refuse)).toEqual({ status: 'ok' });
    expect(await photoCall(solo, async () => ({ data: '/9j/AAAA' }), fn, refuse)).toEqual({ data: '/9j/AAAA' });
    expect(fn).not.toHaveBeenCalled();

    for (const first of [{ status: 'files' }, { data: 'file:abc' }, { rows: [{ data: 'file:abc' }] }]) {
      const server = {};
      const database = vi.fn(async () => first);
      expect(await photoCall(server, database, async () => ({ status: 'ok' }), refuse)).toEqual({ status: 'ok' });
      await photoCall(server, database, async () => ({ status: 'ok' }), refuse);
      expect(database).toHaveBeenCalledTimes(1);
    }
  });

  it('turns the function\'s refusal into the caller\'s own, and lets a fault through to be tried again', async () => {
    await expect(photoCall({}, async () => ({ status: 'files' }), async () => ({ rejected: 'no such photo' }), refuse)).rejects.toThrow('rejected: no such photo');
    await expect(photoCall({}, async () => ({ status: 'files' }), async () => { throw new Error('offline'); }, refuse)).rejects.toThrow('offline');
  });
});
