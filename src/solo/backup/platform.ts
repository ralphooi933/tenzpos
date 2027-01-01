// What the tablet itself does for backup: Google sign-in, secure storage for the key, and saving files. In the Android app
// these are the small local plugin TenzBackup (android/.../TenzBackupPlugin.java); in a browser there is only a download.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { appleDevice, shareFile } from '../../shared/apple';
import type { TokenSource } from './drive';
import { DriveError } from './drive';
import { toB64 } from './format';
import type { Stored } from './rules';
import { webGoogle } from './googleWeb';
import { webFolder, webVault } from './webStore';

export interface Vault {
  /** False: the key is kept only while the app runs, and the password must be typed again after a restart. */
  persistent: boolean;
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  remove(): Promise<void>;
  /** A browser gives back the key itself, ready to use, never its bytes. */
  key?(): Promise<{ salt: string; key: CryptoKey } | null>;
}

/** A folder on the computer that the owner chose once. */
export interface Folder {
  /** Null: none chosen yet. */
  readonly name: string | null;
  /** The browser lets us write there now. After the browser was closed it may want a tap first. */
  readonly allowed: boolean;
  /** Finds the folder chosen earlier. */
  load(): Promise<void>;
  /** Opens the browser's folder window (needs a tap). False: closed without choosing. */
  choose(): Promise<boolean>;
  /** Asks the browser again for the folder chosen earlier (needs a tap). */
  allow(): Promise<boolean>;
}

export interface Files {
  /** True when a file can be saved without anyone touching the screen. */
  canAutoSave: boolean;
  save(name: string, bytes: Uint8Array): Promise<void>;
  /** Hands the file to another app (email, chat, a memory stick). */
  share(name: string, bytes: Uint8Array): Promise<void>;
  /** The copies this app saved earlier, for throwing old ones away. */
  list(): Promise<(Stored & { name: string })[]>;
  remove(id: string): Promise<void>;
  /** Only in a computer's browser that can write to a folder. */
  folder?: Folder;
}

export interface BackupPlatform {
  vault: Vault;
  files: Files;
  /** Null: Google Drive is not available in this build. */
  google: TokenSource | null;
}

export function memoryVault(): Vault {
  let value: string | null = null;
  return {
    persistent: false,
    get: async () => value,
    set: async (v) => void (value = v),
    remove: async () => void (value = null),
  };
}

interface NativePlugin {
  info(): Promise<{ canSave: boolean }>;
  secureGet(): Promise<{ value?: string | null }>;
  secureSet(o: { value: string }): Promise<void>;
  secureRemove(): Promise<void>;
  writeChunk(o: { id: string; data: string; first: boolean }): Promise<void>;
  saveToDownloads(o: { id: string; name: string }): Promise<void>;
  /** `shared` is true only when a target was chosen; closing the share sheet is not sharing. */
  shareFile(o: { id: string; name: string }): Promise<{ shared?: boolean } | void>;
  listSaved(): Promise<{ files: { id: string; name: string; size: number; createdAt: number }[] }>;
  deleteSaved(o: { id: string }): Promise<void>;
  driveAuthorize(o: { interactive: boolean }): Promise<{ accessToken: string }>;
  driveClearToken(o: { token: string }): Promise<void>;
}

/** The build-time Google setting (see docs/google-drive-setup.md). */
export const googleClientId = (): string => (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() ?? '';

/** The same project's setting for a browser: another kind of client, tied to the web address. */
export const googleWebClientId = (): string => (import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID as string | undefined)?.trim() ?? '';

const PIECE = 768 * 1024;

/** Large files cross into Android in pieces, read a piece at a time so there is never a second whole copy. */
async function hand(plugin: NativePlugin, blob: Blob): Promise<string> {
  const id = crypto.randomUUID();
  for (let at = 0; at === 0 || at < blob.size; at += PIECE) {
    const piece = new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer());
    await plugin.writeChunk({ id, data: toB64(piece), first: at === 0 });
  }
  return id;
}

/** Saves a file in Downloads, or shares it. True only when that really happened. See shared/download. */
export async function handToApp(name: string, blob: Blob, how: 'save' | 'share'): Promise<boolean> {
  const plugin = registerPlugin<NativePlugin>('TenzBackup');
  const canSave = how === 'save' && (await plugin.info().catch(() => ({ canSave: false }))).canSave;
  const id = await hand(plugin, blob);
  if (canSave) {
    await plugin.saveToDownloads({ id, name });
    return true;
  }
  const answer = await plugin.shareFile({ id, name });
  return answer?.shared === true;
}

function nativePlatform(plugin: NativePlugin, canSave: boolean): BackupPlatform {
  const file = (bytes: Uint8Array) => hand(plugin, new Blob([bytes as Uint8Array<ArrayBuffer>]));
  let token: string | null = null;
  return {
    vault: {
      persistent: true,
      get: async () => (await plugin.secureGet()).value ?? null,
      set: (value) => plugin.secureSet({ value }),
      remove: () => plugin.secureRemove(),
    },
    files: {
      canAutoSave: canSave,
      save: async (name, bytes) => plugin.saveToDownloads({ id: await file(bytes), name }),
      share: async (name, bytes) => void (await plugin.shareFile({ id: await file(bytes), name })),
      list: async () =>
        (await plugin.listSaved()).files.map((f) => ({ id: f.id, name: f.name, createdAt: new Date(f.createdAt).toISOString(), good: f.size > 0 })),
      remove: (id) => plugin.deleteSaved({ id }),
    },
    google: googleClientId() === '' ? null : {
      async get(interactive) {
        if (token && !interactive) return token;
        try {
          token = (await plugin.driveAuthorize({ interactive })).accessToken;
          return token;
        } catch (e) {
          throw new DriveError((e as { code?: string }).code === 'OFFLINE' ? 'offline' : 'sign-in', String(e));
        }
      },
      // Access tokens live only in memory; Android's Google service keeps the long-term grant and makes new ones.
      async invalidate(old) {
        token = null;
        await plugin.driveClearToken({ token: old }).catch(() => undefined);
      },
    },
  };
}

export function webPlatform(): BackupPlatform {
  const download = async (name: string, bytes: Uint8Array): Promise<void> => {
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    // Freed later: some browsers read the file only after the click returns.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  if (appleDevice()) {
    const send = async (name: string, bytes: Uint8Array): Promise<void> => {
      const sent = await shareFile(name, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
      if (sent === null) await download(name, bytes);
    };
    return {
      vault: webVault(),
      files: { canAutoSave: false, save: send, share: send, list: async () => [], remove: async () => undefined },
      // Google's sign-in window has not been tried from a Home Screen icon on a real iPad or iPhone.
      google: null,
    };
  }
  const folder = webFolder();
  return {
    vault: webVault(),
    files: folder
      ? {
          get canAutoSave() {
            return folder.allowed;
          },
          save: folder.save,
          share: download,
          list: folder.list,
          remove: folder.remove,
          folder,
        }
      : { canAutoSave: false, save: download, share: download, list: async () => [], remove: async () => undefined },
    google: googleWebClientId() === '' ? null : webGoogle(googleWebClientId()),
  };
}

export async function backupPlatform(): Promise<BackupPlatform> {
  if (!Capacitor.isNativePlatform()) return webPlatform();
  const plugin = registerPlugin<NativePlugin>('TenzBackup');
  const info = await plugin.info().catch(() => ({ canSave: false }));
  return nativePlatform(plugin, info.canSave);
}
