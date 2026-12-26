// Renders the web app's icons from the brand SVG with headless Chrome or Edge. Usage: node scripts/render-pwa-icons.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const icon = readFileSync(join(root, 'public/brand/tenzpos-app-icon.svg'), 'utf8');
const browser = [
  process.env.BROWSER_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
if (!browser) throw new Error('No headless browser found; set BROWSER_PATH.');
const tmp = mkdtempSync(join(tmpdir(), 'tenzpos-pwa-'));

const sized = (svg, n) => svg.replace('<svg ', `<svg width="${n}" height="${n}" `);
// A maskable icon is cut to the system's own shape: full-bleed background, symbol inside the middle 80%.
const maskable = icon.replace('rx="56"', 'rx="0"');

for (const [name, size, svg] of [['icon-192', 192, icon], ['icon-512', 512, icon], ['icon-maskable-512', 512, maskable]]) {
  const page = join(tmp, `${name}.html`);
  const out = join(root, `public/brand/${name}.png`);
  writeFileSync(page, `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${sized(svg, size)}`);
  const started = Date.now();
  try {
    execFileSync(browser, ['--headless', '--disable-gpu', `--user-data-dir=${join(tmp, name)}`, '--no-first-run', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--default-background-color=00000000', `--window-size=${size},${size}`, `--screenshot=${out}`,
      pathToFileURL(page).href], { stdio: 'ignore', timeout: 30000 });
  } catch (e) {
    if (!(existsSync(out) && statSync(out).mtimeMs >= started)) throw e;
  }
  console.log(name);
}
try {
  rmSync(tmp, { recursive: true, force: true });
} catch {
  // The browser may still be letting go of its profile.
}
