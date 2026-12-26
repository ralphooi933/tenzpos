/*
 * A slip through the browser's own print window, on any printer the computer has (the computer version of Solo).
 *
 * The page's security rules allow no inline styles, so the slip made by printing/systemHtml.ts is rebuilt inside this page:
 * its stylesheet is added as a constructed stylesheet, and each element's style is set property by property.
 */
import type { SystemPrintJob } from './systemPrint';

const ROOT = 'tz-print';

// Off screen (but laid out, so its length can be measured) until printed; when printing, it is the only thing on the page.
const AROUND = `
@media screen{#${ROOT}{position:fixed;left:-10000px;top:0;width:max-content}}
@media print{body>:not(#${ROOT}){display:none!important}html,body{background:#fff!important;margin:0!important}#${ROOT}{color:#000}}
`;

let cleanUp: (() => void) | null = null;

/** Adds the rules to the page; returns how to change and remove them. */
function addSheet(doc: Document, css: string): { set(css: string): void; remove(): void } {
  if ('adoptedStyleSheets' in doc && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    return {
      set: (next) => sheet.replaceSync(next),
      remove: () => void (doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet)),
    };
  }
  const el = doc.head.appendChild(doc.createElement('style'));
  el.textContent = css;
  return { set: (next) => void (el.textContent = next), remove: () => el.remove() };
}

/** The slip as an element of this page, its inline styles applied in the way the security rules allow. */
function adopt(doc: Document, slip: Element): HTMLElement {
  const styled = [slip, ...slip.querySelectorAll('*')].map((el) => {
    const style = el.getAttribute('style');
    el.removeAttribute('style');
    return style;
  });
  const copy = doc.importNode(slip, true) as HTMLElement;
  [copy, ...copy.querySelectorAll<HTMLElement>('*')].forEach((el, i) => {
    for (const rule of (styled[i] ?? '').split(';')) {
      const colon = rule.indexOf(':');
      if (colon > 0) el.style.setProperty(rule.slice(0, colon).trim(), rule.slice(colon + 1).trim());
    }
  });
  return copy;
}

const MM_PER_PX = 25.4 / 96;

/** How long the slip is on its roll, so the printer cuts after it and not after a whole sheet. */
export function rollHeightMm(root: HTMLElement): number {
  const measured = root.getBoundingClientRect().height * MM_PER_PX;
  if (measured > 0) return Math.ceil(measured + 4);
  // Nothing to measure with: count the lines (7pt text is about 3.4 mm a line).
  const lines = root.querySelectorAll('.line').length + root.querySelectorAll('.line.big').length;
  return Math.ceil(lines * 3.4 + root.querySelectorAll('.logo').length * 24 + root.querySelectorAll('.qr').length * 30 + 10);
}

export async function printInBrowser(job: SystemPrintJob, win: Window = window): Promise<void> {
  const doc = win.document;
  cleanUp?.();
  const page = new DOMParser().parseFromString(job.html, 'text/html');
  const slip = page.querySelector('.slip')!;
  // The slip page's own body rule would restyle the app behind it.
  const css = (page.querySelector('style')?.textContent ?? '').replace(/^body\{[^}]*\}$/m, '') + AROUND;

  const root = doc.createElement('div');
  root.id = ROOT;
  // "print-area": the app's print rule (index.css) hides everything else.
  root.className = 'print-area';
  root.append(adopt(doc, slip));
  doc.body.append(root);
  const sheet = addSheet(doc, css);
  const done = (): void => {
    win.removeEventListener('afterprint', done);
    sheet.remove();
    root.remove();
    if (cleanUp === done) cleanUp = null;
  };
  cleanUp = done;

  // The logo must be drawn before the page is printed.
  await Promise.all([...root.querySelectorAll('img')].map((img) => img.decode?.().catch(() => img.remove())));
  if (job.paper === 'roll80' || job.paper === 'roll58') sheet.set(css.replace(/mm 297mm/, `mm ${rollHeightMm(root)}mm`));
  // Removed only once the print window is done with it (some browsers return from print() straight away).
  win.addEventListener('afterprint', done);
  win.print();
}
