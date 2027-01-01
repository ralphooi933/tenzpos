# Self-hosting TenzPOS

TenzPOS is free to run yourself under the AGPL-3.0 licence (see `LICENSE`). This guide puts one shop on its own free server: the **Supabase free plan** for the data and **Cloudflare Pages** for the web pages (its free plan allows commercial use). You look after hosting, backups and updates.

Billing is for the hosted service only. A self-hosted copy switches it off. If you want no server at all, see [solo.md](solo.md). To run a paid service for many shops, see [go-live-hosted.md](go-live-hosted.md).

**"(check)"** means the code in this project does not confirm that detail (a provider's rule, price or menu name, or something not tested). Look at it yourself before relying on it.

## Contents

1. [What you need](#step-1)
2. [The free plan's limits](#step-2)
3. [Get the code](#step-3)
4. [Create the Supabase project](#step-4)
5. [Switch on the database extensions](#step-5)
6. [Load the database](#step-6)
7. [Switch billing off](#step-7)
8. [Sign-in settings and logins](#step-8)
9. [Put the web pages on Cloudflare Pages](#step-9)
10. [Tell Supabase your web address](#step-10)
11. [Create your shop](#step-11)
12. [Daily report (optional)](#step-12)
13. [Other scheduled jobs](#step-13)
14. [The tablet](#step-14)
15. [Test everything](#step-15)
16. [Stay within the free plan](#step-16)
17. [Back up](#step-17)
18. [Update safely](#step-18)
19. [If something goes wrong](#step-19)

Wherever you see `<project-ref>` or `your-site.pages.dev`, type your own value without the angle brackets. Never put a password or key in an email, a chat or a screenshot.

---

<a id="step-1"></a>
## 1. What you need

- A free [Supabase](https://supabase.com) account and a free [Cloudflare](https://cloudflare.com) account.
- On your computer: [Node.js](https://nodejs.org) 24 or newer and [Git](https://git-scm.com).
- A password manager (advised).
- For the counter: an Android tablet, and a thermal printer if you print receipts.
- For the email report only: a free [Resend](https://resend.com) account.

- [ ] Accounts created and Node.js installed

<a id="step-2"></a>
## 2. The free plan's limits

Figures were checked on 26 November 2026. Check them again.

| Limit | What it means | How to avoid trouble |
|---|---|---|
| A project with too little activity for about a week is **paused** | The server stops until you press **Resume project** | A shop that trades and syncs daily is normally fine. Before a long holiday, see step 16 |
| **500 MB** database | About 1 to 2 years at 150 sales a day | Check the size monthly (step 16) |
| No downloadable daily backups | If data is lost, only your own copies help | Back up monthly (step 17) |
| File storage and traffic are limited (check) | Product photos use storage | Upload small photos |
| Resend free: 100 emails a day, 3,000 a month | One shop uses about 30 to 60 a month | Nothing needed |

<a id="step-3"></a>
## 3. Get the code

A "terminal" is the window where you type commands. On Windows, open a folder in File Explorer, click the address bar, type `powershell` and press Enter.

```
git clone https://github.com/ralphooi933/tenzpos.git
cd tenzpos
npm install
```

If the download is refused, the repository is not public yet (check). Every command after this is typed inside the `tenzpos` folder.

- [ ] Code downloaded and `npm install` finished

<a id="step-4"></a>
## 4. Create the Supabase project

1. **New project**. Name: `tenzpos`. Region: **Southeast Asia (Singapore)**. Plan: **Free**.
2. Make a long database password and save it.
3. When ready, write down the **project ref** (the short code in the dashboard address).
4. From **Project Settings, API** (check: may be called **API Keys**), copy the **Project URL** and the **anon** key (it may be under **Legacy API keys**).

Never use the `service_role` or secret key in this guide. Anything in a `VITE_` setting is sent to every browser.

- [ ] Project ref, Project URL and anon key saved

<a id="step-5"></a>
## 5. Switch on the database extensions

**Database, Extensions**: switch on `pg_cron` and `pg_net`, and check that `supabase_vault` (Vault) is on. Do this before step 6.

- [ ] Extensions on

<a id="step-6"></a>
## 6. Load the database

```
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push
```

`link` asks for the database password. `db push` lists the database files and asks to confirm: type `Y`. A warning that the database versions differ should be harmless (check). Do not run `npx supabase config push`: that file is for testing on your own computer.

- [ ] `db push` finished without errors

**Bill photos.** `db push` also makes a private bucket, `bill-photos`, closed to everyone but the `bill-files` function. Deploy it now; without it, photos of bills and receipts stay waiting on the devices:

```
npx supabase functions deploy bill-files --no-verify-jwt
```

It needs no secret of its own. To have the files of removed photos deleted even on quiet days, add the hourly job as in [go-live-hosted.md](go-live-hosted.md#step-11) (optional: every new photo also tidies up). To keep photos inside the database instead, run `update app.deployment_config set bill_files = false;` before the first photo.

- [ ] `bill-files` deployed

<a id="step-7"></a>
## 7. Switch billing off

In Supabase, **SQL Editor**, run once, **before anyone creates a shop**:

```sql
update app.deployment_config set billing_mode = 'selfhost';
```

This means no trial, no paywall and no Stripe, and the shop never lapses. Only the database owner can change it. (If you followed an older guide that used `alter database ... set app.billing_mode`, that setting does nothing now; run the line above.)

- [ ] Billing switched off

<a id="step-8"></a>
## 8. Sign-in settings and logins

In Supabase, **Authentication**:

1. **Sign In / Providers**: turn **Allow new users to sign up** **OFF**, so strangers cannot make accounts. Leave **Email** on.
2. **Users, Add user, Create new user**: your own email and a strong password, **Auto Confirm User** ticked. This is the **owner** login.
3. Add one more user for **each tablet** (and each kitchen display), for example `t1@tenzpos.local`, with its own password, **Auto Confirm User** ticked.
4. Anyone else who needs the back office also gets a user here.

There is no "Forgot password" screen in the app, so keep these passwords safe.

- [ ] Sign-ups off; owner and tablet logins created

> **Stopped here? Continue at [step 9](#step-9).** Nothing is public yet.

<a id="step-9"></a>
## 9. Put the web pages on Cloudflare Pages

**a. Settings file.** Copy `.env.example` to a new file named `.env.local` and set these three lines:

```
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<your anon key>
VITE_BILLING_MODE=selfhost
```

The daily report's secrets live in Supabase (step 12), never in this file.

**b. Security headers.** Cloudflare does not read the project's `vercel.json`. Create a file named `_headers` (no ending) in the `public` folder with exactly this:

```
/
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https://*.supabase.co; font-src 'self' data:; connect-src 'self' https://*.supabase.co; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'

/backoffice
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https://*.supabase.co; font-src 'self' data:; connect-src 'self' https://*.supabase.co; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'

/ocr/*
  X-Content-Type-Options: nosniff
  Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'

/order
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  X-Robots-Tag: noindex, nofollow
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.supabase.co; connect-src https://*.supabase.co; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

The `/ocr/*` rule lets the bill-photo text reader run.

These copy the rules in `vercel.json` (check: not tested on Cloudflare). If you use a custom Supabase domain (for example `https://api.example.com`), add it to `connect-src` and `img-src`, or the browser blocks sign-in.

**c. Build and upload.**

```
npm run build
npx wrangler login
npx wrangler pages deploy dist --project-name=<a-name-for-your-site>
```

`login` opens your browser. If asked to create the project, say yes and accept the suggested production branch (check). It prints your address, such as `https://your-site.pages.dev`. Your own domain can be added later under the Pages project, **Custom domains**.

| Page | Address |
|---|---|
| Back office | `https://your-site.pages.dev/backoffice.html` |
| Counter in a browser | `https://your-site.pages.dev/` |
| Customer's QR ordering page | made by the back office's table codes |

The build also contains TenzPOS's sales page (`/site/`). You do not need it, and its sign-up does not work with sign-ups off.

Another static host works too, as long as it allows business use and sends the same headers. Vercel's free Hobby plan is for non-commercial use only.

- [ ] Back office address opens

<a id="step-10"></a>
## 10. Tell Supabase your web address

**Authentication, URL Configuration**:

- **Site URL**: `https://your-site.pages.dev/backoffice.html`
- **Redirect URLs**: `https://your-site.pages.dev/**`, `https://your-site.pages.dev/backoffice.html` and `https://your-site.pages.dev/backoffice`

Add your own domain's addresses too if you use one.

- [ ] Addresses saved

<a id="step-11"></a>
## 11. Create your shop

1. Open the back office and sign in with the **owner** login.
2. **Name your shop**, then **Set up the owner**: your name and a six-digit PIN, twice.
3. Add your menu and staff (each has their own PIN).
4. **Team**: add others by email and role. They join when they sign in with that email.
5. **Devices**: enter the tablet's login email and a device id such as `T1`, and provision it.

- [ ] Shop created, menu added, tablet provisioned

> **Stopped here? Continue at [step 12](#step-12),** or go to [step 13](#step-13) if you do not want the report.

**Moving a one-tablet (Solo) shop here:** the owner does it from the tablet ([solo.md](solo.md#moving-to-a-server)) with your Project URL (it must be https) and anon key. Skip items 2 to 5 above for that shop: the move makes the shop. You need the `product-photos` bucket (made by the migrations), `bill-files` for bill photos and, so the app can make the tablet's login itself, the `device-pair` function (`npx supabase functions deploy device-pair --no-verify-jwt`); without it the app asks for a login you add under **Authentication, Users**. Sign-ups must be allowed, or add the owner's login first. Unfinished uploads are removed after 7 days (`select public.import_cleanup();`).

<a id="step-12"></a>
## 12. Daily report (optional)

More detail: [daily-report.md](daily-report.md). To save reports to Google Drive instead of email, follow [google-drive-report.md](google-drive-report.md) and add `DRIVE_WEBHOOK_URL` and `DRIVE_WEBHOOK_TOKEN` as secrets as well.

1. **Sender.** With your own domain: verify it in Resend and use `Shop <reports@your-domain.com>`. Without one: sign up to Resend with the **same email that will receive the report**, and use `Shop <onboarding@resend.dev>`.
2. In Resend, create an **API key**.
3. Make a random password and keep the result:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

4. In Supabase, **Edge Functions, Secrets**, add:

| Name | Value |
|---|---|
| `RESEND_API_KEY` | the Resend key |
| `REPORT_FROM` | the sender from item 1 |
| `ALERT_EMAIL` | your email, for failure warnings |
| `CRON_SECRET` | the random value |

5. Deploy the function:

```
npx supabase functions deploy daily-report
```

It checks its own secret, so its login (JWT) check is off; `supabase/config.toml` already says so. If it asks for Docker, install and start Docker Desktop (check).

6. In **SQL Editor**, once, replacing the parts in angle brackets:

```sql
select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/daily-report', 'daily_report_url');
select vault.create_secret('<the same CRON_SECRET>', 'daily_report_cron_secret');
select cron.schedule('daily-report', '*/15 * * * *', 'select schedule_daily_report()');
```

7. In the back office, **Settings**: enter the report email, **Save**, **Send test report now**.

- [ ] Test report arrived

<a id="step-13"></a>
## 13. Other scheduled jobs

In **SQL Editor**:

```sql
select cron.schedule('points-expiry', '10-50/10 16 * * *', 'call app.points_expiry_job()');
select cron.schedule('audit-purge', '15-55/10 19 * * *', 'call app.audit_purge_job()');
select jobname, schedule, active from cron.job order by jobname;
```

The first removes expired loyalty points (00:10 Malaysia time). The second removes old activity-log entries (03:15); step 6 may already have created it, and running it again only replaces it.

- [ ] Jobs listed

<a id="step-14"></a>
## 14. The tablet

1. Build the app: [android-build.md](android-build.md).
2. Install it and set up the tablet: [tablet-setup.md](tablet-setup.md). Printers: [printers.md](printers.md).
3. On the **Sync** screen enter **Server URL** (your Project URL), **Anon key**, and the tablet's email and password. Tap **Bind device** and wait for the first sync.

Keep the app's signing key safe: without it, the installed app cannot be updated.

- [ ] Tablet bound and printing

<a id="step-15"></a>
## 15. Test everything

- [ ] Open a shift, make a sale, print the receipt
- [ ] Refund it with the owner PIN; both show in **Sales**, **Receipts**
- [ ] Turn the internet off, sell, turn it on: the sale arrives
- [ ] Close the shift and check the cash totals
- [ ] If you use bookkeeping: add a photo to a supplier bill, open it again, and see the file under **Storage, bill-photos** (a bucket that must say private)
- [ ] If used: order from a table QR code with a real phone
- [ ] If used: the test report arrives

The public QR menu and order status have no rate limit in the database, and requests go straight to Supabase. If someone abuses a table code, switch that table off under **QR ordering** and replace the code.

<a id="step-16"></a>
## 16. Stay within the free plan

**Pausing.** What counts as activity is not published in detail (check). Daily tablet syncs are the dependable proof of use; the scheduled jobs may also count, so do not rely on them alone. Looking at the website does not touch the database.

- [ ] Before a closure longer than a week: sync the tablet and open the Supabase dashboard
- [ ] Read Supabase's warning email the same day it arrives
- If paused: press **Resume project**. Tablets keep their sales and send them afterwards.

**Size.** Once a month, in **SQL Editor**:

```sql
select pg_size_pretty(pg_database_size(current_database()));
```

Above about **350 MB**: export the old days, then use **Delete history** in the back office (it keeps stock and open pre-orders, and needs every tablet synced in the last 15 minutes), or move to a paid plan. The size figure may not drop, but it stops growing.

<a id="step-17"></a>
## 17. Back up

Monthly, and before every update:

1. Back office, **Export**: save the month's Excel file somewhere safe.
2. For a full copy (needs Docker Desktop, check), run these, then move the two files out of the project folder:

```
npx supabase db dump --linked -f backup-structure.sql
npx supabase db dump --linked --data-only -f backup-data.sql
```

These do not include uploaded photos (check), and may not include the logins. Copy the photo files too, bill photos above all: `npx supabase storage cp -r --experimental ss:///bill-photos ./bill-photos-backup --linked` (check). Restoring them is a developer's job.

- [ ] First backup saved

<a id="step-18"></a>
## 18. Update safely

Do it after closing time.

1. On every tablet, **Sync** screen: check **Update readiness** says ready, or **Export backup**.
2. Back up (step 17).
3. Get the new code. Your `.env.local` stays. If `git pull` complains about your `_headers` file, ask for help rather than deleting things.

```
git pull
npm install
npm run build
```

4. **Database first:** `npx supabase db push`
5. `npx supabase functions deploy bill-files --no-verify-jwt`; if you use the report, also `npx supabase functions deploy daily-report`
6. **Web:** `npx wrangler pages deploy dist --project-name=<your-site-name>`
7. **Tablets last:** raise the version in `package.json` before building a new APK, and install it over the old one with the same signing key. Do not uninstall. Over-the-air updates: [auto-update.md](auto-update.md).
8. Sign in and make a test sale.

<a id="step-19"></a>
## 19. If something goes wrong

| Problem | What to do |
|---|---|
| Back office is blank or says it is not configured | Check the lines in `.env.local`, build and upload again |
| New web version is broken | Cloudflare, your Pages project, **Deployments**: roll back to the previous one |
| Cannot sign in | Check the user exists and is confirmed (step 8) and the addresses (step 10) |
| `db push` failed halfway | Fix the cause and run it again; it continues. Updates cannot be undone by a command, so ask a developer before restoring anything |
| Tablet will not sync | Check Wi-Fi, Server URL and Anon key; check the project is not paused |
| Report did not arrive | See [daily-report.md](daily-report.md), "If a report does not arrive" |
| Stop the report | `select cron.unschedule('daily-report');` |

Never uninstall the tablet app while sales are waiting to sync: it deletes them.
