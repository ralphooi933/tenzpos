# Tablet auto-update

TenzPOS tablets can pick up a new version of the app by themselves, without anyone installing an APK. This page explains how it works and how to publish.

## How updates reach the tablet

- The tablet asks the server "what is the newest release?" when the app opens and then from time to time while it is signed in.
- If a newer release exists, the tablet downloads it quietly in the background and checks it is intact.
- It installs only at a safe moment, when no sale is in progress, so a cashier is never interrupted mid-sale. The new version starts the next time the app is reloaded.
- If the download fails or is damaged, the tablet keeps running the version it has.

## How to publish a release

1. Change `version` in `package.json` to a higher number (for example `1.0.1`).
2. Commit the change. The app source (src, public, package.json and the Vite config) must have no uncommitted changes.
3. Run `npm run release:ota`.

The script refuses to publish if the version is not higher than the latest published one, if the git tree has uncommitted changes, or if the type check fails. It then builds the app, zips it, and uploads it.

To rehearse without publishing, run `npm run release:ota -- --dry-run`. This builds and zips the app into `release/` and prints the SHA-256 fingerprint, but uploads nothing.

Optional flags: `--notes "text"`, `--min-native <build>`, `--apk-url <url>`.

## Where the service-role key goes

Publishing needs the Supabase service-role key. Put this line in `.env.local` (which is never committed):

```
SUPABASE_SERVICE_ROLE_KEY=...
```

Find it in Supabase under Project settings, API, service_role. The script never prints it and never writes it anywhere. Never put it in `src/` or share it.

## Withdrawing a release

If a release has a problem, hide it from tablets that have not installed it yet. In the Supabase SQL editor run:

```sql
update app_releases set withdrawn = true where version = 'x.y.z';
```

## "A new TenzPOS app is needed"

Some changes cannot be delivered as a web update because they need a newer Android app (for example a new plugin). Each release records the lowest Android app build it works with. If a tablet's installed app is older than that, it will not install the update and shows "A new TenzPOS app is needed". Install the new APK on the tablet once; updates then continue as normal.

## Rolling the tablet back

A tablet never goes backwards to an older version by itself. To undo a bad release:

1. Withdraw the bad release with the SQL above.
2. Fix the problem, raise the version in `package.json` above the bad one, and publish it with `npm run release:ota`.

Tablets then move forward to the fixed version.
