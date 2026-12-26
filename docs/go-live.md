# Going live

TenzPOS comes three ways. Open the guide for yours.

## Contents

1. [Choose your guide](#step-1)
2. [Settings at a glance](#step-2)
3. [One shop on its own server](#step-3)
4. [Final checklist](#step-4)

<a id="step-1"></a>
## 1. Choose your guide

| Plan | Cost | Guide |
|---|---|---|
| **Solo**, on one device | Free | No go-live needed. See [solo.md](solo.md) |
| **Self-hosted**, your own server | Free | [self-host.md](self-host.md) |
| **Hosted**, one server for many paying shops | Starter RM348 or Pro RM708 a year | [go-live-hosted.md](go-live-hosted.md) |

<a id="step-2"></a>
## 2. Settings at a glance

The guides above say where each one goes. Nothing here is a real value.

- Database: `npx supabase link`, then `npx supabase db push`, in a project in the Singapore region.
- Web build: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_BILLING_MODE`. The back office is at `/backoffice.html`, where the first sign-in asks you to Name your shop.
- Daily report: secrets `RESEND_API_KEY`, `REPORT_FROM`, `ALERT_EMAIL`, `CRON_SECRET`; deploy with `npx supabase functions deploy daily-report`; then the Vault secrets `daily_report_url` and `daily_report_cron_secret`, and `cron.schedule`.
- Android: [android-build.md](android-build.md) (the debug build on GitHub uses the secret `ANDROID_DEBUG_KEYSTORE_BASE64`); tablet setup is in [docs/tablet-setup.md](tablet-setup.md).
- Free-tier limits (pausing and database size): [self-host.md, step 2](self-host.md#step-2).

<a id="step-3"></a>
## 3. One shop on its own server

Follow [self-host.md](self-host.md). Use your own address, such as `you@example.com`, for the report emails. If you keep your own copy of the code with your shop's details in it, keep that copy **Private**.

<a id="step-4"></a>
## Final checklist

- [ ] The guide for your plan is finished, with every box ticked
- [ ] A test sale, refund and receipt print worked on a real tablet
- [ ] A backup exists, and you know where it is
- [ ] No password or secret key is stored in any file that goes into Git
