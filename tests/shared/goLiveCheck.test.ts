import { compareVersions } from '../../src/shared/appVersion';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkAndroidVersion, checkDist, checkEnvExample, checkMigrations, checkNoCleartext, checkNoDemoInBuild, checkNoSecretFiles, checkSignupOff, formatResult,
} from '../../scripts/go-live-check.mjs';

describe('checkNoSecretFiles', () => {
  it('passes for ordinary files and .env.example', () => {
    expect(checkNoSecretFiles(['src/a.ts', '.env.example', 'docs/x.md']).ok).toBe(true);
  });
  it.each(['.env.local', '.env', '.env.production', 'android/debug.keystore', 'keys/release.jks', 'a/B.KEYSTORE'])(
    'fails when %s is tracked, naming only the file', (f) => {
      const r = checkNoSecretFiles(['src/a.ts', f]);
      expect(r.ok).toBe(false);
      expect(r.detail).toContain(f);
    });
});

describe('checkSignupOff', () => {
  it('passes when every enable_signup is false', () => {
    expect(checkSignupOff('[auth]\nenable_signup = false\n[auth.email]\nenable_signup = false # no\n').ok).toBe(true);
  });
  it('fails when one is true', () => {
    expect(checkSignupOff('[auth]\nenable_signup = false\n[auth.email]\nenable_signup = true\n').ok).toBe(false);
  });
  it('ignores commented lines and fails when there is none', () => {
    expect(checkSignupOff('# enable_signup = false\n').ok).toBe(false);
    expect(checkSignupOff('# enable_signup = true\n[auth]\nenable_signup = false\n').ok).toBe(true);
  });
  it('passes for the real config.toml', () => {
    expect(checkSignupOff(readFileSync('supabase/config.toml', 'utf8')).ok).toBe(true);
  });
});

describe('checkMigrations', () => {
  it('passes for unique sorted names', () => {
    expect(checkMigrations(['20261121000100_a.sql', '20261121000200_b.sql']).ok).toBe(true);
  });
  it('passes whatever order the folder lists them in', () => {
    expect(checkMigrations(['20261121000200_b.sql', '20261121000100_a.sql']).ok).toBe(true);
  });
  it('fails for a duplicate name, a duplicate version, a missing version and a non-sql file', () => {
    expect(checkMigrations(['1_a.sql', '1_a.sql']).ok).toBe(false);
    expect(checkMigrations(['20261121000100_a.sql', '20261121000100_b.sql']).ok).toBe(false);
    expect(checkMigrations(['20261121000100_a.sql', 'b.sql']).ok).toBe(false);
    expect(checkMigrations(['20261121000100_a.sql', '20261121000200_b.txt']).ok).toBe(false);
  });
  it('passes for the real migrations folder', () => {
    expect(checkMigrations(readdirSync('supabase/migrations')).ok).toBe(true);
  });
});

describe('checkDist', () => {
  it('passes when both pages exist and fails when one is missing', () => {
    expect(checkDist(() => true).ok).toBe(true);
    const r = checkDist((p) => p !== 'dist/backoffice.html');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('dist/backoffice.html');
  });
});

describe('checkEnvExample', () => {
  it('finds names whether commented or not, and never reads values', () => {
    const r = checkEnvExample('VITE_SUPABASE_URL=secret-looking\n# VITE_SUPABASE_ANON_KEY=also-secret\n');
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain('secret-looking');
  });
  it('fails when a name is missing', () => {
    const r = checkEnvExample('VITE_SUPABASE_URL=x\n');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('VITE_SUPABASE_ANON_KEY');
  });
  it('passes for the real .env.example', () => {
    expect(checkEnvExample(readFileSync('.env.example', 'utf8')).ok).toBe(true);
  });
});

describe('checkAndroidVersion', () => {
  const gradle = (v: string) => `defaultConfig {\n  versionCode 1000\n  versionName "${v}"\n}`;
  it('passes when equal and fails when different or missing', () => {
    expect(checkAndroidVersion(gradle('1.0.0'), '1.0.0').ok).toBe(true);
    expect(checkAndroidVersion(gradle('0.6.0'), '1.0.0').ok).toBe(false);
    expect(checkAndroidVersion('defaultConfig {}', '1.0.0').ok).toBe(false);
  });
  it('matches the real project files: over-the-air updates may run the web version ahead of the app build', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    const native = /versionName\s+"([^"]+)"/.exec(readFileSync('android/app/build.gradle', 'utf8'))?.[1] ?? '';
    expect(checkAndroidVersion(readFileSync('android/app/build.gradle', 'utf8'), native).ok).toBe(true);
    expect(compareVersions(pkg.version, native)).toBeGreaterThanOrEqual(0);
  });
});

describe('checkNoDemoInBuild', () => {
  const clean = [{ path: 'assets/index-abc.js', data: 'console.log("pos")' }];
  it('passes a build with no demo code', () => {
    expect(checkNoDemoInBuild(clean).ok).toBe(true);
  });
  it.each(['tenzpos-bo-demo-x', 'backoffice/demo/boot', '00000000-0000-4000-8000-0000000000e1', 'DEMO — nothing is saved online'])('fails when a file contains %s', (m) => {
    const r = checkNoDemoInBuild([...clean, { path: 'assets/backoffice-x.js', data: Buffer.from(`a${m}b`) }]);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('assets/backoffice-x.js');
    expect(r.detail).not.toContain(m);
  });
  it('fails on a demo file name and on an empty build', () => {
    expect(checkNoDemoInBuild([{ path: 'assets/tenzpos-bo-demo-x.js', data: '' }]).ok).toBe(false);
    // Solo mode ships PGlite.
    expect(checkNoDemoInBuild([{ path: 'assets/pglite-x.wasm', data: 'PGlite' }]).ok).toBe(true);
    expect(checkNoDemoInBuild([]).ok).toBe(false);
  });
});

describe('formatResult', () => {
  it('prints PASS or FAIL lines', () => {
    expect(formatResult({ name: 'x', ok: true, detail: '' })).toBe('PASS x');
    expect(formatResult({ name: 'x', ok: false, detail: 'why' })).toBe('FAIL x (why)');
  });
});

describe('the release numbers', () => {
  it('android versionCode follows the project formula from the android versionName', async () => {
    const { versionCodeFor } = await import('../../scripts/android-configure.ts');
    const gradle = readFileSync('android/app/build.gradle', 'utf8');
    const native = /versionName\s+"([^"]+)"/.exec(gradle)?.[1] ?? '';
    const code = /versionCode\s+(\d+)/.exec(gradle);
    expect(Number(code?.[1])).toBe(versionCodeFor(native));
    expect(versionCodeFor('1.0.0')).toBe(10000);
  });
});

describe('checkNoCleartext', () => {
  const manifest = '<application android:allowBackup="false"></application>';
  it('passes for a clean config and manifest', () => {
    expect(checkNoCleartext('{"server":{"androidScheme":"https"}}', manifest).ok).toBe(true);
  });
  it('skips the json when it has not been generated', () => {
    expect(checkNoCleartext(null, manifest).ok).toBe(true);
  });
  it('fails on server.cleartext', () => {
    expect(checkNoCleartext('{"server":{"cleartext":true}}', manifest).ok).toBe(false);
  });
  it('fails on allowMixedContent', () => {
    expect(checkNoCleartext('{"android":{"allowMixedContent":true}}', manifest).ok).toBe(false);
  });
  it('fails when the main manifest enables cleartext', () => {
    expect(checkNoCleartext(null, '<application android:usesCleartextTraffic="true"/>').ok).toBe(false);
  });
  it('passes for the real main manifest', () => {
    expect(checkNoCleartext(null, readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8')).ok).toBe(true);
  });
  it('fails when a release-visible network security config permits cleartext', () => {
    const cfg = { path: 'android/app/src/main/res/xml/network_security_config.xml', text: '<network-security-config><base-config cleartextTrafficPermitted="true"/></network-security-config>' };
    expect(checkNoCleartext(null, '<application android:networkSecurityConfig="@xml/network_security_config"/>', [cfg]).ok).toBe(false);
    const dom = { path: 'x.xml', text: '<domain-config cleartextTrafficPermitted="true"/>' };
    expect(checkNoCleartext(null, manifest, [dom]).ok).toBe(false);
    expect(checkNoCleartext(null, manifest, [{ path: 'x.xml', text: '<base-config cleartextTrafficPermitted="false"/>' }]).ok).toBe(true);
  });
  it('passes for the real main and release res/xml files', () => {
    const dir = 'android/app/src/main/res/xml';
    const xml = readdirSync(dir).map((f) => ({ path: `${dir}/${f}`, text: readFileSync(`${dir}/${f}`, 'utf8') }));
    expect(checkNoCleartext(null, readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8'), xml).ok).toBe(true);
  });
});
