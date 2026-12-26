// @vitest-environment node
// The Drive client against a stand-in for Google: resumable upload, retries, token refresh, listing.
import { describe, expect, it } from 'vitest';
import { CHUNK, DriveClient, DriveError, FOLDER_NAME } from '../../src/solo/backup/drive';
import { fakeDrive } from './fakeDrive';

const bytes = Uint8Array.from({ length: CHUNK * 2 + 500 }, (_, i) => i % 251);
const meta = { name: 'TenzPOS-a.tenzpos', shopId: 's1', shopName: 'Kedai Aina', createdAt: '2026-12-24T10:00:00.000Z' };
const client = (drive: ReturnType<typeof fakeDrive>) => new DriveClient(drive.tokens, { fetch: drive.fetch, sleep: async () => undefined });
const same = (a: Uint8Array) => expect(Buffer.from(a).equals(Buffer.from(bytes))).toBe(true);

describe('Google Drive', () => {
  it('uploads in pieces into a visible folder, made once', async () => {
    const d = fakeDrive();
    let pauses = 0;
    const file = await client(d).upload(bytes, meta, async () => void pauses++);
    await client(d).upload(bytes, meta);
    expect(d.files.filter((f) => f.name === FOLDER_NAME)).toHaveLength(1);
    expect(file).toMatchObject({ size: bytes.length, shopId: 's1', shopName: 'Kedai Aina', createdAt: meta.createdAt });
    expect(pauses).toBe(3);
    expect(d.log.filter((l) => l.startsWith('PUT'))).toHaveLength(6);
    same(d.backups()[0]!.data);
  });

  it('carries on from where Google got to after a lost connection or a server fault', async () => {
    const d = fakeDrive();
    const drive = client(d);
    let piece = 0;
    await drive.upload(bytes, meta, async () => {
      if (++piece === 2) d.faults.push({ on: 'PUT chunk', fault: 'network' });
      if (piece === 3) d.faults.push({ on: 'PUT chunk', fault: 'server' });
    });
    expect(d.log.filter((l) => l === `PUT chunk bytes */${bytes.length}`)).toHaveLength(2);
    same(d.backups()[0]!.data);
  });

  it('starts again when Google has forgotten the upload', async () => {
    const d = fakeDrive();
    d.faults.push({ on: 'PUT chunk', fault: 'expired' });
    await client(d).upload(bytes, meta);
    expect(d.log.filter((l) => l === 'POST session')).toHaveLength(2);
    same(d.backups()[0]!.data);
  });

  it('gets a new token when the old one is refused, both for calls and for pieces', async () => {
    const d = fakeDrive();
    d.faults.push({ on: 'GET api', fault: 'unauthorized' }, { on: 'PUT chunk', fault: 'unauthorized' });
    await client(d).upload(bytes, meta);
    expect(d.invalidated).toEqual(['token-1', 'token-2']);
    same(d.backups()[0]!.data);
  });

  it('gives up in plain words', async () => {
    const d = fakeDrive();
    d.faults.push(...Array.from({ length: 30 }, () => ({ on: 'GET api', fault: 'network' as const })));
    await expect(client(d).upload(bytes, meta)).rejects.toMatchObject({ problem: 'offline' });
    d.faults.length = 0;
    d.faults.push({ on: 'PUT chunk', fault: 'full' });
    await expect(client(d).upload(bytes, meta)).rejects.toMatchObject({ problem: 'full' });
    d.faults.push({ on: 'GET api', fault: 'unauthorized' }, { on: 'GET api', fault: 'unauthorized' });
    await expect(client(d).list()).rejects.toThrow(DriveError);
  });

  it('lists every page newest first, downloads, and bins', async () => {
    const d = fakeDrive(2);
    const drive = client(d);
    for (const day of [1, 3, 2]) await drive.upload(bytes, { ...meta, createdAt: `2026-12-0${day}T00:00:00.000Z` });
    const list = await drive.list();
    expect(list.map((f) => f.createdAt.slice(8, 10))).toEqual(['03', '02', '01']);
    same(await drive.download(list[0]!.id));
    await drive.trash(list[0]!.id);
    expect(await drive.list()).toHaveLength(2);
  });
});
