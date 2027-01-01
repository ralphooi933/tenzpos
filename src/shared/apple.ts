// iPad and iPhone: no app in a store yet, so TenzPOS runs from its Home Screen icon.

export type AppleDevice = 'iPad' | 'iPhone';

export function appleDevice(nav: { userAgent: string; maxTouchPoints?: number } = navigator): AppleDevice | null {
  if (/iPhone|iPod/.test(nav.userAgent)) return 'iPhone';
  // An iPad asks for desktop pages and calls itself a Mac; a real Mac has no touch screen.
  if (/iPad/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1)) return 'iPad';
  return null;
}

/**
 * Hands a file to the iPad's or iPhone's own share window (Files, email, AirDrop): a download link is unreliable there.
 * True when it was sent or saved, false when the person closed the window, null when this device cannot share files.
 */
export async function shareFile(name: string, blob: Blob, nav: Navigator = navigator): Promise<boolean | null> {
  const data = { files: [new File([blob], name, { type: blob.type || 'application/octet-stream' })] };
  if (!nav.canShare?.(data)) return null;
  const open = async (): Promise<boolean | null> => {
    try {
      await nav.share(data);
      return true;
    } catch (e) {
      const why = (e as { name?: string }).name;
      if (why === 'AbortError') return false;
      if (why === 'NotAllowedError') return null;
      throw e;
    }
  };
  // Making the file can take longer than a tap counts for, and then the window needs a new tap.
  return (await open()) ?? askForTap(name, open);
}

function askForTap(name: string, open: () => Promise<boolean | null>): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Your file is ready');
    box.className = 'fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4';
    const card = box.appendChild(document.createElement('div'));
    card.className = 'flex w-full max-w-md flex-col gap-3 rounded-2xl bg-raised p-6 text-ink';
    const title = card.appendChild(document.createElement('p'));
    title.className = 'text-2xl font-bold';
    title.textContent = 'Your file is ready';
    const file = card.appendChild(document.createElement('p'));
    file.className = 'break-words text-base text-ink-2';
    file.textContent = name;
    const button = (text: string, look: string): HTMLButtonElement => {
      const b = card.appendChild(document.createElement('button'));
      b.type = 'button';
      b.className = `min-h-14 rounded-xl px-4 text-xl font-semibold ${look}`;
      b.textContent = text;
      return b;
    };
    const go = button('Save or send it', 'bg-primary text-on-primary');
    const no = button('Cancel', 'border border-line bg-surface');
    const end = (sent: boolean): void => {
      box.remove();
      resolve(sent);
    };
    go.onclick = () =>
      void open().then(
        (sent) => sent !== null && end(sent),
        (e: unknown) => {
          box.remove();
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    no.onclick = () => end(false);
    document.body.appendChild(box);
    go.focus();
  });
}
