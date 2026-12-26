// Publishes the current web bundle to the tablets: `npm run release:ota [-- --dry-run]`.
// Needs SUPABASE_SERVICE_ROLE_KEY in .env.local (never printed, never written anywhere).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { compareVersions } from '../src/shared/appVersion.ts';
import { sha256Hex, zipDir } from './release-ota-lib.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fail = (msg) => { console.error(`release:ota: ${msg}`); process.exit(1); };

function parseArgs(argv) {
  const o = { dryRun: false, minNative: undefined, apkUrl: null, notes: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--min-native') o.minNative = Number(argv[++i]);
    else if (a === '--apk-url') o.apkUrl = argv[++i] ?? null;
    else if (a === '--notes') o.notes = argv[++i] ?? '';
    else fail(`Unknown option ${a}`);
  }
  return o;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: true });
  if (r.status !== 0) fail(`"${cmd} ${args.join(' ')}" failed`);
}

/** Reads only the two keys this script needs from .env.local; the rest of the file is ignored. */
function readEnv() {
  const wanted = ['VITE_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const out = {};
  const file = `${root}.env.local`;
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && wanted.includes(m[1])) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  for (const k of wanted) if (process.env[k]) out[k] = process.env[k];
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) fail(`package.json version "${version}" must look like 1.2.3`);

if (!opts.dryRun) {
  // Only the files that go into the web bundle must be committed; unrelated local edits
  // (Android gradle files, brand sources) don't block a publish.
  const bundleInputs = ['src', 'public', 'index.html', 'backoffice.html', 'package.json', 'package-lock.json', 'vite.config.ts'];
  const git = spawnSync('git', ['status', '--porcelain', '--', ...bundleInputs], { cwd: root, encoding: 'utf8' });
  if (git.status !== 0) fail('git status failed');
  if (git.stdout.trim() !== '') fail('The app source has uncommitted changes. Commit or stash them first.');
}

run('npm', ['run', 'typecheck']);
run('npm', ['run', 'build']);

const zip = zipDir(`${root}dist`);
const sha = sha256Hex(zip);
mkdirSync(`${root}release`, { recursive: true });
const zipPath = `${root}release/tenzpos-${version}.zip`;
writeFileSync(zipPath, zip);
console.log(`Bundle: ${zipPath}`);
console.log(`Size:   ${zip.length} bytes`);
console.log(`SHA-256: ${sha}`);
if (opts.dryRun) { console.log('Dry run: nothing uploaded.'); process.exit(0); }

const env = readEnv();
if (!env.VITE_SUPABASE_URL) fail('Add VITE_SUPABASE_URL to .env.local.');
if (!env.SUPABASE_SERVICE_ROLE_KEY) {
  fail('Add SUPABASE_SERVICE_ROLE_KEY to .env.local (Supabase → Project settings → API → service_role). It is never printed.');
}

let minNative = opts.minNative;
if (minNative === undefined) {
  const gradle = readFileSync(`${root}android/app/build.gradle`, 'utf8');
  const m = /versionCode\s+(\d+)/.exec(gradle);
  if (!m) fail('Could not read versionCode from android/app/build.gradle');
  minNative = Number(m[1]);
}
if (!Number.isInteger(minNative) || minNative < 1) fail('--min-native must be a whole number of 1 or more');

const supabase = createClient(env.VITE_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const latest = await supabase.rpc('latest_app_release');
if (latest.error) fail(`Could not read the latest release: ${latest.error.message}`);
const published = latest.data?.version;
if (published && compareVersions(version, published) <= 0) {
  fail(`Version ${version} is not higher than the latest published ${published}. Bump package.json first.`);
}

const path = `bundles/${version}.zip`;
const up = await supabase.storage.from('app-updates').upload(path, zip, { contentType: 'application/zip', upsert: false });
if (up.error) fail(`Upload failed: ${up.error.message}`);
const { data: pub } = supabase.storage.from('app-updates').getPublicUrl(path);

const ins = await supabase.from('app_releases').insert({
  version, bundle_url: pub.publicUrl, sha256: sha, min_native_build: minNative, apk_url: opts.apkUrl, notes: opts.notes,
});
if (ins.error) fail(`Could not record the release: ${ins.error.message}`);
console.log(`Published ${version}`);
