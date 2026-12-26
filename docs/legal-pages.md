# Terms of Service and Privacy Policy

Pages: `terms.html`, `privacy.html` and `privacy-ms.html` (Bahasa Malaysia), served at `/terms.html`, `/privacy.html` and `/privacy-ms.html`. They describe the hosted service only. Their styles, and the sign-up checkbox's, are in `site/legal.css`; they also use the colours in `site/site.css` and the landing page's header and footer (copied into each page), so look at them again after a landing page redesign.

## Placeholders to fill in

Search the three pages for `class="ph"`. Each hit is one of these. Replace the whole `<mark class="ph">[...]</mark>` with the real value.

- `[OPERATOR LEGAL NAME]`
- `[SSM REGISTRATION NO.]`
- `[BUSINESS ADDRESS]`
- `[CONTACT EMAIL]`
- `[EFFECTIVE DATE]`

## The notice at the top

The owner decided (25 December 2026) to publish without a lawyer's or an accountant's check and to say so. Every legal page shows "this page has not been reviewed by a lawyer"; the Terms, the landing page, the README and the bookkeeping, SST and e-invoice screens say that no accountant has checked the figures (`src/shared/disclaimer.ts`). If a lawyer ever does review the pages, build with `VITE_LEGAL_REVIEWED=1` (for example in the web host's environment variables).

## Changing the documents

The version is `TERMS_VERSION` in `src/shared/terms.ts`, and each page shows it. When a change needs fresh agreement, update both. A test fails if a page does not show the current version. Shops already created are not asked again; tell them as the terms describe (30 days' notice).

## What is stored at sign-up

`shops.terms_version`, `terms_accepted_at` (server time of shop creation) and `terms_accepted_by`, written by `create_shop_accepting` (migration `20261225000000_terms_acceptance.sql`). Apply the migration (`supabase db push`) before putting the new site live, or sign-up cannot create the shop. When email confirmation is on, the time the box was ticked is also in the user's `user_metadata.terms_accepted_at`.

Limits: plain `create_shop` still exists (self-host uses it), so someone calling the API directly can make a shop with no acceptance. Invited managers and staff are not asked. Shops made before this have no record.

## Promises the owner has to be able to keep

- **Closing a shop.** Owners ask under **Settings, Delete my shop** (30 days to change their mind). The shop is then closed: logins and tablets removed, names and contact details of members, staff, reservations and contacts blanked, and the business records kept read-only to the end of the seventh calendar year after closing. The final purge is **off** (go-live step 11). These are drafts: a lawyer must check the 7 years, what is kept (buyer details on invoices and e-invoices, the activity log, free text such as notes on a sale or a ledger line), and the refund, price-change and founding-price wording.
- **Erasing one member.** **Members, Delete personal data** blanks name, phone, email, birthday and notes, and the same phone's reservations and pre-orders; sales stay. Not touched: buyer details on e-invoices (kept for tax) and free text someone typed elsewhere (notes on a sale or ledger line).
- **Member list while lapsed.** A read-only shop can read and export it.
- **Price and terms changes, breach notice.** Send them by email yourself; nothing in the app does it.
- **Contact inbox.** `[CONTACT EMAIL]` must be read.
- **Providers.** Confirm the Supabase project is in Singapore and the web host is Vercel. Add any other provider (for example a custom SMTP service for sign-up emails, or Google Drive report delivery) to both privacy pages.
- **Stripe portal.** Set cancellation to "at the end of the billing period", as the terms say.
- **Unpaid renewals.** The paid-until date moves only when Stripe reports an invoice as paid. Still check once with a Stripe test clock.
- **Older Android builds** sent update statistics to Capgo. `statsUrl: ''` in `capacitor.config.ts` stops it in new builds, so release a new APK.

## Points a lawyer would check

1. PDPA as amended in 2024: whether you must appoint a data protection officer or register as a data controller, the breach notification duty and its deadline (the pages give no hour count), data portability, and your duties as a processor.
2. Sending data outside Malaysia: whether notice and agreement as written are enough, and whether you need written data processing terms with each shop and with the providers.
3. Whether a tick box covering both documents is enough consent, and whether shops' customers need their own notice (for example on the QR ordering page, which has no privacy link).
4. Limitation of liability, "as is" wording and the no-refund rule under the Consumer Protection Act 1999 and the Contracts Act 1950.
5. The 30-day periods (price changes, terms changes, closing the service, deletion) and how long billing records must be kept.
6. MyKad and passport numbers held for e-invoicing.
7. The Bahasa Malaysia notice needs a native speaker's review. It must say the same as the English one.
8. Which language or version wins if they differ, and whether a dispute clause (courts or arbitration) is wanted.
