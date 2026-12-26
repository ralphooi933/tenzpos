# Daily report

Every evening the system emails you a summary of the day's sales, with an Excel file attached that has all the detail. This page explains what you get, what the statuses mean, what to do when something goes wrong, and the one-time setup.

## What you get

- One email a day, a little after your send time (set in Settings, default 21:30 Malaysia time). It covers that day only, from midnight to midnight.
- Total sales, number of transactions, refunds, net sales and profit at the top, then payments by method, discounts, SST and rounding, top items, pre-orders, each cash shift (opened, closed, float, cash in, cash out, expected, counted, difference), wastage, mark-downs, stock received, and low or negative stock.
- An Excel attachment with the sheets Summary, Sales lines, Payments, Stock movements and Shifts.
- If sales or stock for that day change after the email went out (for example a late sync from a tablet), you get one "Updated report" email. There is a limit of 4 emails per day in total: the first report and at most 3 updates. A resend you ask for yourself counts too.
- Missing days are made up. If the system was off or failing, the next run sends any report from the last 7 days that never went out, oldest first, up to 3 per run. It never goes back before the first report the system sent, and the very first time you switch it on only one report (the latest day) is sent, not a week of old ones.

## What the statuses mean

You see these under Settings, Report delivery.

| Status | What it means | What to do |
| --- | --- | --- |
| Sending | A report is being sent right now. | Wait a minute and refresh. |
| Sent | The email went out and every tablet was up to date. | Nothing. |
| Incomplete | The email went out, but the email itself says "Check before relying on these figures", for example a shift is still open or a tablet has not synced. | Fix what the warning says (close the shift, open the tablet so it syncs). If the figures change, an Updated report follows by itself. |
| Failed | The email could not be sent this time. The reason is shown. | Nothing for now: the system tries again every 15 minutes. If it keeps failing, see below. |
| Gave up | It failed 5 times in a row, so the system stopped trying for that day. | Fix the cause (see below), then press Resend for that day. |

## If a report does not arrive

1. Look under Settings, Report delivery. The reason is shown next to a failed day.
2. If you set an alert address, you also get an email "Daily report: a report could not be sent", at most one an hour.
3. Common causes:
   - "Resend 403" or "domain is not verified": the sending address is not on a domain you verified with Resend (see REPORT_FROM below).
   - "Resend 401": the Resend API key is wrong or was removed.
   - "Resend 429" or "Resend 503": Resend is busy or you hit its daily limit. It clears by itself.
4. When the cause is fixed, press Resend on the day. You are asked to confirm, because it sends a real email. If the screen says "Already being sent", wait a minute. If it says "Limit of updates reached for this day", that day has already had its 4 emails.
5. Press "Send test report now" to check your setup at any time. It sends today's report so far, marked [TEST], and does not count as a delivery.

## Setup (once)

You do these steps one time. A developer can help with the technical parts.

### 1. A Resend account and API key

Create an account at Resend and make an API key. The key is a secret, so do not email it or paste it anywhere except the places below.

### 2. REPORT_FROM, the address the email comes from

`REPORT_FROM` is the sender, for example `My Shop <reports@yourshop.com>`. It must be on a domain you have verified in Resend (you add a few DNS records at the company where you bought the domain). Without a verified domain, Resend only delivers to the address you signed up with, so a second recipient or a partner would never receive anything and the report would fail with a domain error. If you only want to try it out, use Resend's test sender and put your own signup address as the only recipient in Settings.

### 3. CRON_SECRET, a password between the scheduler and the function

This is a long random string that proves a request really comes from your own schedule. Make one by running this on any computer that has Node installed, and keep the result:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

You will use the same value in two places (steps 4 and 5). Never share it.

### 4. Function secrets in Supabase

In Supabase, open Edge Functions, Secrets, and add:

- `RESEND_API_KEY`: the key from step 1
- `REPORT_FROM`: the sender from step 2
- `CRON_SECRET`: the value from step 3
- `ALERT_EMAIL`: where the failure alert goes (your own address). If you leave it out, you get no failure alerts.

### 5. Turn on the schedule (one time, in the Supabase SQL editor)

Under Database, Extensions, switch on `pg_cron` and `pg_net`. Then open the SQL editor and run these three lines, replacing the parts in angle brackets (the second line uses the same value as `CRON_SECRET`):

```
select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/daily-report', 'daily_report_url');
select vault.create_secret('<your CRON_SECRET>', 'daily_report_cron_secret');
select cron.schedule('daily-report', '*/15 * * * *', 'select schedule_daily_report()');
```

To stop the daily report completely, run `select cron.unschedule('daily-report');`.

### 6. Check it

In Settings, type the report email address, press Save, then press "Send test report now" and check that the email and the Excel file arrive.

## Technical notes

For developers.

### How it runs

Supabase `pg_cron` runs `schedule_daily_report()` every 15 minutes. That function reads the function URL and the shared secret from Supabase Vault (`daily_report_url`, `daily_report_cron_secret`) and posts `{"mode":"scheduled"}` through `pg_net` with an `x-cron-secret` header and a 90 second timeout (`RUN_BUDGET_MS`: three sends at the 15 second Resend timeout plus one alert). The Edge Function `daily-report` (`verify_jwt = false`; it authorizes itself, either the cron secret or the owner's session) does the work. There is no Vercel cron: Vercel Hobby only allows daily crons. The migration `20261126000200_daily_report_schedule.sql` only defines functions, because PGlite (the test database) has neither `pg_cron` nor `pg_net`; the `cron.schedule` call is the manual step above.

### Sending rules

- `report_runs` holds one row per day and version. `report_claim` takes an advisory lock and decides whether a run may send (first report once the send time has passed; an update only when the data fingerprint changed; at most 4 versions a day, 5 attempts per version, a stale `sending` row is reclaimed after 10 minutes). `resend` ignores the attempt cap but not the version cap. `report_finish` records the outcome.
- The snapshot (`report_snapshot(date)`) describes that MYT day only. The fingerprint is a SHA-256 of the snapshot without `generatedAt`, `devices` and the live low and negative stock, so a heartbeat or tomorrow's stock movements never look like new data. Yesterday is re-checked for updates only until 06:00 MYT.
- Catch-up: each scheduled run looks at the last 7 days (`CATCH_UP_DAYS`), oldest first, and sends at most 3 (`MAX_SENDS_PER_RUN`). Dates before the oldest `report_runs` row are never claimed, and an empty `report_runs` claims only the latest due date (`firstReportDate`).
- Resend `Idempotency-Key` is `daily-report-<date>-v<version>`; a test send uses `daily-report-test-<requestId>`. A 409 `invalid_idempotent_request` means the email was already delivered and is recorded as sent; `concurrent_idempotent_requests` means it was not.
- The Excel file is byte-identical for the same data (workbook dates are pinned to the report date).

### Failure alert

When a scheduled run ends in a failed or gave-up day, or the whole run throws, the function itself emails `ALERT_EMAIL` from `REPORT_FROM`. The throttle is the table `report_alerts` through `report_alert_claim(p_now)`: one alert per hour, claimed before sending, so a failed alert send still uses the hour. Alert idempotency key: `daily-report-alert-<MYT yyyymmddhh>`.

### Variables

| Name | Lives in | Used by |
| --- | --- | --- |
| `RESEND_API_KEY` | Supabase function secrets | report and alert emails |
| `REPORT_FROM` | Supabase function secrets | sender of the report and the alert |
| `CRON_SECRET` | Supabase function secrets and Vault (`daily_report_cron_secret`) | proves a call comes from the schedule |
| `ALERT_EMAIL` | Supabase function secrets | who gets the failure alert; unset means none |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to the function by the platform. Recipients and send time come from Settings (`report_settings`).

### Local preview

`npm run report:preview` builds the fixtures (a full day, an empty day, a day with warnings, a day with hostile text) and writes `report-<name>.html`, `.txt` and `.xlsx` into `.superpowers/report-preview/`, plus an `index.html`. No network, no environment, nothing is sent.

### Deploy checklist (only when the owner says to deploy)

1. Apply the migrations (`20261126000100_daily_report.sql`, `20261126000200_daily_report_schedule.sql` and the edited `20261125000800_backoffice_reports.sql`).
2. Set the function secrets (step 4 above) and deploy the `daily-report` function.
3. Run the one-time Vault and `cron.schedule` statements (step 5 above).
4. In Settings, save the recipients, press "Send test report now" and check the email and the attachment.

### Re-check before Stage 7 (free-tier facts change; confirm against current documentation)

- Resend free tier: 100 emails a day in total, the 40 MB attachment limit, the sending-domain rules, and how long idempotency keys are kept.
- Supabase: `pg_cron` and `pg_net` availability on the plan, Edge Function CPU time per request, and the bundle size with `exceljs` (the bundler must follow imports from `src/domain/time.ts` and `src/domain/money.ts` outside `supabase/functions/`).

## Delivery to Google Drive

The Drive export is for self-hosted servers only: the secrets serve the whole server, so a hosted server ignores them and keeps emailing (the database's `billing_mode` must be `selfhost`, and the function secret `BILLING_MODE`, if set, must not be `hosted`). On a self-hosted server, when the function secrets `DRIVE_WEBHOOK_URL` and `DRIVE_WEBHOOK_TOKEN` are both set, each report is saved to Google Drive instead of being emailed (same claim, retry and status machinery; updates overwrite the same file name). The counter also gets a "Save today's report to Drive" button (a `device` caller, `{ mode: 'today' }`, 6 a day). Setup for the owner: [google-drive-report.md](google-drive-report.md).
