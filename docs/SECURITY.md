# Security and fraud controls

The EPOS handles money at nine sites, so it is built on the assumption that something will
go wrong: a till gets stolen, a staff member tries to pocket cash, a password leaks, or a bug
or a bad dependency gets into the API. Each control below is enforced in the **database**
wherever possible, so it still holds if the API itself is compromised. Every one has a test in
`test/security.test.ts`.

## Fraud: what a dishonest user cannot do

| Attempt | What stops it | Where |
|---|---|---|
| Ring an item in at a lower price | The till sends only PLU and quantity. The database fills in name, price and VAT from the back office, overwriting anything else, at insert time. | `order_line_before_insert` trigger |
| Edit a price or quantity after ringing it in | Sale lines can never be edited, only voided. The API role has no UPDATE on those columns at all. | column grants, `order_line_before_update` |
| Delete a line, an order or a payment | No DELETE grant, plus triggers that refuse DELETE and TRUNCATE even for the owner. | `forbid_change` triggers |
| Void a drink and keep the cash | Team members need a supervisor or manager to approve with **their own** PIN at **that** site. Nobody can approve their own void. Every void records who, who approved and why. | `order_line_before_update`, `staff_can_approve` |
| Open the drawer for no sale | Needs a reason and supervisor approval; journaled. | `/v1/drawer/no-sale` |
| Close a bill without the money | An order can only close when payments equal the total exactly. Payments over the amount due are refused; cash change is recorded separately. | `guest_order_before_update`, `payment_before_insert` |
| Claim a card payment that never happened | The till cannot send a card payment at all. The server creates the Dojo payment, sends it to the till's card machine, and records it only after reading it back from Dojo: captured, in GBP, for exactly the amount asked, tagged with this bill and this attempt. The database refuses any card payment without a matching approved card attempt. | `src/routes/cards.ts`, `payment_before_insert` |
| Use one real card payment to settle two bills | A Dojo payment id can be used once, ever, and each card attempt names its bill. | `payment_provider_ref_once` index, `card_attempt` |
| Turn a declined card into an approved one | A card attempt's bill, amount, till and Dojo ids can never be edited, a finished attempt can never change, and attempts cannot be deleted. | `card_attempt_before` trigger |
| Pay a bill twice while the card machine is busy | Only one card payment can be in progress on a bill, and nothing else can pay it meanwhile. If the bill changes and the card would overpay it, the card is refunded at once and nothing is recorded. | `card_attempt_one_live` index, `src/routes/cards.ts` |
| Record a card as paid when Dojo lost touch with the machine | The bill stays blocked while the payment is in doubt. The server keeps asking Dojo and records it if Dojo shows it captured. Otherwise only a manager (their own PIN) can confirm it from the machine's screen or slip, journaled with the Dojo payment id for reconciliation. | `card_attempt_before`, `card.manager_confirmed` |
| Pocket a card tip as takings, or the reverse | Tips added on the machine are read from Dojo's total and stored apart from the bill; the X and Z reads show them separately. | `payment.gratuity_pence` |
| Lose a card payment because a till was closed mid-payment | The server checks unfinished card payments with Dojo itself every 15 seconds. | `card_attempts_to_check`, `src/routes/cards.ts` |
| Refund money that was never paid, or refund twice | Refunds only on closed bills, never more than is left on that payment, always approved by a manager's own PIN, card refunds go back to the same card through Dojo, and refunds can never be edited or deleted. Failed card refunds are kept but do not count. Cash refunds reduce the cash expected on the Z read. | `refund_before`, `journal_refund`, `trading_totals` |
| Void a paid item and pocket the difference | On an open bill, an item the customer has paid for can only be voided with a manager, and the difference goes back in the same step to a payment on that bill: cash from the drawer for a cash payment, the same card through Dojo, or the same gift card/prepaid balance. Never cash for a card payment, never more than the bill is overpaid by (checked by the database), journaled as a refund. If a card give-back fails, the bill stays overpaid and cannot change or close until the money is given back. | `refund_before` (on_open), `order_paid`, `src/routes/refunds.ts` |
| Give friends or yourself free food or drink | Discounts only come from rules a manager sets in the back office; the till cannot set the amount (open ones are capped). The database checks the giver, or the approver's own PIN, has the rule's role, needs a note where set (e.g. whose staff meal), refuses your own PIN as approver, and journals every discount and removal. Discounts cannot be edited or deleted, only removed by someone with the same authority, and show by name on X and Z reads. | `order_discount_before`, `journal_discount`, `discount_rule_guard` |
| Take cash from the drawer and call it a lift or a purchase | Floats, lifts and paid outs need a supervisor or manager (their own PIN for anyone else), cannot be edited or deleted, are journaled with who approved them, print a signed slip for the bag or receipt pot, and a lift can never exceed what should be in the drawer. The Z read's cash expected is float + cash sales − cash refunds − lifts − paid outs. Each site's standard float is carried over by the Z read itself (the rest is to bank); nothing else can record a carried float. | `cash_movement_before`, `trading_totals` |
| Hide a bill by moving it, or change prices through the till layout | Moving a bill to another table is journaled (from and to) and only to a free table. Table plans and till layouts can only be changed by a signed-in manager; a layout button only names a product, so the price and whether it is sold still come from the site. Building a layout from a menu reads the file in the browser (no file parsing on the server, text capped at 100k characters) and changes no prices. | `guest_order_before_update`, `journal_order`, `require_admin` |
| Undercharge weighed cheese | The till never sends a price for weighed items: the database prices the weight at the site's price per kg. Scale labels give the weight; a weight typed by hand is marked as typed on the line, in the journal and counted on the X and Z reads. Weights cannot be edited after adding. The same label scanned twice asks before adding. | `order_line_weigh`, `trading_totals` |
| Sales missing from, or doubled in, IndiCater | Closing a bill queues it in the database in the same transaction; the server keeps retrying with back-off, remembers each IndiCater sale id as soon as it has it, and checks which lines already arrived before resending, so a lost reply never doubles a line. Failures show in the back office. | `indicater_outbox`, `src/integrations/indicater.ts` |
| Point a till at someone else's card machine | Only managers can link a machine, only machines on Innventure's Dojo account are accepted, and every change is journaled. | `device_admin_update`, `journal_device` |
| Change a closed bill | Closed orders, their lines and payments are frozen. | triggers |
| Quietly drop the service charge | Service charge is set from the site when a table bill opens. It can only be removed, never edited or raised, and removal needs a reason and supervisor approval, journaled with both names. | `guest_order_before_update` |
| Void or remove service after the guest paid, and pocket the difference | Money taken can never be more than the bill; any change that would cause it is refused. | `order_paid_not_above_due` |
| Change what the kitchen was told | Send and call-away times are set by the database and only move forward. Notes lock once sent; a course cannot move once called. | `order_line_before_update` |
| Use a kitchen screen to ring things in or take money | Kitchen and bar screens are a separate kind of device. Nobody can sign in on them; they can only read their site's tickets and mark food done. | `requireStaff`, `kitchenRoutes` |
| Mark food done to hide or alter it | "Done" is set once by the database, only on called items, and cannot carry any other change or be undone. | `order_line_before_update` |
| Use the site hub as a way into or out of the pub network | The hub only connects to private network addresses on printer ports 9100 to 9109. This is checked by the database when a printer is added and again by the hub before every print. Nobody signs in on a hub; it can only collect and report its own site's print jobs. It has no dependencies to compromise, and its secret is readable only by its own user. | `printer` table, `hub/hub.mjs` |
| Adjust the day's figures | X and Z reads are worked out by the database from the bills themselves; nothing on them can be typed in. A Z read needs a manager, needs every bill closed, and can never be edited or deleted. | `trading_totals`, `make_z_report` |
| Hide a cash shortfall | The cash count is blind: the till shows what it expected only after the count is entered. Any difference needs a reason and is recorded on the Z read, its printout and in the journal. | `make_z_report` |
| Ring things in under someone else's name | Who did it is taken from the signed-in session, not from what the till sends. | `app_staff()`, `app_device()` |
| Quietly change a price in the back office | Every product and site price change is journaled with old and new price. | `journal_price` trigger |
| Clock in for a mate, or change clock times | Clocking needs that person's own PIN (with the same lockout as approvals). The time is set by the database, not the till; events must follow in order (in, break, back, out) at a site the person works at, and can never be edited or deleted. Every clock-in is journaled. | `clock_event_before` trigger |
| Move paid-for items off a bill, or hide a sale by moving it | Items move only through `move_lines()`: both bills open at the site, no item discount on what moves, no card payment in progress, and neither bill left with more paid than it owes. The API role cannot change an item's bill at all; every move is journaled with what moved and where. | `move_lines`, `order_line_moved_check` |
| Reopen a paid bill to take things off it | Reopening needs a manager and a reason, only before the Z read, never once refunded or sent to IndiCater. Taking anything off still needs a void (second PIN) and a refund (manager) if it was paid. Every reopen is journaled and counted on X/Z reads. | `reopen_order` |
| Price an option at nothing, or add options after the price is set | Option prices come from the option list; tills cannot edit options or the options on an item once it is on the bill. | `order_line_mods`, `order_line_before_update` |
| Sell alcohol after hours, or skip age checks | Outside a site's licensed hours the database refuses alcohol unless a manager has allowed it on that bill, with a reason, journaled. Challenge 25 checks and refusals are recorded against the person signed in. | `order_line_licence`, `refusal` |
| Give a "Leat reward" discount without a reward | Leat-only discounts can only be added with a reward or voucher claim on the same bill, linked by a manager to that discount; they're hidden from the till's discount list. Values are fixed (staff can't type amounts) and free-item rewards have a top price. | `order_discount_a_leat`, `leat_rules_*` constraints |
| Use one voucher twice | A voucher is locked in Leat when scanned and can be held on only one open bill; it's used up in Leat once that bill is paid. | `leat_claim_voucher_once`, `queue_leat_order` |
| Record a gift card or prepaid payment Leat never took | A gift card or prepaid payment needs a matching attempt that Leat approved, for the same amount and transaction, used once. If Leat didn't answer, only a manager can settle the attempt, and nothing else can be taken in Leat on that bill until then. | `payment_leat`, `leat_payment_guard`, `leat_payment_resolve` |
| Keep points for a refunded bill | Points are given by the database queue on what was paid for items after discounts, once per bill; refunds take them back. | `queue_leat_*`, `leat_spend_pence` |
| Reopen a bill after it has gone to IndiCater to hide a sale | Reopening still needs a manager, a reason, no refunds and no Z read, and is journaled. The sale in IndiCater is held while the bill is open and rewritten to match when it closes again; a change that lands while a sale is being sent makes it go again rather than being marked sent. | `reopen_order`, `queue_indicater`, `indicater_outbox.version` |
| Under-ring a room and keep the difference | Typed prices only on products a manager has marked, up to a limit set per product, one at a time, with a booking reference; every one journaled and listed on the Accommodation page to check against eviivo. | `order_line_fill_open`, `accommodation_report` |
| Take cash for a room and record it as paid to Booking.com | "Paid elsewhere" needs a supervisor or manager (their own login or PIN, never the requester's), a booking reference, covers only accommodation on the bill, is journaled with the approver, and is listed for checking against Booking.com/Expedia/eviivo payouts. It cannot be refunded on the till. | `payment_zz_elsewhere`, `refund_a_elsewhere` |
| Take a guest's card hold and not put it through the till | A payment from a hold is only recorded after Dojo confirms the capture, on that room's bill, for no more than is owed or held; each capture id pays once. A room bill cannot close while its hold is still held. Letting a hold go needs a manager and is journaled. | `card_hold_guard`, `card_hold_capture_guard`, `payment_check`, `guest_order_room_close` |
| Put a walk-in's bill on a hotel guest's room | Charge to room needs the guest's signature on the till, shows the room's guest name, and needs a card held on the room or a manager; each charge is journaled and listed on the room bill with its signature for the guest to see at check-out. It cannot be refunded or reopened on the till. | `room_charge_guard`, `payment_zz_room` |
| Ring real sales through a training till | Training bills are marked by the database from the till, take cash only (no card, refunds or cash movements), print TRAINING, and are left out of X/Z reads and IndiCater. Switching a till in or out of training needs a manager and no open bills on it. | `training_blocks`, `guest_order_setup` |
| Cover tracks by editing history | See the journal, below. | |

## The journal

Every sale, void, payment, close, price change, sign-in, failed PIN and no-sale is written to
an append-only journal.

- Sale events are written by database triggers. The API cannot skip them and cannot write
  them itself; it may only add a short fixed list of its own events (sign-ins, no-sale).
- Each entry contains a SHA-256 hash of the previous entry, so the entries form a chain.
  Changing, removing or reordering any past entry breaks every hash after it.
- UPDATE, DELETE and TRUNCATE on the journal are refused, even for the database owner.
- `GET /v1/journal/verify` (managers) recomputes the whole chain and reports the first broken
  entry. The test suite proves it catches tampering by someone with full database access who
  switches the guard off.
- **To do before go-live:** copy each day's final hash off the database (to a separate store
  Innventure controls), so even a full rebuild of the chain by a database administrator would
  be detectable.

## Back office (Home Office)

- Managers sign in at `/admin` with an email, a password (12+ characters, bcrypt) and a code
  from an authenticator app (TOTP). The password and code are checked inside the database by
  functions the API can call but whose secrets it cannot read; a used code cannot be reused.
  Ten wrong tries lock the account for 15 minutes; every attempt is journaled.
- Only the database can create a session. The browser holds the token in an HttpOnly,
  SameSite=Strict cookie; the database stores only its hash. Sessions end after 30 idle
  minutes or 12 hours. Back-office requests also need a custom header, so other websites
  cannot make them.
- Products, site prices, staff, roles, tills and printers can only be changed while the API
  presents a live manager session. Without one the database refuses, even to the API's own
  login, so a compromised API cannot change a price or add a member of staff.
- Every change is journaled with the manager's name. Editors manage products, staff, tills
  and printers; only admins add or switch off managers. New managers get a temporary
  password, shown once, and must choose their own and set up an authenticator at first sign-in.
- The first manager is created with a one-time set-up code from the server's environment,
  and only while no managers exist.

## Access: who can do what

- **Tills are enrolled devices.** An admin creates a device with a one-time, 15-minute
  enrolment code; the till swaps it for a 256-bit secret. Only a keyed hash of the secret is
  stored. A lost or stolen till is revoked with one command and stops working immediately.
- **Staff sign in by PIN on an enrolled till.** PINs are unique and stored only as a keyed
  hash (HMAC with a secret "pepper" held outside the database), so a copy of the database does
  not reveal PINs. After 5 wrong PINs the till locks for 5 minutes, and every failure is
  journaled.
- **Sessions are tied to the till they were issued on** and expire after 12 hours (signed
  tokens). Role and active status are re-read on every request, so removing someone or
  changing their role takes effect at once.
- **Each site sees only its own orders.** Postgres row-level security enforces it, keyed on
  the site of the signed-in till.
- **The API runs as a restricted database role** (`epos_app`) that owns nothing, cannot
  DELETE, cannot create objects, and can UPDATE only a handful of named columns. Migrations and
  admin tasks use a separate owner role that the running API never has.
- Admin tasks (create till, create staff, revoke) are command-line only, run from a trusted
  machine. There is no admin web endpoint to attack.

## Protecting the service

- Strict input validation on every request (unknown fields are rejected), 32 KB body limit.
- Rate limits everywhere, and tighter ones on PIN sign-in and enrolment.
- Security headers (CSP, HSTS, no framing, no sniffing), and CORS limited to named origins.
- Errors never return stack traces, SQL or internal detail. Logs never contain PINs, device
  secrets or session tokens.
- Database statement and idle-transaction timeouts, so one stuck request cannot hold locks.
- Money is integer pence everywhere. No floating point.
- Safe retries: every sale line and payment carries a request key, so a till that retries
  after a dropped connection never double-charges.

## Supply chain and malware

- Seven runtime dependencies, all widely used, pinned to exact versions with a lockfile.
- `ignore-scripts=true`: package install scripts never run, which blocks the most common way
  malicious npm packages execute.
- `npm audit` runs in CI and fails the build on known vulnerabilities; Dependabot raises
  update pull requests weekly.
- Secrets come only from the environment, must each be at least 32 random bytes and
  different from each other, and the service refuses to start otherwise.

## Still to do before live use

1. Dojo: final check against Dojo's sandbox with Innventure's test keys; Dojo webhook as a
   second backstop; daily reconciliation of Dojo settlements against card payments and refunds.
2. Off-database copy of daily journal hashes (above).
5. Reports that surface patterns: voids, no-sales and discounts by staff member and shift.
6. Session revocation list (to end a session before it expires, e.g. on clock-out).
7. Independent penetration test before the Rusty Gun pilot.
8. Backups with point-in-time recovery on Railway, tested by restoring.

## Staying up (review of 4 Dec 2026)

| What could go wrong | What stops it | Where |
|---|---|---|
| A dropped database connection stops the whole server | The pool handles the error and replaces the connection; unhandled errors are logged; an unrecoverable one restarts the server cleanly, and Railway always restarts it | `createPool`, `src/server.ts`, `railway.json` |
| The database is slow or away and every till hangs | Requests give up waiting for a database connection after 8 seconds, queries after 5; the till gives up on any request after 40 seconds and says it cannot reach the server | `createPool`, `till/src/api.ts` |
| A slow outside system (Leat, mail) ties up the database | Leat is never called inside a database transaction; mail has 10–20 second timeouts; Dojo, IndiCater, Workforce and Leat calls all time out | `src/routes/leat.ts`, `src/lib/mailer.ts` |
| Two copies of the server (during a deploy) send the same sale or check the same card payment twice | Every background job takes a database lock first; only one copy runs it | `everyLocked` |
| A database hiccup while recording a card payment refunds the guest | Only the bill's own rules refusing the payment cause a refund; otherwise the payment waits and is recorded on the next look | `record` in `src/routes/cards.ts` |
| Dodging rate limits by inventing device tokens | Enrolling and back-office sign-in count per address; a ceiling per address applies whatever token is sent | `ipOnly`, `src/app.ts` |
| Someone not signed in makes the back office parse a big upload or call another system | The back office checks the manager's session before the request body is read | `adminRoutes` onRequest |

## Site servers (offline mode, phase 1 of 6)

| What could go wrong | What stops it | Where |
|---|---|---|
| A stolen site PC reveals every PIN in the company | A site server only holds keys derived for its own site and the lookups made with them; the company-wide PIN, device and session keys never leave the cloud | `siteKeyOf`, `src/sync/master.ts` |
| A site server, or anyone with its secret, reads another site's staff or prices | The cloud builds the copy from the caller's own site only, and the site server refuses a copy for any other site | `/v1/sync/master`, `pullMaster` |
| Recording a made-up PIN for a manager so it works at a site server | Site PIN lookups are written only by `store_site_pins`, which needs the person's real PIN; the API role cannot write the table | `029_site_servers.sql` |
| The site's own lock-outs and signed-in sessions are wiped by a cloud update | Only the cloud's columns are copied onto devices | `MASTER_TABLES` |
| The API on a site PC reads the site's keys | They are in a table only the local database owner can read | `site_key` |
| History rewritten on a site PC (a void or refund edited out of the journal) | The site's journal goes to the cloud entry by entry; each must join on to the last one held for that site and its hash must match its contents, and an entry already held can never change. Anything else is refused and the site's uploads stop until Home Office looks | `sync_apply` in `030_site_upload.sql` |
| A site PC sends bills, payments or prices for another site, or price lists at all | Every uploaded row must carry the sender's own site, and only trading tables are accepted | `sync_apply` |
| A bill closed on a site with payments that don't match what it cost | Flagged for Home Office on arrival | `sync_flag` |
| Sales lost when the line drops mid-upload | Rows leave the site's queue only after the cloud has stored them; sending twice changes nothing | `pushTrading` |

