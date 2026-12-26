import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// No YAML parser is in the dependency tree, so the workflow is checked as text: split into steps at
// the "- name:" / "- uses:" lines (this file has a simple, regular layout).
const read = (p: string): string => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const workflow = read('.github/workflows/android-debug.yml');

interface Step {
  text: string;
}
function steps(text: string): Step[] {
  const out: Step[] = [];
  let cur: string[] | null = null;
  for (const line of text.split('\n')) {
    if (/^ {6}- (name|uses|run):/.test(line)) {
      if (cur) out.push({ text: cur.join('\n') });
      cur = [line];
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) out.push({ text: cur.join('\n') });
  return out;
}

describe('Android workflow', () => {
  it('has steps to inspect', () => {
    expect(steps(workflow).length).toBeGreaterThan(8);
  });

  it('never uploads a keystore as an artifact', () => {
    const uploads = steps(workflow).filter((s) => /upload-artifact/.test(s.text));
    expect(uploads.length).toBeGreaterThan(0); // the APK upload is still there
    for (const u of uploads) {
      expect(u.text).not.toMatch(/keystore|\.jks|DO-NOT-SHARE/i);
    }
  });

  it('has no keystore-generation job or input', () => {
    expect(workflow).not.toMatch(/generate_keystore/);
    expect(workflow).not.toMatch(/^ {2}keystore:/m);
    // keytool is allowed only in the throwaway-key branch, which writes under $HOME/.android.
    for (const s of steps(workflow).filter((x) => /keytool/.test(x.text))) {
      expect(s.text).toContain('$HOME/.android/debug.keystore');
      expect(s.text).toContain('ALLOW_THROWAWAY');
    }
  });

  it('only runs by hand', () => {
    const on = /^on:\n((?: {2}.*\n|\n)+)/m.exec(workflow)?.[1] ?? '';
    expect(on).toMatch(/^ {2}workflow_dispatch:/m);
    expect(on).not.toMatch(/^ {2}(push|pull_request|schedule|workflow_run):/m);
  });

  it('pins every action to a full commit SHA', () => {
    const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1] as string);
    expect(uses.length).toBeGreaterThanOrEqual(5);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });

  it('validates the Gradle wrapper before it is run', () => {
    const list = steps(workflow);
    const validate = list.findIndex((s) => /gradle\/actions\/wrapper-validation@/.test(s.text));
    const build = list.findIndex((s) => /\.\/gradlew/.test(s.text));
    expect(validate).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThan(validate);
  });

  it('reads the signing key only from the secret', () => {
    expect(workflow).toContain('secrets.ANDROID_DEBUG_KEYSTORE_BASE64');
  });
});

describe('Android release workflow', () => {
  const release = read('.github/workflows/android-release.yml');
  const gradle = read('android/app/build.gradle');

  it('only runs by hand and pins every action to a full commit SHA', () => {
    const on = /^on:\n((?: {2}.*\n|\n)+)/m.exec(release)?.[1] ?? '';
    expect(on.trim()).toBe('workflow_dispatch:');
    const uses = [...release.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1] as string);
    expect(uses.length).toBeGreaterThanOrEqual(5);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });

  it('stops on a missing secret and has no debug or throwaway key', () => {
    for (const name of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) {
      expect(release).toContain(`secrets.${name}`);
      expect(release).toContain(`MISSING ${name}"`);
    }
    expect(release).not.toMatch(/keytool|debug\.keystore|assembleDebug|DEBUG_KEYSTORE/);
    expect(release).toContain('assembleRelease bundleRelease');
  });

  it('waits for an approval before the key is used, and takes nothing from a cache', () => {
    expect(release).toMatch(/^ {4}environment: android-release$/m);
    expect(release).not.toMatch(/^\s*cache:/m);
  });

  it('signs a release only from the environment', () => {
    for (const v of ['TENZPOS_KEYSTORE_FILE', 'TENZPOS_STORE_PASSWORD', 'TENZPOS_KEY_ALIAS', 'TENZPOS_KEY_PASSWORD']) {
      expect(gradle).toContain(`System.getenv('${v}')`);
    }
    expect(gradle).not.toContain('signingConfigs.debug');
  });

  it('never uploads the keystore', () => {
    for (const s of steps(release).filter((x) => /upload-artifact/.test(x.text))) {
      expect(s.text).not.toMatch(/keystore|\.jks|RUNNER_TEMP/i);
    }
  });
});

describe('.gitignore', () => {
  it('ignores keystore files so a key can never be committed', () => {
    const lines = read('.gitignore').split('\n').map((l) => l.trim());
    expect(lines).toContain('*.keystore');
    expect(lines).toContain('*.jks');
  });
});
