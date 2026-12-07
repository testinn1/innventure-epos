# EposInn

Web EPOS for Innventure's nine venues, replacing Tevalis. This repository is the core server:
products and site prices, tills, orders, voids, payments and the audit journal.

EposInn is the working name for the system (till, Home Office and site hub).

Spec: https://claude.ai/artifact/VJ2bL8BYAuud7axMqthRMg
Mockups: https://claude.ai/artifact/XR9ckokWqkfYP8BZuoRgUb
Security and fraud controls: [docs/SECURITY.md](docs/SECURITY.md)
Deploying on Railway: [docs/DEPLOY.md](docs/DEPLOY.md)

## What works so far

- Nine sites, VAT codes with dated rates, PLUs with per-site names and prices
- Till enrolment, PIN sign-in with lockout, sessions tied to the till
- Open an order, add items (price always from the back office), void with manager approval,
  cash and Dojo card machine payments (split bills, signature checks, tips, payments in doubt), manager-approved refunds, discounts, comps and staff meals from manager-set rules, cash float, lifts and paid outs, table plans (covers, moving tables) and till layouts set in the back office (or built from an uploaded menu), selling by weight from Avery Berkel scale labels and scanning barcodes, IndiCater sales out and allergens in, close only when fully paid, no-sale with approval
- Hash-chained, append-only journal of every sale step, with a verify check
- One open bill per table, enforced by the database
- Courses: send the whole check, drinks and the first food course go straight away, later
  courses are held until called with the Away button (tap for the next course, hold to pick)
- Item notes from quick picks or typed, locked once sent; items move course until called
- 10% service charge on table bills (exempt items excluded); removal needs a reason and a
  supervisor, and is journaled; money taken can never exceed the bill
- Kitchen and bar screens (`npm run admin -- screen:create RUSTY "Pass" kitchen`): called
  courses as tickets with course breaks, held courses greyed, ticket age turning amber at 8
  and red at 12 minutes, voids after sending struck through, running "cook now" and "coming
  up" totals, Done to clear a course. Products go to the kitchen or the bar by station.
  Screens refresh every 3 seconds and cannot sign anyone in or take orders or money.
- Printing through a site hub (`hub/`): kitchen tickets with the whole check and held
  courses, course-away tickets and void tickets, sent to kitchen or bar printers by station.
  ESC/POS for Epson and Epson-compatible printers (Aures, Bixolon, Sewoo, SNBC, Oxhoo,
  Partner Tech, Sam4S); red ink for notes and voids on impact kitchen printers (Bixolon
  SRP-275, Epson TM-U220). Retries over about 3 minutes, and tills show a warning when a
  printer or the hub stops. See [hub/README.md](hub/README.md).
- Home Office back office at `/admin`: sign-in with password and authenticator app; products
  and site prices with change history; import from a Tevalis product export with a preview
  and a list of things to check; staff with PINs and roles per site; set-up codes for tills,
  kitchen screens and print hubs; printers with test pages; managers; activity log
- Receipts: bill before payment and VAT receipt after, with each site's business name,
  address and VAT number, VAT by rate, optional service charge and change; printed on the
  till's receipt printer
- X read (supervisors) and Z read (managers) worked out by the database from the bills:
  takings, payments, VAT, sales by course and category, voids, no-sales, service removed.
  Blind cash count with a reason for any difference; Z reads numbered per site, permanent,
  printed, and listed in the back office
- Receipt logo per site: upload a PNG or JPG in Sites & receipts; the browser turns it into
  the printer's black-and-white dots (trimmed, sized, optional shading) with a preview of how
  it prints, so the server never opens image files. Printed on thermal receipt printers
- 66 tests that try to cheat the system, run against a real Postgres
- Workforce clock-in on the till: staff clock in, start and end breaks, and clock out with
  their PIN (no sign-in needed); the server sets the time, and each clock-in is sent to
  Workforce in order and retried until it lands. "On shift now" list per site
- Till functions: options on items (cooking, sauces, sides; required choices, priced extras
  added by the database) and quick notes set in the back office; guest allergy tags that
  print in bold on kitchen tickets and warn before adding items that contain them; seats;
  split bills by item, seat or equally; moving items between tables, joining tables and
  handing a bill to another server; reopening a closed bill (manager, before the Z read);
  sold-out items and counts; Challenge 25, licensed hours with manager override and a
  refusals register; takeaway VAT per product; email receipts; training mode per till;
  one Functions screen for all of it
- IndiCater corrections: a bill reopened or refunded after it went to IndiCater has its sale
  there rewritten to match (refunds lower the money; quantities stay)
- Workforce demand data: 15-minute sales (ex VAT), covers, plates and glasses per site sent
  as data streams for scheduling, with history on request
- Accommodation: rooms rung in at a typed price (limit, booking reference, journaled), stays
  paid to Booking.com/Expedia/eviivo settled as "paid elsewhere" (supervisor, accommodation
  only, no till refunds), and a back-office list to check against eviivo
- Hotel check-in with a Dojo card hold (pre-authorisation), taken from at check-out, raised
  when the bill is more; a capture is never taken twice; letting a hold go needs a manager
- Charge to room: the guest signs on the till; service charge stays on the food and drink, never
  the room; sales counted once; listed with signatures on the room bill
- Leat: find a guest by card, app QR code or email (only a masked email is kept); points
  sent once the bill is paid and adjusted on refunds; rewards and vouchers give only the
  "Leat only" discounts linked to them, with free items capped by value; gift card and
  prepaid payments taken in Leat first, refunded back to the card, with unanswered payments
  held for a manager to check
- The till app (`till/`): set-up code, PIN pad, open bills, product tabs by course, basket
  grouped by course, void with supervisor PIN, no-sale, cash with change, part payments,
  automatic sign-out after 90 seconds idle. Served by the API from the same address under a
  strict content security policy.

## Run it locally

Needs Node 22 and Postgres 16.

```sh
npm ci
cp .env.example .env        # then fill in the three secrets (see the comment in the file)
npm run migrate             # as the owner role
npm run seed
npm run admin -- device:create RUSTY "Bar till 1"   # prints a one-time enrolment code
npm run admin -- staff:create "Sam Smith" RUSTY team # prints the PIN once
npm run build:till          # the API serves till/dist at /
npm run dev
```

For till development with hot reload, run the API on port 8080 and `npm run dev` in `till/`.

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
| GET | `/v1/me` | signed in |
| GET | `/v1/menu` | signed in |
| GET | `/v1/orders` | signed in (open bills, this site) |
| POST | `/v1/orders` | signed in |
| GET | `/v1/orders/:id` | signed in, same site |
| POST | `/v1/orders/:id/lines` | signed in |
| POST | `/v1/orders/:id/lines/:lineId/void` | supervisor, or team with approver PIN |
| POST | `/v1/orders/:id/lines/:lineId` | signed in (course or note) |
| POST | `/v1/orders/:id/send` | signed in |
| POST | `/v1/orders/:id/away` | signed in |
| POST | `/v1/orders/:id/service-charge/remove` | supervisor, or team with approver PIN |
| POST | `/v1/orders/:id/payments` | signed in |
| POST | `/v1/orders/:id/close` | signed in |
| POST | `/v1/drawer/no-sale` | supervisor, or team with approver PIN |
| GET | `/v1/journal/verify` | manager |
| POST | `/v1/orders/:id/receipt` | signed in (bill or VAT receipt) |
| GET | `/v1/reports/x` | supervisor or manager |
| POST | `/v1/reports/x/print` | supervisor or manager |
| POST | `/v1/reports/z` | manager (closes the day) |
| GET | `/v1/printers/status` | signed in |
| GET | `/v1/kitchen` | kitchen or bar screen |
| POST | `/v1/kitchen/bump` | kitchen or bar screen |
| GET | `/v1/hub/jobs?wait=20` | site hub |
| POST | `/v1/hub/jobs/:id/result` | site hub |

Tills send `x-device-token` on every call and `Authorization: Bearer <session>` once signed in.
