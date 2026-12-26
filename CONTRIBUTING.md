# Contributing

Thank you for looking. Bug reports, ideas and pull requests are all welcome, in English, Malay or Chinese.

## Reporting a problem

Open an issue and say what you did, what you expected and what happened. A screenshot helps. **Leave out customer names, phone numbers, receipts and keys.**

Is it a security problem, such as seeing another shop's data? Do not open an issue: see [SECURITY.md](SECURITY.md).

You run a shop and something is awkward? That is a good issue too. You do not need to know how to fix it.

If you know Malaysian accounting, SST or MyInvois, a check of those parts would help a lot: nobody qualified has reviewed them yet. Start with [docs/e-invoice.md](docs/e-invoice.md).

## Running it

You need Node 24. No server is needed for the tests or the demo: they run a real Postgres inside Node or the browser.

```
npm install
npm run dev               # the counter, in the browser, set up as a new shop
npm run backoffice:demo   # the back office of a sample cafe, in the browser
npm run site:dev          # the landing page
```

For a real server on your own computer, see [docs/local-supabase.md](docs/local-supabase.md).

## Where things are

| Folder | What |
|---|---|
| `src/counter` | The till: screens, offline database (Dexie), printing, sync |
| `src/backoffice` | The back office: screens and the calls they make |
| `src/domain` | Prices, discounts, tax and rounding. No screens, no database |
| `src/solo` | TenzPOS on one device without a server |
| `src/order` | Ordering from a table's QR code |
| `src/help` | The help centre's articles |
| `supabase/migrations` | The database: tables, rights and most of the rules |
| `supabase/functions` | Email reports, billing, photos, pairing |
| `site` | The landing page |

## Rules that keep shops safe

- **Money is whole sen**, never a decimal. Rounding lives in `src/domain`.
- **A sale is never lost.** The till saves it on the device first and sends it later. Sending twice must not count twice.
- **The server decides.** Screens may hide a button, but the database checks the right, the shop and the amount again.
- **One shop never reaches another's data.** Every table has a `shop_id` and row-level security. A new table or function must pass `tests/server/grant-audit.test.ts` and `tests/server/tenant-refs.test.ts`.
- **Say it plainly.** The people reading the screens run a stall or a cafe. Avoid jargon, and say what to do next.

## Before a pull request

```
npm run typecheck
npm run test:fast         # everything without a database, a few minutes
npx vitest run <file>     # the database tests of the part you changed
npm run build
```

`npm test` runs everything and takes about half an hour. Add a test that fails without your change. Keep one pull request to one subject.

Your contribution is published under the same licence as the project, [AGPL-3.0](LICENSE).
