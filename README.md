# Innventure EPOS

Web EPOS for Innventure's nine venues, replacing Tevalis. This repository is the core server:
products and site prices, tills, orders, voids, payments and the audit journal.

Spec: https://claude.ai/artifact/VJ2bL8BYAuud7axMqthRMg
Mockups: https://claude.ai/artifact/XR9ckokWqkfYP8BZuoRgUb
Security and fraud controls: [docs/SECURITY.md](docs/SECURITY.md)

## What works so far

- Nine sites, VAT codes with dated rates, PLUs with per-site names and prices
- Till enrolment, PIN sign-in with lockout, sessions tied to the till
- Open an order, add items (price always from the back office), void with manager approval,
  cash and card payments, close only when fully paid, no-sale with approval
- Hash-chained, append-only journal of every sale step, with a verify check
- 21 tests that try to cheat the system, run against a real Postgres

## Run it locally

Needs Node 22 and Postgres 16.

```sh
npm ci
cp .env.example .env        # then fill in the three secrets (see the comment in the file)
npm run migrate             # as the owner role
npm run seed
npm run admin -- device:create RUSTY "Bar till 1"   # prints a one-time enrolment code
npm run admin -- staff:create "Sam Smith" RUSTY team # prints the PIN once
npm run dev
```

Set a password for the restricted role before starting the API:
`alter role epos_app password '...'` and put it in `DATABASE_URL`.

## Tests

`npm test` rebuilds a throwaway `epos_test` database and runs the suite. Set `TEST_PG_HOST` if
Postgres is not on the local socket in `/tmp`.

## API (v1)

| Method | Path | Who |
|---|---|---|
| POST | `/v1/devices/enrol` | new till, with a one-time code |
| POST | `/v1/auth/pin` | enrolled till |
| POST | `/v1/auth/logout` | signed in |
| GET | `/v1/menu` | signed in |
| POST | `/v1/orders` | signed in |
| GET | `/v1/orders/:id` | signed in, same site |
| POST | `/v1/orders/:id/lines` | signed in |
| POST | `/v1/orders/:id/lines/:lineId/void` | supervisor, or team with approver PIN |
| POST | `/v1/orders/:id/payments` | signed in |
| POST | `/v1/orders/:id/close` | signed in |
| POST | `/v1/drawer/no-sale` | supervisor, or team with approver PIN |
| GET | `/v1/journal/verify` | manager |

Tills send `x-device-token` on every call and `Authorization: Bearer <session>` once signed in.
