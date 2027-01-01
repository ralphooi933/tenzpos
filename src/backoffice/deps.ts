import type { ReactNode } from 'react';
import type { Gateway } from './data/gateway';

export interface BoDeps {
  gw: Gateway;
  now(): Date;
  newId(): string;
  /** PBKDF2 iterations for new PIN hashes; unset means the hashPin default (100 000). */
  pinIterations?: number;
  /**
   * Stores a product photo (already resized) and returns the URL to save in items.photo_url.
   * Production: the Supabase Storage bucket `product-photos`, under the `${shopId}/` folder. Demo: a data: URL. Unset = no upload.
   */
  /** `prefix` starts the file name: the payment QR's is guarded by the server (20261225610000). */
  uploadPhoto?(file: Blob, ext: string, shopId?: string, prefix?: string): Promise<string>;
  /**
   * Stores the receipt logo, already converted to PNG, in the shop's own folder of the product-photos bucket and returns its
   * object path (`<shop id>/<name>.png`), which is what settings.receipt_logo_url holds. Unset = no upload.
   */
  uploadLogo?(png: Blob, shopId: string): Promise<string>;
  /** The URL an object path of the logo can be shown from (a preview), or null. */
  logoPublicUrl?(path: string): string | null;
  /**
   * Deletes a photo this app stored earlier, given its URL (best effort: it may throw, and a URL that is
   * not a product-photos object is left alone). Production only; unset in the demo.
   */
  deletePhoto?(url: string): Promise<void>;
  /** 'selfhost' (VITE_BILLING_MODE) hides all billing screens and banners. Default 'hosted'. */
  billingMode?: 'hosted' | 'selfhost';
  /** Leaves the app for a Stripe page. Unset: window.location.assign. */
  redirect?(url: string): void;
  /** Set when the back office runs inside the counter in Solo mode. */
  solo?: SoloHooks;
  /** The page was opened from a password-reset link (recoveryFromUrl). */
  recovery?: 'set' | 'expired';
  /** The page was opened from an email link that signs someone in (signedInByLink). */
  fromLink?: boolean;
  /** The page was opened from the link that asks an outside address to confirm a shop's daily report. */
  confirmReport?: string;
}

export interface SoloGuideItem {
  id: string;
  title: string;
  done: boolean;
}

export interface SoloHooks {
  /** Back to the counter. */
  exit(): void;
  openGuide(step?: string): void;
  /** The setup steps, drawn over every page while the setup is open. */
  setup(path: string): ReactNode;
  /** The pages only a shop kept on this device has: its printer, its backup and a stall's counts. */
  page(path: string): ReactNode;
  /** The made-up menu a new shop can start from. */
  sample: { added(): Promise<boolean>; add(deps: BoDeps): Promise<void>; remove(deps: BoDeps): Promise<void> };
  guide(): Promise<{ steps: SoloGuideItem[]; reminderDismissed: boolean }>;
  dismissReminder(): Promise<void>;
  storage(): Promise<{
    dataBytes: number;
    freeBytes: number | null;
    usedBytes: number | null;
    quotaBytes: number | null;
    kept: boolean | null;
    warning: string | null;
  }>;
  /** The backup line or banner for the first screen. */
  backup?(): ReactNode;
  /** Gives back the space of removed records: the device's database does not do it by itself. */
  compact?(): Promise<void>;
  /** Keeps the edition switched in Settings as this tablet's stored choice. */
  setEdition(edition: 'full' | 'event'): Promise<void>;
}

export function realBoDeps(gw: Gateway): BoDeps {
  return {
    gw,
    now: () => new Date(),
    newId: () => crypto.randomUUID(),
    pinIterations: 100_000,
  };
}
