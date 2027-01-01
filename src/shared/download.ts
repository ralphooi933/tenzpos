import { Capacitor } from '@capacitor/core';
import { handToApp } from '../solo/backup/platform';
import { appleDevice, shareFile } from './apple';

/**
 * Gets a file out of the app. In a browser: a download. In the Android app a download link does nothing, so the file is saved
 * in Downloads/TenzPOS (Android 10 and newer) or handed to the share sheet (older, or when `share` is asked for).
 * Resolves true only when the file was really saved or sent to another app; a cancelled share is false. It never rejects:
 * a failure is told to the person here, so that no screen can stay silent about it.
 */
export async function downloadBlob(name: string, blob: Blob): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return fromBrowser(name, blob);
  return inApp(name, blob, 'save');
}

/** The share sheet in the app; a download in a browser. */
export async function shareBlob(name: string, blob: Blob): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return fromBrowser(name, blob);
  return inApp(name, blob, 'share');
}

async function fromBrowser(name: string, blob: Blob): Promise<boolean> {
  if (appleDevice()) {
    try {
      const sent = await shareFile(fileNameFor(name), blob);
      if (sent !== null) return sent;
    } catch {
      // The share window did not open: a download is the next best.
    }
  }
  linkDownload(name, blob);
  return true;
}

async function inApp(name: string, blob: Blob, how: 'save' | 'share'): Promise<boolean> {
  try {
    return await handToApp(fileNameFor(name), blob, how);
  } catch (e) {
    window.alert(`The file was not saved. ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** A name Android accepts: no path characters, no leading dot, at most 200 bytes. Letters of any language stay. */
export function fileNameFor(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '-').replace(/^[.\s]+/, '') || 'file';
  const size = (s: string) => new TextEncoder().encode(s).length;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : '';
  const stem = Array.from(clean.slice(0, clean.length - ext.length));
  while (size(stem.join('') + ext) > 200) stem.pop();
  return stem.join('') + ext;
}

function linkDownload(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
