import { describe, it, expect } from 'vitest';
import { patchGradle, patchManifest, releaseVersionCode, versionCodeFor } from '../../../scripts/android-configure';

const base = `<?xml version="1.0" encoding="utf-8" ?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name">
        <activity android:name=".MainActivity" />
    </application>

    <uses-permission android:name="android.permission.INTERNET" />
</manifest>
`;

const gradle = `android {
    namespace = "com.tenzpos.counter"
    defaultConfig {
        applicationId "com.tenzpos.counter"
        minSdkVersion rootProject.ext.minSdkVersion
        versionCode 1
        versionName "1.0"
    }
}
`;

function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

describe('versionCodeFor', () => {
  it('0.6.0 is 600 and 1.2.3 is 10203', () => {
    expect(versionCodeFor('0.6.0')).toBe(600);
    expect(versionCodeFor('1.2.3')).toBe(10203);
  });
  it('rejects a version that is not major.minor.patch', () => {
    expect(() => versionCodeFor('1.2')).toThrow();
  });
});

describe('releaseVersionCode', () => {
  it('rises with every run and with every version, within Android limits', () => {
    expect(releaseVersionCode('0.1.0', 1)).toBe(1_000_001);
    expect(releaseVersionCode('0.1.0', 2)).toBeGreaterThan(releaseVersionCode('0.1.0', 1));
    expect(releaseVersionCode('0.1.1', 1)).toBeGreaterThan(releaseVersionCode('0.1.0', 9999));
    expect(releaseVersionCode('20.99.99', 9999)).toBeLessThanOrEqual(2_100_000_000);
  });
  it('rejects a run number or version that would not give a rising code', () => {
    expect(() => releaseVersionCode('1.0.0', 0)).toThrow();
    expect(() => releaseVersionCode('1.0.0', 10000)).toThrow();
    expect(() => releaseVersionCode('22.0.0', 1)).toThrow();
  });
});

describe('patchManifest', () => {
  it('adds each permission exactly once and is idempotent', () => {
    const once = patchManifest(base);
    for (const p of ['INTERNET', 'BLUETOOTH_CONNECT', 'BLUETOOTH_SCAN', 'BLUETOOTH"', 'BLUETOOTH_ADMIN']) {
      expect(count(once, `android.permission.${p}`)).toBe(1);
    }
    expect(patchManifest(once)).toBe(once);
  });
  it('marks BLUETOOTH_SCAN neverForLocation and the legacy pair maxSdkVersion 30', () => {
    const out = patchManifest(base);
    expect(out).toMatch(/BLUETOOTH_SCAN"[^>]*usesPermissionFlags="neverForLocation"/);
    expect(out).toMatch(/permission\.BLUETOOTH"[^>]*maxSdkVersion="30"/);
    expect(out).toMatch(/permission\.BLUETOOTH_ADMIN"[^>]*maxSdkVersion="30"/);
  });
  it('turns allowBackup off', () => {
    const out = patchManifest(base);
    expect(out).toContain('android:allowBackup="false"');
    expect(out).not.toContain('android:allowBackup="true"');
  });
  it('adds allowBackup when the application has none', () => {
    const out = patchManifest(base.replace('android:allowBackup="true"', ''));
    expect(count(out, 'android:allowBackup')).toBe(1);
    expect(out).toContain('android:allowBackup="false"');
  });
});

describe('patchGradle', () => {
  const v = { versionName: '0.6.0', versionCode: 600 };
  it('replaces versionName and versionCode and is idempotent', () => {
    const out = patchGradle(gradle, v);
    expect(out).toContain('versionCode 600');
    expect(out).toContain('versionName "0.6.0"');
    expect(out).not.toContain('versionCode 1\n');
    expect(patchGradle(out, v)).toBe(out);
  });
  it('adds both lines when defaultConfig has neither', () => {
    const out = patchGradle('android {\n    defaultConfig {\n        applicationId "x"\n    }\n}\n', v);
    expect(count(out, 'versionCode 600')).toBe(1);
    expect(count(out, 'versionName "0.6.0"')).toBe(1);
  });
  it('throws a clear error when defaultConfig is missing', () => {
    expect(() => patchGradle('android { }', v)).toThrow(/defaultConfig/);
  });
});
