# TenzPOS

A point-of-sale for small Malaysian shops: bakeries, cafes, kopitiams, stalls, small restaurants and retail. It runs on an Android tablet, an iPad or iPhone, or a computer, keeps selling without internet, prints receipts, and has a back office with stock, reports and bookkeeping.

**It is new. No shop has relied on it for long yet, so try it beside your present till first.**

## Three ways to use it

| | What you need | Cost |
|---|---|---|
| **Solo** | One tablet or computer. No server, no account. Back up to a file or your own Google Drive. [Guide](docs/solo.md) | Free |
| **Your own server** | A Supabase project and somewhere to put the web pages. Several tablets and outlets, no limits. [Guide](docs/self-host.md) | Free (you pay your own server) |
| **Hosted by us** | Nothing to install. Not open yet. | From RM348 a year |

There is also a version for events and bazaars that shows only what a stall needs.

## What it does

- **Counter:** items with variants and add-ons, discounts, vouchers and promotions, cash and other payment types, refunds, shifts and cash counts, pre-orders with pickup times, tables and split bills, members with points and store credit
- **Kitchen and ordering:** kitchen tickets and display, ordering from a QR code at the table, reservations with deposits
- **Back office:** catalog, stock and stock-takes, recipes, suppliers and purchase orders, several outlets, staff roles, reports to Excel, a daily report by email
- **Bookkeeping:** double-entry books made from the sales, supplier bills with photos, customer invoices, bank statement check, SST, profit and loss and balance sheet
- **Printing:** 58 and 80 mm receipt printers by network, Bluetooth or USB, and ordinary printers. [Which printers](docs/printers.md)

## Please note

- No accountant or tax agent has checked the bookkeeping, SST or e-invoice features. They are not tax or accounting advice. Check the figures before you use them.
- The e-invoice files are written from memory of LHDN's format: see [docs/e-invoice.md](docs/e-invoice.md).
- No lawyer has reviewed the Terms of Service or the privacy pages. If you host TenzPOS for other people, write your own.
- The software comes with no warranty, as the licence says.

## Try it in two minutes

You need [Node 24](https://nodejs.org). Both run in your browser, and nothing is sent anywhere.

```
npm install
npm run dev               # the counter: http://localhost:5173, set up as a new shop
npm run backoffice:demo   # the back office of a sample cafe
```

## Help us make it better

Opinions from people who run a shop are worth as much as code. [Open an issue](https://github.com/ralphooi933/tenzpos/issues), or read [CONTRIBUTING.md](CONTRIBUTING.md) to change something yourself. Found a security problem? [SECURITY.md](SECURITY.md) says how to tell us privately.

## More guides

[The tablet app](docs/android-build.md) · [setting up a tablet](docs/tablet-setup.md) · [app updates](docs/auto-update.md) · [daily report](docs/daily-report.md) · [Google Drive backup](docs/google-drive-setup.md) · [a server on your own computer](docs/local-supabase.md) · [running the hosted service](docs/go-live-hosted.md)

## Licence

[AGPL-3.0](LICENSE): use it, change it, share it. If you offer a changed copy to others over the internet, you must share your changes too. Work by others is listed in [THIRD_PARTY.md](THIRD_PARTY.md).
