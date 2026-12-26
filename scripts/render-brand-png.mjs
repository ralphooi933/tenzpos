// Renders the TenzPOS brand SVGs to the Android legacy launcher icons and splash screens.
// Uses headless Edge or Chrome. Usage: node scripts/render-brand-png.mjs
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const res = join(root, 'android/app/src/main/res');
const iconSvg = readFileSync(join(root, 'public/brand/tenzpos-app-icon.svg'), 'utf8');
const markSvg = readFileSync(join(root, 'public/brand/tenzpos-mark.svg'), 'utf8');

const candidates = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error('No headless browser found. Install Edge or Chrome, or set BROWSER_PATH to its executable.');
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), 'tenzpos-brand-'));

let n = 0;

function shot(html, width, height, out, transparent) {
  const page = join(tmp, 'page.html');
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden}${html.css}</style>${html.body}`);
  const started = Date.now();
  try {
    execFileSync(browser, [
    '--headless', '--disable-gpu', `--user-data-dir=${join(tmp, `profile-${n++}`)}`, '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=1',
    ...(transparent ? ['--default-background-color=00000000'] : []),
    `--window-size=${width},${height}`, `--screenshot=${out}`, pathToFileURL(page).href,
  ], { stdio: 'ignore', timeout: 15000 });
  } catch (e) {
    // Headless Edge can linger after writing the screenshot. Accept the file if it was just written.
    if (!(existsSync(out) && statSync(out).mtimeMs >= started)) throw e;
  }
}

const png = (file) => {
  const b = readFileSync(file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};

const icons = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
for (const [density, size] of Object.entries(icons)) {
  const dir = join(res, `mipmap-${density}`);
  const svg = iconSvg.replace('<svg ', `<svg width="${size}" height="${size}" `);
  shot({ css: 'body{background:transparent}svg{display:block}', body: svg }, size, size, join(dir, 'ic_launcher.png'), true);
  const round = svg.replace('rx="56"', 'rx="128"');
  shot({ css: 'body{background:transparent}svg{display:block}', body: round }, size, size, join(dir, 'ic_launcher_round.png'), true);
  console.log(`mipmap-${density}: ${size}x${size}`);
}

for (const name of readdirSync(res).filter((n) => n.startsWith('drawable') && existsSync(join(res, n, 'splash.png')))) {
  const file = join(res, name, 'splash.png');
  const [w, h] = png(file);
  const mark = Math.round(Math.min(w, h) * 0.25);
  const svg = markSvg.replace('<svg ', `<svg width="${mark}" height="${mark}" `);
  shot({ css: `body{background:#0B1A2F;width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center}svg{display:block}`, body: svg }, w, h, file, false);
  const [nw, nh] = png(file);
  if (nw !== w || nh !== h) console.error(`WARNING ${name}/splash.png rendered ${nw}x${nh}, expected ${w}x${h}`);
  console.log(`${name}/splash.png: ${nw}x${nh}`);
}
rmSync(tmp, { recursive: true, force: true });
