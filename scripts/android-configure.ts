// Patches the generated Android project: permissions, backup flag, version. Run after `cap add android`
// or `cap sync` with `npm run android:configure`. Erasable TypeScript only, so Node runs it directly.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** `major*10000 + minor*100 + patch`, so 0.6.0 is 600 and 1.2.3 is 10203. */
export function versionCodeFor(version: string): number {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`Version must be major.minor.patch, got "${version}"`);
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}

/**
 * Version code of a release build: the package.json code times 10000, plus the release workflow's run number.
 * It rises with every run, even when package.json is unchanged, and a higher package.json version always wins.
 * Android's ceiling is 2100000000.
 */
export function releaseVersionCode(version: string, runNumber: number): number {
  if (!Number.isInteger(runNumber) || runNumber < 1 || runNumber > 9999) {
    throw new Error(`Run number must be 1 to 9999, got "${runNumber}"`);
  }
  const code = versionCodeFor(version) * 10000 + runNumber;
  if (versionCodeFor(version) === 0 || code > 2_100_000_000) throw new Error(`Version "${version}" gives an unusable version code`);
  return code;
}

const PERMISSIONS: ReadonlyArray<{ name: string; attrs: string }> = [
  { name: 'INTERNET', attrs: '' },
  { name: 'BLUETOOTH_CONNECT', attrs: '' },
  { name: 'BLUETOOTH_SCAN', attrs: ' android:usesPermissionFlags="neverForLocation"' },
  { name: 'BLUETOOTH', attrs: ' android:maxSdkVersion="30"' },
  { name: 'BLUETOOTH_ADMIN', attrs: ' android:maxSdkVersion="30"' },
];

export function patchManifest(xml: string): string {
  let out = xml;
  const missing = PERMISSIONS.filter((p) => !out.includes(`android.permission.${p.name}"`));
  if (missing.length > 0) {
    const lines = missing
      .map((p) => `    <uses-permission android:name="android.permission.${p.name}"${p.attrs} />\n`)
      .join('');
    if (!out.includes('</manifest>')) throw new Error('AndroidManifest.xml has no </manifest>');
    out = out.replace('</manifest>', `${lines}</manifest>`);
  }
  if (/android:allowBackup="[^"]*"/.test(out)) {
    out = out.replace(/android:allowBackup="[^"]*"/, 'android:allowBackup="false"');
  } else {
    if (!out.includes('<application')) throw new Error('AndroidManifest.xml has no <application>');
    out = out.replace('<application', '<application\n        android:allowBackup="false"');
  }
  return out;
}

export function patchGradle(gradle: string, v: { versionName: string; versionCode: number }): string {
  const open = /defaultConfig\s*\{/.exec(gradle);
  if (!open) throw new Error('android/app/build.gradle has no defaultConfig block');
  const start = open.index + open[0].length;
  const end = gradle.indexOf('}', start);
  if (end === -1) throw new Error('android/app/build.gradle has an unclosed defaultConfig block');
  let body = gradle.slice(start, end);
  const code = `versionCode ${v.versionCode}`;
  const name = `versionName "${v.versionName}"`;
  body = /versionCode\s+\d+/.test(body)
    ? body.replace(/versionCode\s+\d+/, code)
    : `${body.replace(/\s*$/, '')}\n        ${code}\n    `;
  body = /versionName\s+"[^"]*"/.test(body)
    ? body.replace(/versionName\s+"[^"]*"/, name)
    : `${body.replace(/\s*$/, '')}\n        ${name}\n    `;
  return gradle.slice(0, start) + body + gradle.slice(end);
}

function main(): void {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  const manifestPath = 'android/app/src/main/AndroidManifest.xml';
  const gradlePath = 'android/app/build.gradle';
  // Set only by the release workflow. Debug and local builds keep the plain package.json code.
  const run = process.env.ANDROID_RELEASE_RUN;
  const versionCode = run ? releaseVersionCode(pkg.version, Number(run)) : versionCodeFor(pkg.version);
  writeFileSync(manifestPath, patchManifest(readFileSync(manifestPath, 'utf8')));
  writeFileSync(gradlePath, patchGradle(readFileSync(gradlePath, 'utf8'), { versionName: pkg.version, versionCode }));
  console.log(`Patched ${manifestPath} and ${gradlePath} for ${pkg.version} (versionCode ${versionCode})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
