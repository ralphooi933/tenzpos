// Availability and links for the landing page: flip a flag here and every "coming soon" label follows.
// vite.config.ts fills the page with these at build time (and in `npm run site:dev`), so the page needs no script for it.

export type Availability = {
  solo: boolean;
  event: boolean;
  computerApp: boolean;
  usbPrinting: boolean;
  receiptLanguages: boolean;
  einvoice: boolean;
  /** PLACEHOLDER: the public download address of the Android APK. Required once `solo` is true. */
  apkUrl: string;
  /** PLACEHOLDER: the repository is still private, so its links do not open for the public yet. */
  githubUrl: string;
};

export const AVAILABILITY: Availability = {
  solo: false,
  event: false,
  computerApp: false,
  usbPrinting: false,
  receiptLanguages: false, // flip after a real-printer test on the CODENEX
  einvoice: false,
  apkUrl: '',
  githubUrl: 'https://github.com/ralphooi933/tenzpos',
};

/** The e-invoice wording. No compliance claim in either state. */
export const EINVOICE_TEXT = {
  notReady:
    'An e-invoice export is being built, and no accountant has checked it yet. If your business must issue e-invoices now, TenzPOS is not suitable for you yet.',
  ready: 'An e-invoice export for MyInvois is available. Check its output with your accountant before you rely on it.',
};

const FLAGS = { solo: 'solo', event: 'event', computer: 'computerApp', usb: 'usbPrinting', languages: 'receiptLanguages', einvoice: 'einvoice' } as const;

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Resolves `<!--if name-->A<!--else-->B<!--end-->` blocks (not nested) and the `{{github}}`, `{{apk}}`, `{{einvoice}}` tokens. */
export function renderAvailability(html: string, a: Availability = AVAILABILITY): string {
  if (a.solo && !a.apkUrl) throw new Error('site/plans.ts: set apkUrl before turning solo on');
  const tokens: Record<string, string> = {
    github: escapeAttr(a.githubUrl),
    apk: escapeAttr(a.apkUrl),
    einvoice: a.einvoice ? EINVOICE_TEXT.ready : EINVOICE_TEXT.notReady,
  };
  return html
    .replace(/<!--if (\w+)-->([\s\S]*?)<!--end-->/g, (_m, name: string, body: string) => {
      const flag = FLAGS[name as keyof typeof FLAGS];
      if (!flag) throw new Error(`site/plans.ts: unknown flag "${name}"`);
      const [yes = '', no = ''] = body.split('<!--else-->');
      return a[flag] ? yes : no;
    })
    .replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
      const value = tokens[name];
      if (value === undefined) throw new Error(`site/plans.ts: unknown token "${name}"`);
      return value;
    });
}
