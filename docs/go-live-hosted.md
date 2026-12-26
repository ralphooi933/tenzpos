# Going live: the hosted TenzPOS service

This guide is for the owner who runs one server for many paying shops (yearly: Starter RM348 or Pro RM708, with a 14-day free trial, once for each account; bookkeeping and a 30-day Event pass on top). You do not need to write code. Do the steps in order and tick each box.

A shop running its own free server follows [self-host.md](self-host.md). Solo mode (free, on one device) needs no go-live guide; see [solo.md](solo.md).

**"(check)"** means the code in this project does not confirm that detail (a price, a menu name, a provider's rule, or work that is not finished). Look at it yourself before relying on it.

## Contents

1. [Before you start](#step-1)
2. [Get the code and run the local check](#step-2)
3. [Create the Supabase project](#step-3)
4. [Switch on the database extensions](#step-4)
5. [Load the database](#step-5)
6. [Get your domain](#step-6)
7. [Set up email (Resend)](#step-7)
8. [Sign-in settings](#step-8)
9. [Secrets for the daily report](#step-9)
10. [Deploy the eight functions](#step-10)
11. [Turn on the scheduled jobs](#step-11)
12. [Put the website online](#step-12)
13. [Stripe, in test mode](#step-13)
14. [Legal pages](#step-14)
15. [The Android app](#step-15)
16. [Test as a customer](#step-16)
17. [Protect the public QR pages](#step-17)
18. [Take real money](#step-18)
19. [For each new shop](#step-19)
20. [Monitoring and backups](#step-20)
21. [Updating the live service](#step-21)
22. [Rollback and problems](#step-22)

## Words you will see

- **Supabase** keeps the data, the logins, and small server programs called **functions**.
- **Stripe** takes the card payments. **Resend** sends the emails. **Vercel** shows the web pages.
- A **secret** is a password or key. Never put one in an email, a chat, a screenshot or a project file, except where this guide says.
- **project ref** is the short code in your Supabase dashboard address: `https://supabase.com/dashboard/project/<project-ref>`.

Wherever you see `<project-ref>` or `your-domain.com`, type your own value without the angle brackets.

---

<a id="step-1"></a>
## 1. Before you start

Check current prices for everything below on the provider's own website.

| Account | Plan | Rough cost (check current prices) |
|---|---|---|
| Supabase | **Pro** | about US$25 a month |
| Vercel | **Pro** (or Cloudflare Pages, see step 12) | about US$20 a month per person |
| Resend | Free to start | free for 100 emails a day, then paid |
| Stripe | pay per payment | a fee on each card payment |
| A domain name | yearly | depends on the name |
| GitHub | free | free |

**Why Supabase Pro:** the free plan pauses a project that is not used enough, holds only 500 MB, and has no downloadable daily backups. Paying customers should not depend on it.

On your computer you need [Node.js](https://nodejs.org) 24 or newer and [Git](https://git-scm.com). A password manager is strongly advised.

- [ ] Accounts created, with two-step sign-in switched on for each
- [ ] Node.js and Git installed
- [ ] Malaysian business details ready for Stripe and the legal pages (name, SSM number, address, contact email)

<a id="step-2"></a>
## 2. Get the code and run the local check

A "terminal" is the window where you type commands. On Windows, open the project folder in File Explorer, click the address bar, type `powershell` and press Enter. Every command in this guide is typed there.

```
npm install
npm run build
npm run golive:check
```

Every line of the last command must say PASS. (If it says the build is missing, run `npm run build` again.) If a line says FAIL, ask a developer before going further.

The code must also be in a **private** GitHub repository that you own, because Vercel and the Android build read it from there.

- [ ] All lines say PASS
- [ ] Code is in your GitHub repository

<a id="step-3"></a>
## 3. Create the Supabase project

1. At supabase.com click **New project**.
2. Name: `tenzpos`. Region: **Southeast Asia (Singapore)**. Plan: **Pro**.
3. Make a long database password in your password manager and save it there.
4. Wait until the project says it is ready.
5. Write down the **project ref**.
6. Open **Project Settings, API** (check: the menu may be called **API Keys**). Copy the **Project URL** (`https://<project-ref>.supabase.co`) and the **anon** key (it may be under **Legacy API keys**). Both are public values.

Do **not** copy the `service_role` or secret key anywhere. The functions receive it automatically.

- [ ] Project is in Singapore on Pro
- [ ] Project ref, Project URL and anon key saved

<a id="step-4"></a>
## 4. Switch on the database extensions

In the dashboard, **Database, Extensions**: switch on `pg_cron` and `pg_net`, and check that `supabase_vault` (Vault) is on.

Do this **before** step 5. One clean-up job is created by the database files themselves, and only if `pg_cron` is already on.

- [ ] `pg_cron`, `pg_net` and Vault are on

<a id="step-5"></a>
## 5. Load the database

In the terminal:

```
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push
```

`login` opens your browser. `link` asks for the database password from step 3. `db push` lists the database files ("migrations") and asks you to confirm: type `Y`. A warning that the local database version differs from the online one should be harmless (check).

In the dashboard, **SQL Editor**, run this. The answer must be `hosted` (the normal setting; it switches billing on):

```sql
select billing_mode from app.deployment_config;
```

Never run `npx supabase config push`. The file `supabase/config.toml` is for testing on your own computer and would switch off sign-ups.

- [ ] `db push` finished without errors
- [ ] `billing_mode` says `hosted`

**Where bill photos are kept.** `db push` also makes a **private** bucket, `bill-photos`, and one policy, `bill_photos_closed`, that keeps every signed-in person, tablet and stranger out of it. Only the `bill-files` function (step 10) reads and writes it, after the database has said the caller may. Never make the bucket public and never add a policy for it. Check:

```sql
select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'bill-photos';
select policyname, permissive, roles, qual from pg_policies where tablename = 'objects' and policyname = 'bill_photos_closed';
select bill_files from app.deployment_config;
```

The answers must be: `false`, `1000000`, the three types; one row marked `RESTRICTIVE`; `true`.

- [ ] Bucket private, policy present

> **Stopped here? Continue at [step 6](#step-6).** Nothing is public yet.

<a id="step-6"></a>
## 6. Get your domain

Buy a domain (for example `your-domain.com`) from any registrar. You will add DNS records to it in steps 7 and 12. DNS changes can take from a few minutes to a day.

- [ ] Domain bought, and you can open its DNS settings

<a id="step-7"></a>
## 7. Set up email (Resend)

The hosted service sends two kinds of email: sign-up confirmations and each shop's daily report. Both need a **verified domain**. Without one, Resend delivers only to your own address.

1. At resend.com, **Domains, Add domain**: enter your domain.
2. Copy every DNS record Resend shows into your domain's DNS settings, exactly.
3. Wait until Resend says **Verified**.
4. **API Keys, Create API key**. Save it in your password manager.

The free plan allows 100 emails a day and 3,000 a month (checked 26 November 2026; check again). Every shop's report counts, so upgrade Resend before you reach about 50 shops.

Sign-up and password emails share this account. The server limits test reports and "please confirm" emails (5 a day for each shop, 30 a day in all), but daily reports are not capped, so watch the daily total: when it runs out, new customers cannot confirm their email.

- [ ] Domain shows **Verified**
- [ ] API key saved

<a id="step-8"></a>
## 8. Sign-in settings

In Supabase, **Authentication** (menu names may differ, check):

1. **Sign In / Providers**
   - **Allow new users to sign up**: **OFF** for now. You switch it on at the very end of [step 18](#step-18), when Stripe takes real money and the test data is gone. Until then you make test accounts yourself (step 16).
   - **Email**: on. **Confirm email**: **ON**. This is required: team invitations trust the email address.
   - Minimum password length: **8** (the sign-up form asks for 8).
   - **Secure password change**: **ON** (changing a password then needs a recent sign-in).
   - Leave **CAPTCHA protection OFF**. The sign-up form cannot send a CAPTCHA yet, so switching it on stops all sign-ups.
2. **URL Configuration**
   - **Site URL**: `https://your-domain.com/backoffice.html` (this is where the confirmation email link lands).
   - **Redirect URLs**, add each one:
     - `https://your-domain.com/**`
     - `https://your-domain.com/backoffice.html`
     - `https://your-domain.com/backoffice`
3. **Emails, SMTP settings**: enable **custom SMTP**. Supabase's built-in mail is only for testing and will not reach your customers (check).

| Field | Value (from Resend's SMTP page, check) |
|---|---|
| Host | `smtp.resend.com` |
| Port | `465` |
| Username | `resend` |
| Password | your Resend API key |
| Sender email | `no-reply@your-domain.com` |
| Sender name | `TenzPOS` |

4. **Rate Limits**: check how many emails an hour are allowed, and raise it if you expect many sign-ups (check). With CAPTCHA off, a robot can use up this hourly allowance and delay real customers' sign-up and password emails. If Supabase's Auth logs show that, switch sign-ups off for a while and ask a developer to add CAPTCHA to the forms.

**Forgot password** is on the back office sign-in screen. It emails a link that opens `backoffice.html?reset=1`; the `https://your-domain.com/**` redirect URL above allows it. Keep the standard **Reset password** email template, or keep `{{ .ConfirmationURL }}` in yours.

- [ ] Sign-ups OFF, Confirm email ON, Secure password change ON, CAPTCHA off
- [ ] Site URL and the three redirect URLs saved
- [ ] Custom SMTP saved

<a id="step-9"></a>
## 9. Secrets for the daily report

Make one long random password for the schedule. Keep the result for this step and step 11:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

In Supabase, **Edge Functions, Secrets**, add:

| Name | Value |
|---|---|
| `RESEND_API_KEY` | the key from step 7 |
| `REPORT_FROM` | `TenzPOS <reports@your-domain.com>` |
| `ALERT_EMAIL` | your own email; failure warnings go here |
| `CRON_SECRET` | the long random value you just made |

Do not add `DRIVE_WEBHOOK_URL` or `DRIVE_WEBHOOK_TOKEN`. The Google Drive export is for self-hosted servers only (one Drive for the whole server); a hosted server ignores them and emails each shop its report.

`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically. Do not add them.

- [ ] Four secrets added

<a id="step-10"></a>
## 10. Deploy the eight functions

```
npx supabase functions deploy daily-report
npx supabase functions deploy billing-checkout
npx supabase functions deploy billing-portal
npx supabase functions deploy billing-webhook --no-verify-jwt
npx supabase functions deploy device-pair --no-verify-jwt
npx supabase functions deploy shop-purge --no-verify-jwt
npx supabase functions deploy bill-files --no-verify-jwt
npx supabase functions deploy billing-renew --no-verify-jwt
```

`--no-verify-jwt` matters for the last six: none of those callers is always logged in the usual way, and each function does its own check (Stripe's signature; the owner's login or the pairing code; the schedule's secret; `bill-files` checks the login or that secret). `daily-report` also runs without the login check, which `supabase/config.toml` already says. If a command asks for Docker, install and start Docker Desktop (check).

In **Edge Functions** you should now see all eight. `billing-checkout` and `billing-portal` must show the login (JWT) check **on**, the other six **off**.

`bill-files` keeps the photos of supplier bills and receipts. Without it, photos wait on the devices and are never saved on the server.

`shop-purge` stops the card renewals of shops that asked to be closed, closes them after their 30 days (step 11), and deletes records only after 7 years and only if you switch purging on. `billing-renew` emails an invoice with a payment link to shops that pay by bank transfer (FPX), 30 days before their year ends.

- [ ] Eight functions deployed

<a id="step-11"></a>
## 11. Turn on the scheduled jobs

There are five. In **SQL Editor**, replace the two values in angle brackets and run:

```sql
select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/daily-report', 'daily_report_url');
select vault.create_secret('<the same CRON_SECRET as step 9>', 'daily_report_cron_secret');

select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/shop-purge', 'shop_purge_url');
select vault.create_secret('<the same CRON_SECRET as step 9>', 'shop_purge_cron_secret');

select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/bill-files', 'bill_files_url');
select vault.create_secret('<the same CRON_SECRET as step 9>', 'bill_files_cron_secret');

select cron.schedule('bill-files', '5 * * * *', 'select schedule_bill_files()');

select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/billing-renew', 'billing_renew_url');
select vault.create_secret('<the same CRON_SECRET as step 9>', 'billing_renew_cron_secret');

select cron.schedule('daily-report', '*/15 * * * *', 'select schedule_daily_report()');
select cron.schedule('shop-purge', '45 19 * * *', 'select schedule_shop_purge()');
select cron.schedule('billing-renew', '15 1 * * *', 'select schedule_billing_renewals()');
select cron.schedule('points-expiry', '10-50/10 16 * * *', 'call app.points_expiry_job()');
select cron.schedule('audit-purge', '15-55/10 19 * * *', 'call app.audit_purge_job()');
```

| Job | When | What it does |
|---|---|---|
| `bill-files` | every hour | deletes the files of removed photos, and moves pictures that arrived with a moved one-tablet shop into file storage |
| `daily-report` | every 15 minutes | sends each shop's report once its send time has passed |
| `shop-purge` | 03:45 Malaysia time | stops the renewal of shops waiting to be closed, closes them after 30 days, and after 7 years deletes them only if you switch purging on |
| `billing-renew` | 09:15 Malaysia time | ends lapsed bookkeeping and plan changes on time, and sends renewal invoices to shops that pay by bank |
| `points-expiry` | every 10 minutes, 00:10 to 00:50 Malaysia time | removes expired loyalty points, shop by shop (failures are in `app.job_runs`) |
| `audit-purge` | every 10 minutes, 03:15 to 03:55 Malaysia time | removes old activity-log entries, shop by shop |

Running `cron.schedule` again with the same name replaces the job, so it is safe to repeat. The `vault.create_secret` lines run **once only**.

Check all five are listed, and after 15 minutes that they succeed:

```sql
select jobname, schedule, active from cron.job order by jobname;
select jobid, status, return_message, start_time from cron.job_run_details order by start_time desc limit 10;
```

- [ ] Five jobs listed and active

### Closing shops: what happens, and leave the purge off

An owner can ask to close their shop (**Settings, Delete my shop**) and change their mind within 30 days. The server stops their subscription renewing at once. After the 30 days the `shop-purge` job **closes** the shop: logins and tablets are removed, and names and contact details of members, staff and contacts are blanked. The business records stay, read-only, for 7 years (to the end of the seventh calendar year after closing). This closing runs by itself once the job is on.

**The final deletion after 7 years is switched off**, and stays off until you turn on `app.deployment_config.purge_enabled` in the SQL Editor. No lawyer has checked the 7 years, and a deletion cannot be undone, so leave it off unless you are sure.

If a former owner asks for their records: check who they are, have them make a login, then run (SQL Editor):

```sql
select id, name from shops order by name;
select app.open_closed_shop('<shop id>', '<their email>');   -- they can sign in, read and export; nothing can be changed
select app.close_records_access('<shop id>');                -- when they are done
```

- [ ] Recent runs say `succeeded`

> **Stopped here? Continue at [step 12](#step-12).** The server is ready; no website yet.

<a id="step-12"></a>
## 12. Put the website online

**Do not use Vercel's free Hobby plan.** It is for non-commercial use only. Use **Vercel Pro** (below), or **Cloudflare Pages**, whose free plan allows commercial use.

### Vercel Pro

1. At vercel.com, **Add New, Project**, and import your GitHub repository (allow access to that repository only).
2. Framework preset: **Vite**. Build command: `npm run build`. Output directory: `dist`.
3. **Environment Variables** (Production):

| Name | Value |
|---|---|
| `VITE_SUPABASE_URL` | the Project URL from step 3 |
| `VITE_SUPABASE_ANON_KEY` | the anon key from step 3. **Never** the service_role key |
| `VITE_BILLING_MODE` | `hosted` |

4. Click **Deploy**. The security headers come from `vercel.json`.
5. **Settings, Domains**: add `your-domain.com` and copy the DNS records it shows into your domain's DNS settings.

After paying or managing a subscription, Stripe sends people back to the back office's **Billing** screen. No redirect rule is needed.

### Cloudflare Pages instead

Follow the hosting step in [self-host.md](self-host.md#step-9), with `VITE_BILLING_MODE=hosted`. Then add Cloudflare to both privacy pages (step 14).

### Your pages

| Page | Address |
|---|---|
| Sales page with sign-up (give this to customers) | `https://your-domain.com/site/` (check) |
| Back office | `https://your-domain.com/backoffice.html` |
| Counter in a browser | `https://your-domain.com/` |

The sales page links to the self-host guide on GitHub. Those links do not open while the repository is private. TenzPOS is AGPL-3.0: the people who use your service must be able to get the source code of the version you run. Some "coming soon" labels on the sales page are controlled by `site/plans.ts` (check: arrives with the landing page work).

- [ ] All three addresses open over `https`

<a id="step-13"></a>
## 13. Stripe, in test mode

In the Stripe Dashboard switch on **Test mode** (or a sandbox, check) first. Do every item here once in test mode and once again in live mode (step 18).

### 13.1 Payment methods

**Settings, Payment methods**: turn on **Cards** and **FPX**. FPX asks for your Business Registration Number (SSM) and may take a review (check).

- Cards renew by themselves each year.
- **FPX cannot renew by itself** (Stripe's documentation says it takes one payment at a time). A shop that pays by FPX gets an invoice with a payment link before its year ends.
- **DuitNow is not listed by Stripe** for this kind of account in its public documentation (checked December 2026). Do not promise it. If Stripe later offers it to you, its code name can be added to `STRIPE_BANK_METHODS` (check).

### 13.2 Products and prices

**Product catalogue, Add product**, four times. Each price is **Recurring**, currency **MYR**, billing period **Yearly**. Copy each `price_...` id.

| Product name | Amount (MYR, yearly) | Secret it goes into |
|---|---|---|
| TenzPOS Starter | 348.00 | `STRIPE_PRICE_STARTER` |
| TenzPOS Pro | 708.00 | `STRIPE_PRICE_PRO` |
| TenzPOS Bookkeeping | 228.00 | `STRIPE_PRICE_BOOKS` |
| TenzPOS Bookkeeping Plus | 468.00 | `STRIPE_PRICE_BOOKS_PLUS` |

Create **nothing** for the Event pass (RM20) or for FPX payments: the server sends those amounts itself. Do not create monthly prices.

### 13.3 Customer portal

**Settings, Billing, Customer portal**: allow customers to **cancel** (at the end of the billing period), to **update their payment method** and to see **invoice history**. Turn **plan switching off** (the back office does upgrades and downgrades). Save.

### 13.4 Emails and failed payments

**Settings, Billing, Subscriptions and emails** (menu names, check):

- Turn on emails for **upcoming renewals** and for **failed card payments**.
- Turn on emailing finalized invoices and receipts to customers.
- For a card that keeps failing: use Stripe's **Smart Retries**, and after the last try **cancel the subscription**. (The shop has 7 days of grace after its paid time either way.)

In test mode Stripe may not send email to addresses that are not yours (check).

### 13.5 Webhook

**Developers, Webhooks, Add endpoint**:

- URL: `https://<project-ref>.supabase.co/functions/v1/billing-webhook`
- Events (all of these): `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible`, `charge.refunded`, `refund.failed`, `charge.dispute.created`, `charge.dispute.closed`
- Copy the **signing secret** (`whsec_...`).

### 13.6 Secrets

**Developers, API keys**: copy the test **secret key** (`sk_test_...`). If you make a restricted key instead, it needs write access to Customers, Checkout Sessions, Invoices, Invoice items, Subscriptions, Customer portal, and read access to Charges, Payment Intents and Invoice Payments (check).

In Supabase, **Edge Functions, Secrets**, add:

| Name | Value |
|---|---|
| `BILLING_MODE` | `hosted` |
| `STRIPE_SECRET_KEY` | `sk_test_...` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` |
| `STRIPE_PRICE_STARTER` | the Starter `price_...` id |
| `STRIPE_PRICE_PRO` | the Pro `price_...` id |
| `STRIPE_PRICE_BOOKS` | the Bookkeeping `price_...` id |
| `STRIPE_PRICE_BOOKS_PLUS` | the Bookkeeping Plus `price_...` id |
| `APP_URL` | `https://your-domain.com` |

Optional: `STRIPE_BANK_METHODS` (default `fpx`), and the two below for later price changes.

### 13.7 Launch date and founding prices

Shops whose first yearly payment is within one year of your launch keep their price for 2 years. Set the date once (SQL Editor):

```sql
update app.deployment_config set launch_date = '2027-01-01';  -- your real launch date
```

A founding shop paying by card keeps its Stripe price by itself. **When you raise prices later**, for each plan you change:

1. Add a **new** price to the same Stripe product (never edit or delete the old one).
2. Put the new id in `STRIPE_PRICE_...`, the old id in `STRIPE_FOUNDING_PRICE_...` (same ending, such as `STRIPE_FOUNDING_PRICE_PRO`), and add the old id to `STRIPE_OLD_PRICES` as `price_old:pro` (comma separated).
3. The amounts shown in the app and used for FPX come from the database and from `supabase/functions/_shared/billing/catalog.ts`: ask a developer to change both together.

### 13.8 Switching bookkeeping on by hand

As before, a row you add yourself to `app.books_entitlements` (and `app.ap_photo_limits`) stays as you set it; billing never changes rows it did not write.

More detail: [billing.md](billing.md).

- [ ] Cards and FPX on; four yearly prices, portal, emails and webhook created in test mode
- [ ] Secrets added
- [ ] Launch date set

> **Stopped here? Continue at [step 14](#step-14).** Payments are in test mode, so no money can move.

<a id="step-14"></a>
## 14. Legal pages

The Terms of Service and Privacy Policy (`terms.html`, `privacy.html`, `privacy-ms.html`) are described in [legal-pages.md](legal-pages.md). (check: they arrive with the legal pages work; do not go live until they are there.)

1. Replace every placeholder on all three pages (search for `class="ph"`): `[OPERATOR LEGAL NAME]`, `[SSM REGISTRATION NO.]`, `[BUSINESS ADDRESS]`, `[CONTACT EMAIL]`, `[EFFECTIVE DATE]`.
2. Read them yourself. They say that no lawyer has reviewed them. [legal-pages.md](legal-pages.md) lists the points a lawyer would check, and promises you must be able to keep (a shop owner deletes their own shop with **Settings, Delete my shop**; a member with **Delete personal data**).
3. Only if a lawyer does review them: in Vercel add the environment variable `VITE_LEGAL_REVIEWED` with value `1`, then **Deployments, Redeploy**. This removes the notice at the top.
4. Check the pages name your real providers (Supabase in Singapore, your web host, Resend, Stripe).

- [ ] No placeholders left
- [ ] I have read all three pages, and can keep what they promise

<a id="step-15"></a>
## 15. The Android app

Follow [android-build.md](android-build.md), using the signed **release** build for real shops (check: the release build arrives with the release work). Keep the signing key and its password in two safe places: if you lose it, installed tablets cannot be updated.

Then follow [tablet-setup.md](tablet-setup.md) on one tablet, and [printers.md](printers.md) for printers.

Over-the-air updates for the app's screens are optional and described in [auto-update.md](auto-update.md).

- [ ] Release APK built and installed on a test tablet
- [ ] Signing key backed up in two places

<a id="step-16"></a>
## 16. Test as a customer

Use a fresh email address that is not your own admin account, and a private browser window. Stripe is still in test mode, and public sign-up is off, so make the test account yourself: in Supabase, **Authentication, Users, Add user, Create new user**, with **Auto Confirm User** ticked (check the wording). Then sign in at `https://your-domain.com/backoffice.html`.

- [ ] Finish **Name your shop** and **Set up the owner** (your name and a six-digit PIN, twice)
- [ ] The trial banner shows 14 days
- [ ] Add a menu item and a staff member
- [ ] **Devices, Add a tablet**, then pair the tablet with the code ([step 19](#step-19))
- [ ] On the sign-in screen, **Forgot password?**: the email arrives and the new password works
- [ ] Make a sale, print the receipt, refund it with the owner PIN; both appear in **Sales**
- [ ] Turn the tablet's internet off, sell, turn it on: the sale arrives
- [ ] **Settings**: enter a report email, **Save**, **Send test report now**; the email and file arrive
- [ ] **Billing**: pay Starter by card `4242 4242 4242 4242` (any future date, any CVC); you return to the back office and the plan shows active
- [ ] With Starter, adding a third device or a second outlet is refused; **Upgrade now** to Pro charges only a difference
- [ ] Pay an invoice or start a card while the other is waiting: only one way to pay stays open (in Stripe the waiting invoice shows **Void**, and a card set up after a bank year is first charged when that year ends)
- [ ] With a failing card (test clock and `4000 0000 0000 0341`), pay the year by FPX from **Billing**: in Stripe the subscription is cancelled and its open invoice void
- [ ] Partly refund a payment twice until the whole amount is back: the paid time ends
- [ ] In a second test shop, pay by **FPX** (Stripe shows a test bank page): the plan shows active
- [ ] Add bookkeeping, then look at **Bookkeeping**: it is open
- [ ] For an FPX shop, set the payment date back and run the renewal job: an invoice arrives and appears on the Billing page. In SQL Editor: `update billing_orders set paid_at = now() - interval '340 days' where paid_at is not null;` then `select public.schedule_billing_renewals();` (test shops only)
- [ ] In Stripe, **Webhooks**: the deliveries succeeded
- [ ] **Billing, portal**: cancel; the back office shows **will not renew**
- [ ] In Stripe, refund that test payment in full: the shop becomes read-only
- [ ] Add an outside address to the report emails: it gets a confirmation email, and no report until its button is pressed
- [ ] With a Stripe test clock and card `4000 0000 0000 0341`, let a renewal fail: the paid-until date must **not** move, and the shop becomes read-only 7 days after it
- [ ] In a spare test shop, **Delete my shop**, then **Keep my shop**
- [ ] QR ordering: print a table code, order from a real phone, see it on the counter
- [ ] Bill photos (bookkeeping on): add a photo to a supplier bill and see it in **Storage, bill-photos** under the shop's folder; open it in the back office; photograph a bill on the tablet with its internet off, then on; add a receipt photo to an expense; download the accountant's photo zip
- [ ] In a private window, the file's address `https://<project-ref>.supabase.co/storage/v1/object/public/bill-photos/<shop>/<file>` gives an error, not the picture
- [ ] The second test account cannot open the first one's bill
- [ ] Remove a page from a draft bill; within an hour (the `bill-files` job) its file is gone
- [ ] A second test account's shop cannot see anything from the first

These test shops are deleted in step 18.

<a id="step-17"></a>
## 17. The public QR pages

Anyone who scans a table code can ask the server for the menu and order status, with no login. The database limits these per table: the menu 60 times a minute, the order status 120 times a minute, and it already limits how often a table can send orders. A phone that hits a limit is told to wait a minute.

These limits do not stop a flood of requests from reaching Supabase. If you see one in the API logs, switch ordering off for that table or shop under **QR ordering** in the back office, and replace the printed code.

- [ ] Ordering from a real phone works

<a id="step-18"></a>
## 18. Take real money

1. In Stripe, finish account activation with your business details.
2. Switch to **live mode** and repeat step 13 (13.1 to 13.6): payment methods, new prices, portal, emails, webhook, keys. Test-mode values do not work in live mode.
3. In Supabase, replace `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and the four `STRIPE_PRICE_...` values with the live values.
4. Make one more account by hand (as in step 16), buy an Event pass (RM20) or Starter with a real card, check the plan shows active, then cancel and refund it in Stripe.
5. **Clear the test data.** In Supabase, **SQL Editor**, run this. It deletes **every shop on the server** with its records and test payment records, so it is only for this moment, before the first customer:

```sql
select app.go_live_clear('DELETE ALL TEST SHOPS');
```

Then check for leftovers. The query must return **no rows**:

```sql
select * from app.go_live_leftovers();
```

Delete any account it names under **Authentication, Users**, and any folders left under **Storage, product-photos** and **Storage, bill-photos**. In Stripe nothing needs clearing: test mode is separate.
6. Last of all, open the doors: **Authentication, Sign In / Providers**, **Allow new users to sign up**: **ON**. Then sign up once on the sales page to see that the confirmation email arrives.

Only cards renew by themselves. FPX payers get an invoice each year.

- [ ] Live secrets in place
- [ ] One real payment made, seen in the app, and refunded
- [ ] `app.go_live_leftovers()` returns no rows
- [ ] Sign-ups switched ON

> **You are live.** Steps 19 to 22 are for running the service.

<a id="step-19"></a>
## 19. For each new shop

The shop does it all itself:

1. Sign up on the sales page.
2. In the back office, **Devices, Add a tablet**: a short id such as `T1`, then **Make pairing code**.
3. On the tablet's **Sync** (or first set-up) screen: the **Server URL** and **Anon key**, type the code, **Pair with code**. The code works once, for 10 minutes.

Give new shops the Project URL and the anon key (both are public values). A build made with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` set fills them in by itself.

Typing a tablet login by hand (made in Supabase under **Authentication, Users**) still works. Each tablet, and each kitchen display, has its own login.

### Shops that move from one tablet (Solo mode)

A free one-tablet shop can upload itself into a new, empty shop of the signed-in owner ([solo.md](solo.md#moving-to-a-server)). The migrations from `20261225500000` add it; nothing extra to deploy (it uses the `product-photos` bucket, `bill-files` for bill photos and, for the tablet's login, `device-pair`). If `device-pair` is missing, the app asks for a tablet login made by hand.

- **Limits** (in `bo_import_chunk`): 1,000 rows and 4 MB a piece, 400 MB waiting per owner, 2 million rows a shop, 1,200 pieces a minute, 30 commits an hour.
- The final check has a 10 minute statement limit. **Not yet proven on real Supabase:** that the API honours it for this function (`select proname, proconfig from pg_proc where proname = 'bo_import_commit';`) and that a large shop finishes. Try a big test shop before announcing the feature.
- **Clean-up:** uploads nobody finished are deleted after 7 days, when anyone starts a move. With `pg_cron` on before the migration, a nightly job is made too. To add it by hand: `select cron.schedule('import-cleanup', '30 19 * * *', 'select public.import_cleanup()');`
- Imported activity-log rows have `imported = true`: a tablet could have altered them.
- After a move the shop is an ordinary hosted shop: its trial or plan applies.

<a id="step-20"></a>
## 20. Monitoring and backups

**Weekly**

- [ ] Stripe, **Webhooks**: no failed deliveries
- [ ] Supabase, **Edge Functions, Logs**: no repeating errors
- [ ] Resend, **Emails**: no bounces or failures; you are under the daily limit
- [ ] `ALERT_EMAIL` inbox and your contact inbox read
- [ ] Scheduled jobs succeeding (the query in step 11)

**Monthly**

- [ ] Database size: `select pg_size_pretty(pg_database_size(current_database()));`
- [ ] Supabase and Vercel usage and bills; set spending alerts (check)
- [ ] Clean-up ran: `select * from audit_purge_runs where not ok;` returns nothing

Set up a free uptime checker (any provider) on your sales page so you are told if it is down.

**Backups**

- Supabase Pro keeps daily backups (7 days, check) under **Database, Backups**. Product photos, **bill photos** and other files are not part of them (check): the database keeps only each bill photo's size and fingerprint. Once a month, copy the `bill-photos` bucket to a safe place as well (with the Supabase CLI, `npx supabase storage cp -r --experimental ss:///bill-photos ./bill-photos-backup --linked` (check)). Business records are kept for 7 years, so these copies matter.
- Once a month, also keep your own copy away from Supabase (needs Docker Desktop, check). Store it encrypted: it holds your customers' data.

```
npx supabase db dump --linked -f backup-structure.sql
npx supabase db dump --linked --data-only -f backup-data.sql
```

- Logins may not be included in these two files (check). Keep them out of the project folder once made.
- Try restoring into a spare project once, with a developer, so you know it works.

<a id="step-21"></a>
## 21. Updating the live service

Do it at a quiet time, in this order:

1. Read what changed. Note any new secret, migration or function.
2. `git pull`, `npm install`, `npm run build`, `npm run golive:check`.
3. Take a backup (step 20).
4. **Database first:** `npx supabase db push`.
5. **Functions:** repeat step 10.
6. **Website:** push to GitHub; Vercel builds it.
7. **Tablets last:** a new APK, or an over-the-air release. Raise `version` in `package.json` first.
8. Sign in, make a test sale in your test shop.

<a id="step-22"></a>
## 22. Rollback and problems

| Problem | What to do |
|---|---|
| New website version is broken | Vercel, **Deployments**, open the last good one, **Promote to Production** (or **Rollback**, check) |
| A function is broken | A developer deploys the previous version of the code with the commands in step 10 |
| `db push` failed halfway | Read the message, fix, run it again: it continues where it stopped. Do not edit tables by hand |
| A database update damaged data | **Call a developer before restoring.** Updates cannot be undone by a command. Restoring a backup removes everything after it, including sales that tablets already sent and will not send again |
| Payments are wrong | In Supabase set **Allow new users to sign up** OFF to stop new shops, and check Stripe's webhook deliveries. Stripe retries failed ones, and you can **Resend** them |
| A bad over-the-air update | See "Withdrawing a release" in [auto-update.md](auto-update.md) |
| A bad APK | Build a fixed one with a higher version and the same key. Do not uninstall: it deletes unsynced sales |
| Sign-up emails do not arrive | Check SMTP settings (step 8), Resend's log, and Supabase's Auth logs |
| A secret leaked | Make a new one at the provider, replace it in Supabase, delete the old one. For `CRON_SECRET`, change the function secret **and** the Vault value (`vault.update_secret`) |
| Stop the daily report | `select cron.unschedule('daily-report');` |
| Make sure no shop can be deleted | `update app.deployment_config set purge_enabled = false;` |
| See who has asked to be deleted | `select * from app.shop_deletions order by purge_after;` |

A shop whose payment lapses becomes read-only after a 7-day grace period. Its owner can still sign in, read and export; its records are not deleted.

Deletion requests are recorded but not carried out while purging is off (step 11).
