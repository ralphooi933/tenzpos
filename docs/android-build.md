# Building the tablet app (APK)

This guide is for the person who builds the TenzPOS app (application id `com.tenzpos.counter`).

- **For real shops and Google Play:** the signed **release** build. See "Release build" below.
- **For testing:** the **debug** build. There are two ways to make it, Path A and Path B.

- **Path A: Android Studio on your own computer.** Works offline. Needs a lot of free disk space.
- **Path B: GitHub Actions.** GitHub builds the app for you in the cloud. Needs a GitHub account and a private repository. Lighter on your computer.

Nothing is built or uploaded until you choose to.

## Tablets that already have another POS app

TenzPOS has its own application id, so Android treats it as a **separate app**: it installs next to any other app and does not replace or update it. **Nothing moves between the two**: not sales, settings, printer setup or unsent records. Keep the old app until it has synced everything, set TenzPOS up from the start (`docs/tablet-setup.md`), and do not run both on the same day's sales.

## Before you start (both paths)

You need:

- The project folder, with the `android` folder inside it (it is already part of the project).
- Node.js 24 or newer.
- For Path A: Java JDK 21, Android Studio, and about 9 to 13 GB of free disk space.

The app's version number is set in `package.json`. Raise it for every release. Android decides whether an update is newer by the **version code** (see "Version code" below).

## Release build (signed APK and AAB)

The **APK** is what you install on a tablet yourself. The **AAB** is what you upload to Google Play. The `Android release` workflow builds both, signed with your release key.

### 1. Make the release key (once)

On your own computer (Java JDK 21 installed), open a terminal in an empty folder **outside the project** and run this as one command:

`keytool -genkeypair -v -keystore tenzpos-release.jks -alias tenzpos -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=TenzPOS,O=TenzPOS,C=MY"`

It asks you for a password. Use a long one and save it in a password manager. With this kind of keystore the key password is the same as the store password.

### 2. Keep the key safe

**If you lose the key or its password, you can no longer update the app.** Tablets with a sideloaded APK would have to uninstall it, which deletes their local data.

- Keep two copies of `tenzpos-release.jks` in different places (for example an encrypted USB stick and a private cloud vault), and the password in a password manager.
- Never put it in the project folder, an email or a chat. Git ignores `*.jks` and `*.keystore`, but do not rely on that.
- Never replace it with a new one "to fix" a build.

### 3. Add the GitHub secrets

First make the approval step: **Settings, Environments, New environment**, name it `android-release`, turn on **Required reviewers** and add yourself. A release run then waits until someone approves it.

Then, in that environment, choose **Add environment secret** and add all four (not as repository secrets, which any workflow could read):

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file as base64 text. In PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\tenzpos-release.jks")) \| Set-Clipboard` |
| `ANDROID_KEYSTORE_PASSWORD` | the password you typed |
| `ANDROID_KEY_ALIAS` | `tenzpos` |
| `ANDROID_KEY_PASSWORD` | the same password |

### 4. Run the workflow

1. Raise `version` in `package.json`, commit and push.
2. Open **Actions, Android release, Run workflow**.
3. Download the artifact `tenzpos-<version>-<version code>-release` and unzip it. It holds the `.apk` and the `.aab`.

The run stops with a message naming any missing secret. It also stops if the keystore is a debug key. It never signs with a debug or throwaway key. Keep the files of every release you hand out.

### 5. Tell free users about it

The free one-device app looks once a day at the newest release of the public repository (`src/solo/apkUpdate.ts`). To make its "new version" message appear:

1. On GitHub, open the public repository, then **Releases**, **Draft a new release**.
2. Make the tag `v` and the version from `package.json`, for example `v1.2.0`.
3. Attach the signed `.apk`, write in plain words what is new, and publish it (not as a draft or pre-release).

### Version code

A release has version code `(major*10000 + minor*100 + patch) * 10000 + workflow run number`, for example 0.1.0 on run 3 is `1000003`. It rises with every run, so two releases never share a code. The run summary shows it. Do not rename or delete and re-create `android-release.yml`: GitHub would restart the run number.

Over-the-air web updates (`docs/auto-update.md`) compare `--min-native` with this code. When a web update needs a new APK, pass `--min-native <version code of that release>`.

### Minify

Code shrinking (`minifyEnabled`) is **off**. Capacitor and its plugins are found by reflection, and no shrunk build has been tested on a tablet.

### A tablet that has a debug build

The release key differs from the debug key, so a release APK **will not install over a debug build** of TenzPOS. Sync everything or export a backup, uninstall the debug app, install the release APK, and set the tablet up again.

## Google Play internal testing

1. Open a Google Play Console developer account (a one-time fee and identity check).
2. **Create app**: name TenzPOS, type App, then complete the declarations it asks for.
3. Go to **Testing, Internal testing, Create new release**. Keep **Play App Signing** on. Your release key is then the **upload key**.
4. Upload the `.aab`, add release notes, then **Save** and **Roll out**.
5. On the **Testers** tab, add the testers' Google account emails, and send them the opt-in link. They install from Google Play on the tablet.
6. Each later upload needs a higher version code, which the workflow gives you.

Play signs the app it delivers with **Google's** key, not yours. So a tablet that installed the APK yourself cannot be updated from Play, and the other way round: pick one way for each tablet. Going beyond internal testing needs the store listing, privacy policy and data safety form, and some new personal accounts must first run a closed test.

## The debug signing key (make it once, keep it)

This section and Paths A and B are for **debug** builds. Every debug build must be signed with the **same** key, or the tablet will refuse to update the app and the only way forward deletes its local data (see "Updating the app on the tablet"). So you make one key, once, on your own computer, and use that one file for every build, on either path.

1. On your computer (Java JDK 21 installed), open a terminal in an empty folder **outside the project** and run this as one command:
   `keytool -genkeypair -v -keystore debug.keystore -storepass android -keypass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US"`
2. This creates `debug.keystore`. Keep it somewhere safe, and keep a second copy on a USB stick or a second private drive. Never put it in the project folder or in an email. The project ignores `*.keystore` and `*.jks` files, so Git will not take one by mistake, and the build workflow never creates or uploads one.
3. Do not make a second key later. If you build on both paths, both use this same file.

## Path A: Build with Android Studio

### Disk space

Check this before you install anything. Free space on the drive where Android Studio lives is the main risk.

| Item | Rough size |
|---|---|
| Android Studio | about 1.5 GB |
| Android SDK, Android 16 platform (API 36) | about 5 to 8 GB, including tools |
| Emulator image (optional, you do not need it for the tablet) | about 3 GB, skip it |
| Gradle build caches (grow over time) | 2 to 4 GB |

Total: about 9 to 13 GB. If your computer has about 14 GB free, this is too tight. Either free up more space first, or use Path B. You can also install the Android SDK on another drive with more room.

### Steps

1. Install Java JDK 21 (Temurin is a free choice).
2. Install Android Studio. On first start, let it install the Android SDK. Do not install the emulator image.
   Then copy **your one keystore** (from "The signing key" above) to `%USERPROFILE%\.android\debug.keystore` on Windows, or `~/.android/debug.keystore` on Mac/Linux. This is where Android Studio and Gradle look for the debug key, so the APK is signed with the same key as every other build. If a `debug.keystore` is already there from an earlier build that you installed on the tablet, keep that one as your key instead of replacing it.
3. Open a terminal in the project folder and run these commands, one after another:
   - `npm install`
   - `npm run build`
   - `npx cap sync android`
   - `node scripts/android-configure.ts`
4. Open the `android` folder in Android Studio and wait for Gradle to finish syncing.
5. Build the debug APK. Either:
   - Click **Build, Build Bundle(s) / APK(s), Build APK(s)**, or
   - in a terminal inside the `android` folder, run `gradlew assembleDebug` (Windows) or `./gradlew assembleDebug` (Mac/Linux).
6. The APK is at `android/app/build/outputs/apk/debug/app-debug.apk`. Copy it to the tablet (see the tablet guide).

The first build is slow (it downloads things). Later builds are much faster.

## Path B: Build with GitHub Actions

### One-time setup

1. Make a GitHub account if you do not have one.
2. Create a **private** repository and push the project to it. **Do not push until you are ready to go live.** Until then, keep everything on your own computer.
3. Add your keystore as a secret. You made it earlier, in "The signing key" above.
   - Convert the file to base64 (text) on your computer. In Windows PowerShell:
     `[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\debug.keystore"))`
   - In the repository, open **Settings, Secrets and variables, Actions**, click **New repository secret**. Name it `ANDROID_DEBUG_KEYSTORE_BASE64` and paste the text.
   - Keep your copies of the `.keystore` file safe. The workflow never creates a keystore and never uploads one.

The keystore is the key that signs the app. If you lose it, the tablet cannot be updated in place (see "Updating the app" below). Keep copies.

### Each build

1. Open **Actions, Android debug APK, Run workflow**.
2. Leave the option unticked. Click **Run workflow**.
3. Wait for the run to finish (about 10 to 20 minutes the first time).
4. Open the run and download the artifact named like `tenzpos-0.1.0-debug`. Unzip it. You get `app-debug.apk`.
5. Copy the APK to the tablet.

If the signing secret is missing, the run stops with a clear message. The **allow_throwaway_key** option builds with a new random key. That APK **will not install over earlier builds**, and its name ends in `-THROWAWAY-KEY`. Use it only for a test on a spare tablet.

### Cost

GitHub gives free build minutes on private repositories each month. A debug build uses a few minutes of that allowance. Check your account's usage page if you build often.

## Updating the app on the tablet

- The app's screens and logic are packed inside the APK. Updates come as a new APK. The app does not download changes on its own.
- To update, install the new APK over the old one. The tablet keeps the local sales data only when:
  - the package name is the same (`com.tenzpos.counter`),
  - the APK is signed with the same keystore, and
  - the version number is higher than the installed one.
- If the keystore changes or is lost, Android refuses to install over the old app. The only way forward is to uninstall it, which **deletes all local data on the tablet**, including sales that have not yet reached the server. Avoid this.
- **Before every update**, open the **Sync** screen and check **Update readiness**. Either the tablet has synced everything, or export a backup first.

### About the debug build

A debug APK is a **debug build**: it is marked debuggable, which Android allows someone to use to read the app's data. In practice this needs a person with USB access to the tablet (USB debugging switched on and the cable plugged in), so use debug builds for testing only and give shops the release build. Keep USB debugging off on a shop tablet.

### Version mismatch is allowed, within limits

- The tablet tells the server its app version each time it syncs. The back-office **Devices** page shows each tablet's version and flags any tablet that is behind.
- After an update, the tablet resyncs its product list once its queue of unsent sales is empty.
- The app keeps syncing with the server when the server or the tablet is one version apart, in either direction. Update all tablets as soon as you can.

## Technical notes

- Toolchain: Capacitor 8.6.3, `@capacitor/android` 8.6.3, Gradle wrapper committed in `android/`, `compileSdk` and `targetSdk` 36, `minSdk` 24, JDK 21, Node 24 (CI uses the same).
- `android/` was generated with `npx cap add android` (Task 4). Build outputs, `local.properties` and copied web assets are gitignored. The generated project is committed.
- `scripts/android-configure.ts` patches the manifest (permissions for Bluetooth and networking), backup flags, and the version code. Run it after every `cap sync`. The debug and local version code is `major*10000 + minor*100 + patch` (0.6.0 becomes 600); the release workflow sets `ANDROID_RELEASE_RUN` to get the longer release code.
- `capacitor.config.ts` sets `androidScheme: 'https'` so the WebView is a secure context (needed for `crypto.randomUUID`). Setting `CAP_ALLOW_CLEARTEXT=1` allows plain-http Supabase for local debugging only; do not set it for a production build.
- Debug signing: AGP's default debug config reads `$HOME/.android/debug.keystore` (alias `androiddebugkey`, password `android`). The workflow writes the decoded secret to that path, so no Gradle change is needed for debug builds. Release signing is read from the `TENZPOS_*` environment variables in `android/app/build.gradle`; without all of them a local `assembleRelease` produces an unsigned APK. The keystore file itself is the secret; the password is the standard Android debug one. The same file, copied to that path, signs Path A builds.
- Workflow: `.github/workflows/android-debug.yml`, `workflow_dispatch` only (no `push` or `pull_request` trigger). Every action is pinned to a full commit SHA (checkout 4.2.2, setup-node 4.4.0, setup-java 4.7.1 with Temurin 21, upload-artifact 4.6.2, gradle wrapper-validation 4.4.4), and the Gradle wrapper is validated before it runs. The workflow has no keystore job: the only artifact it uploads is the APK. The build job never echoes the secret; GitHub also masks it. `tests/counter/native/workflow.test.ts` checks these rules.
- The APK name is `tenzpos-<package.json version>-debug`, with `-THROWAWAY-KEY` appended when the throwaway key was used.
- Local signing check: `cd android && ./gradlew signingReport` lists the debug key's SHA-256. Compare it with the keystore you expect before distributing.
- The workflows have not been run on GitHub yet.
