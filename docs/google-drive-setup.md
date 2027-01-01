# Turning on Google Drive backup (for the operator)

This is for the person who builds and publishes the TenzPOS app, not for shop owners. Without it the app still works: backup to a file is always there, and the Google Drive choice is not shown.

Items marked **check** depend on Google's current rules or screens. Confirm them in the Google Cloud console before you rely on them.

## What the app does with Google

- On Android it asks Google's own account service (Google Identity Services, `AuthorizationClient`) for access. Google does not allow sign-in inside an app's web view, so this is native.
- It asks for one scope only: `https://www.googleapis.com/auth/drive.file`. That covers files the app itself created, nothing else in the Drive.
- No server, no client secret and no API key. The app holds a short-lived access token in memory; the long-term permission is kept by Google Play services on the tablet.
- The tablet needs Google Play services.

## 1. Make the Google Cloud project

1. Go to https://console.cloud.google.com and sign in with the account that will own TenzPOS. Use a company account, not a personal one, if you can.
2. Create a project, for example "TenzPOS".
3. **APIs and services, Library:** find **Google Drive API** and enable it.

## 2. OAuth consent screen (Google Auth Platform)

1. **Branding:** app name "TenzPOS", your support email, developer contact email, and links to your home page, privacy policy and terms. Add the domain to the authorised domains.
2. **Audience:** **External**.
3. **Data access:** add the scope `.../auth/drive.file` and no other.
4. **Publishing status: publish to "In production".** While the status is "Testing", only listed test users can connect and their permission expires after 7 days, so automatic backup would stop every week. **check**
5. Say in your privacy policy that backups are stored, encrypted, in the user's own Google Drive, that you cannot read them, and that the app follows Google's API Services User Data Policy. The bundled privacy pages do not say this yet.

### Verification

- `drive.file` is listed by Google as a **non-sensitive** scope, so the security assessment for restricted Drive scopes should not apply. **check**
- Showing your app name and logo on the consent screen may need Google's brand verification (domain ownership in Search Console, a public home page and privacy policy). Without it, users may see only the domain or a warning. **check**

## 3. Create the Android OAuth client

**Clients, Create client, Android:**

- Package name: `com.tenzpos.counter`
- SHA-1 of the signing certificate. Get it with:

  `keytool -list -v -keystore tenzpos-release.jks -alias tenzpos`

Google matches the app by package name **and** signing key. A build signed with another key cannot connect. Make one Android client per key that you use:

| Build | Key |
|---|---|
| Release APK you hand out | your release key (`docs/android-build.md`) |
| From Google Play | the **app signing key** shown in Play Console, App integrity, because Google re-signs the app **check** |
| Debug builds | the debug keystore (`~/.android/debug.keystore`, password `android`, alias `androiddebugkey`) |

## 4. Put the client id in the build

Copy the Android client id (it ends in `.apps.googleusercontent.com`). It is not a secret.

- **GitHub Actions:** repository **Settings, Secrets and variables, Actions, Variables, New repository variable**: name `VITE_GOOGLE_CLIENT_ID`.
- **On your own computer:** add `VITE_GOOGLE_CLIENT_ID=...` to `.env.local`, then run `npm run cap:sync` and build.

The setting switches the Drive option on. Google itself identifies the app by package name and key, so a wrong key shows up only when someone taps Connect.

## 4b. Windows and Mac computers (Chrome, Edge, Safari)

A browser needs its own client in the **same** project, so that a computer and a tablet see the same backups **check**.

1. **Clients, Create client, Web application.**
2. **Authorised redirect URIs:** `https://<your address>/google.html`, and `http://localhost:4173/google.html` to try it at home. Nothing is needed under JavaScript origins.
3. Set `VITE_GOOGLE_WEB_CLIENT_ID` (it ends in `.apps.googleusercontent.com`; it is not a secret) where the web version is built, and build again.

There is no client secret in the app: do not copy it anywhere. Google gives a browser a pass for about an hour and nothing longer, so on a computer the owner taps once when a backup is due. `vercel.json` already allows the page to reach `https://www.googleapis.com`; another web server needs the same in its `connect-src`.

## 5. Try it on a real tablet

1. Back office, **Settings**, **Backup**: tap **Google Drive**, choose the account, allow access.
2. Make a backup. Check the **TenzPOS Backups** folder in Drive.
3. Close the app, open it, and tap **Back up now**: it must not ask you to sign in again.
4. Turn the internet off and tap **Back up now**: it should say so plainly, then work when the internet is back.
5. Reinstall the app (or use a second tablet) and restore from Google Drive.

## If connecting fails

| What happens | Likely cause |
|---|---|
| The account picker closes, or "connect again" straight away | No Android client for this package name and SHA-1, or the Drive API is not enabled |
| "Access blocked" | Consent screen still in Testing and the account is not a test user |
| Works for a week, then asks again | Publishing status is still "Testing" |

Owners can remove TenzPOS's access at any time at https://myaccount.google.com/permissions. Their backup files stay in their Drive.
