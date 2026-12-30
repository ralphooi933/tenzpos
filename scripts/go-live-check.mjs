// Local pre-flight before going live: `npm run golive:check`. Offline, read-only. Prints PASS or FAIL
// lines and never prints a value (no env contents, no file contents), only names and counts.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REQUIRED_ENV_NAMES = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'];

const ok = (name, detail) => ({ name, ok: true, detail });
const bad = (name, detail) => ({ name, ok: false, detail });

/** No tracked file may be an env file with real values, a keystore or a jks. `.env.example` is allowed. */
export function checkNoSecretFiles(trackedFiles) {
  const name = 'no secret files are tracked by git';
  const hits = trackedFiles.filter((f) => {
    const base = f.split('/').pop() ?? f;
    if (base === '.env.example') return false;
    return /^\.env(\..+)?$/.test(base) || /\.(keystore|jks)$/i.test(base);
  });
  return hits.length === 0 ? ok(name, `${trackedFiles.length} files checked`) : bad(name, `tracked: ${hits.join(', ')}`);
}

/** Every `enable_signup` line must be false, and there must be at least one. */
export function checkSignupOff(configToml) {
  const name = 'config.toml has enable_signup = false';
  const lines = configToml.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter((l) => /^enable_signup\s*=/.test(l));
  if (lines.length === 0) return bad(name, 'no enable_signup line found');
  const on = lines.filter((l) => !/^enable_signup\s*=\s*false$/.test(l));
  return on.length === 0 ? ok(name, `${lines.length} setting(s), all false`) : bad(name, `${on.length} setting(s) not false`);
}

/**
 * Migration file names must be unique, start with a 14-digit version (the CLI applies them in that
 * order), have unique versions, and end in .sql. Input order does not matter: readdir order is not guaranteed.
 */
export function checkMigrations(unsorted) {
  const fileNames = [...unsorted].sort();
  const name = 'migration names are unique and sorted';
  const dupes = fileNames.filter((f, i) => fileNames.indexOf(f) !== i);
  if (dupes.length > 0) return bad(name, `duplicate: ${[...new Set(dupes)].join(', ')}`);
  const prefixes = fileNames.map((f) => f.split('_')[0]);
  const dupPrefix = prefixes.filter((p, i) => prefixes.indexOf(p) !== i);
  if (dupPrefix.length > 0) return bad(name, `duplicate version prefix: ${[...new Set(dupPrefix)].join(', ')}`);
  const badVersion = fileNames.filter((f) => !/^\d{14}_/.test(f));
  if (badVersion.length > 0) return bad(name, `no 14-digit version: ${badVersion.join(', ')}`);
  const notSql = fileNames.filter((f) => !f.endsWith('.sql'));
  if (notSql.length > 0) return bad(name, `not .sql: ${notSql.join(', ')}`);
  return ok(name, `${fileNames.length} migrations`);
}

/** The production build must exist: dist with both pages. */
export function checkDist(exists) {
  const name = 'the dist build exists';
  const missing = ['dist/index.html', 'dist/backoffice.html'].filter((p) => !exists(p));
  return missing.length === 0 ? ok(name, 'dist/index.html and dist/backoffice.html') : bad(name, `missing: ${missing.join(', ')} (run npm run build)`);
}

/**
 * Strings that only the offline demo contains (its banner, saved-database name and sample shop id). None may reach a production
 * build. PGlite itself does ship: Solo mode runs the real server on the device with it.
 */
export const DEMO_MARKERS = ['tenzpos-bo-demo', 'backoffice/demo', '00000000-0000-4000-8000-0000000000e1', 'DEMO — nothing is saved online'];

/**
 * `files` is a list of { path, data } for every file of a production build (data a Buffer or string).
 * Fails when any file's name or content has a demo marker. Only file names and counts are printed.
 */
export function checkNoDemoInBuild(files) {
  const name = 'the production build has no demo code';
  if (files.length === 0) return bad(name, 'the build produced no files');
  const hits = [];
  for (const f of files) {
    const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const found = DEMO_MARKERS.filter((m) => f.path.includes(m) || buf.includes(m));
    if (found.length > 0) hits.push(`${f.path} (${found.length} marker${found.length === 1 ? '' : 's'})`);
  }
  return hits.length === 0 ? ok(name, `${files.length} files scanned`) : bad(name, `demo code in: ${hits.join(', ')}`);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, base));
    else out.push({ path: full.slice(base.length + 1).split(sep).join('/'), data: readFileSync(full) });
  }
  return out;
}

/** Runs `vite build` in production mode into a temp folder (dist is not touched) and returns its files. */
export function buildProductionFiles() {
  const outDir = mkdtempSync(join(tmpdir(), 'pos-golive-build-'));
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'production', '--outDir', outDir, '--emptyOutDir'], {
      stdio: 'ignore',
      env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=2048' },
    });
    return listFiles(outDir);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** The variable NAMES (commented or not) must appear in .env.example. Values are never read. */
export function checkEnvExample(text, required = REQUIRED_ENV_NAMES) {
  const name = 'required env var names are in .env.example';
  const missing = required.filter((n) => !new RegExp(`^\\s*#?\\s*${n}\\s*=`, 'm').test(text));
  return missing.length === 0 ? ok(name, required.join(', ')) : bad(name, `missing: ${missing.join(', ')}`);
}

/** android versionName must equal package.json version. Versions are public, so they are shown. */
export function checkAndroidVersion(gradle, packageVersion) {
  const name = 'android versionName matches package.json version';
  const m = /versionName\s+"([^"]*)"/.exec(gradle);
  if (!m) return bad(name, 'no versionName in android/app/build.gradle');
  return m[1] === packageVersion ? ok(name, packageVersion) : bad(name, `android ${m[1]}, package.json ${packageVersion}`);
}

/**
 * A release must not allow plain-http. `capJson` is the generated android/app/src/main/assets/capacitor.config.json
 * (null when missing, e.g. before cap sync: skipped). `manifest` is the main AndroidManifest.xml.
 */
export function checkNoCleartext(capJson, manifest, xmlConfigs = []) {
  const name = 'android cleartext is off';
  const hits = [];
  if (capJson) {
    let cfg = {};
    try { cfg = JSON.parse(capJson); } catch { hits.push('capacitor.config.json is not valid JSON'); }
    if (cfg?.server?.cleartext === true) hits.push('capacitor.config.json server.cleartext');
    if (cfg?.android?.allowMixedContent === true) hits.push('capacitor.config.json android.allowMixedContent');
  }
  if (/android:usesCleartextTraffic\s*=\s*"true"/.test(manifest ?? '')) hits.push('AndroidManifest usesCleartextTraffic');
  // Any res/xml file a release build can see (main, release) that permits cleartext, base-config or domain-config.
  // android/app/src/debug is not passed in, so the debug overlay stays allowed.
  for (const x of xmlConfigs) {
    if (/cleartextTrafficPermitted\s*=\s*"true"/.test(x.text)) hits.push(`${x.path} permits cleartext`);
  }
  if (hits.length > 0) return bad(name, `${hits.join(', ')} (run npm run cap:sync before a release build)`);
  return ok(name, capJson ? 'capacitor.config.json and AndroidManifest' : 'AndroidManifest (capacitor.config.json not generated yet)');
}

export function formatResult(r) {
  return `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ` (${r.detail})` : ''}`;
}

function guarded(name, fn) {
  try {
    return fn();
  } catch (e) {
    return bad(name, `could not check: ${e instanceof Error ? (e.code ?? e.name) : 'error'}`);
  }
}

export function runChecks() {
  const read = (p) => readFileSync(p, 'utf8');
  return [
    guarded('no secret files are tracked by git', () =>
      checkNoSecretFiles(execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean))),
    guarded('config.toml has enable_signup = false', () => checkSignupOff(read('supabase/config.toml'))),
    guarded('migration names are unique and sorted', () => checkMigrations(readdirSync('supabase/migrations'))),
    guarded('the dist build exists', () => checkDist((p) => existsSync(p))),
    guarded('the production build has no demo code', () => checkNoDemoInBuild(buildProductionFiles())),
    guarded('required env var names are in .env.example', () => checkEnvExample(read('.env.example'))),
    guarded('android versionName matches package.json version', () =>
      checkAndroidVersion(read('android/app/build.gradle'), JSON.parse(read('package.json')).version)),
    guarded('android cleartext is off', () =>
      checkNoCleartext(
        existsSync('android/app/src/main/assets/capacitor.config.json') ? read('android/app/src/main/assets/capacitor.config.json') : null,
        read('android/app/src/main/AndroidManifest.xml'),
        ['main', 'release'].flatMap((v) => {
          const dir = `android/app/src/${v}/res/xml`;
          return existsSync(dir)
            ? readdirSync(dir).filter((f) => f.endsWith('.xml')).map((f) => ({ path: `${dir}/${f}`, text: read(`${dir}/${f}`) }))
            : [];
        }))),
  ];
}

function main() {
  const results = runChecks();
  for (const r of results) console.log(formatResult(r));
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
