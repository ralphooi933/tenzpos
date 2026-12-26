# Security

TenzPOS holds shops' sales, customers and books, so reports are very welcome.

**Please do not open a public issue.** On this repository's page choose **Security**, then **Report a vulnerability**. Only the maintainers can read it.

Say what you found, how to repeat it, and what someone could do with it. A test or a short script is ideal. This is a small project: expect a first answer within a week, and credit in the fix if you want it.

## Please

- Test on your own copy ([docs/local-supabase.md](docs/local-supabase.md)), never on a shop that is not yours.
- Do not read, change or keep other people's data. If you came across some, say so and delete it.
- Give us time to fix it before you write about it.

## Most worth looking at

- One shop reaching another shop's data, or a cashier doing what only an owner may
- Sales, refunds, points or store credit counted twice or not at all
- Pairing a tablet, sign-in and PINs
- Billing: using a plan without paying, or being charged wrongly
- The public QR ordering page, which needs no sign-in

## Known limits

- Tablets keep each staff PIN in scrambled form so that staff can sign in without internet. A PIN is only 6 digits, so someone who copies the data off a stolen tablet can work it out. Revoke a lost tablet and change every PIN used on it.

## Versions

Only the newest version gets fixes. If you host it yourself, keep it up to date: [docs/self-host.md](docs/self-host.md).
