# Deploying on Railway

One Railway project, **Innventure EPOS**, region **EU West (Amsterdam)** so data stays in
Europe, with two services:

| Service | What |
|---|---|
| `Postgres` | Railway's PostgreSQL. No public network access (remove its TCP proxy). Backups on. |
| `epos-api` | This repository, `main` branch. Builds the till app, runs migrations, serves everything. |

`railway.json` in the repo sets the build, pre-deploy, start and health check.

## Variables on `epos-api`

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_OWNER_URL` | `${{Postgres.DATABASE_URL}}` (used only by the pre-deploy step; the API removes it at start) |
| `EPOS_APP_DB_PASSWORD` | 48 random hex characters |
| `DATABASE_URL` | `postgresql://epos_app:${{EPOS_APP_DB_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` |
| `SESSION_SIGNING_KEY` | 48 random bytes, base64 |
| `PIN_PEPPER` | 48 random bytes, base64 (changing it invalidates every PIN) |
| `DEVICE_TOKEN_PEPPER` | 48 random bytes, base64 (changing it un-enrols every device) |

Generate the four secrets on your own PC with `tools/new-secrets.ps1` (Windows) and paste them
into the Raw Editor, so they never pass through anything else.
Mark them all as sealed in Railway so they cannot be read back from the dashboard, and keep a
copy of the two peppers in Innventure's password manager: losing them means re-issuing
every PIN and re-enrolling every device.

## What happens on each deploy

1. Build: `npm run build` (the till app). Fails if it does not compile.
2. Pre-deploy: `npm run predeploy`, as the database owner. Applies new migrations (a changed
   migration stops the deploy), adds the nine sites and VAT codes if missing, and sets the
   restricted `epos_app` role's password.
3. Start: `npm start`, as `epos_app`. Railway waits for `/health` (which checks the database)
   before sending traffic, and keeps the old version running until then. A failed deploy
   never replaces a working one.

## First back-office manager

1. On your PC run `tools/new-setup-code.ps1`, paste the line into the `epos-api` Raw Editor and
   press Update (it redeploys).
2. Open `https://<server>/admin`, enter the same code, your name, work email and a password.
3. Sign in; set up Google or Microsoft Authenticator with the key shown; enter its code.
4. Delete the `ADMIN_SETUP_CODE` variable. Add other managers from the Managers page.

## Dojo card machines

Card payments stay switched off (cash only) until all three Dojo values are set. Add them in
the `epos-api` Raw Editor yourself; do not send them by email or chat.

| Variable | Value |
|---|---|
| `DOJO_API_KEY` | Secret key from the Dojo Developer Portal (`sk_sandbox_…` while testing, `sk_prod_…` for real money). Mark it sealed. |
| `DOJO_SOFTWARE_HOUSE_ID` | `softwareHouse1` in Dojo's sandbox; the live value comes from Dojo's partner team (partnertech@dojo.tech) |
| `DOJO_RESELLER_ID` | `reseller1` in the sandbox; live value from Dojo with the software house id |
| `DOJO_API_URL` | Leave unset (defaults to `https://api.dojo.tech`) |

Dojo's sandbox has test card machines whose TID ending decides the result: SIP0 approves with
a signature, DIP0 declines, TIP0 times out (shows the "not sure if charged" screen), SIS0 is
for refunds with a signature. A new sandbox account may have no card machines assigned; if
Tills & screens says Dojo lists none, ask Dojo (partnertech@dojo.tech) to assign test terminals.

While a sandbox key is in place the till shows **TEST MODE** on the payment screen. Then, in the
back office under **Tills & screens**, choose each till's card machine. Only machines on
Innventure's Dojo account can be chosen, and each change is recorded in the journal.

## IndiCater

Sales are sent and allergens read once these are set on `epos-api` (add them yourself in
the Raw Editor; best is an IndiCater user made just for the tills):

| Variable | Value |
|---|---|
| `INDICATER_USERNAME` | IndiCater user name |
| `INDICATER_PASSWORD` | Its password (mark sealed) |
| `INDICATER_COMPANY_ID` | Innventure's company id in IndiCater (sent as `X-Company-Id`) |
| `INDICATER_URL` | Leave unset (defaults to `https://innventure.indicater.com/api`) |

Then in the back office under **IndiCater**, choose each site's outlet. Bills closed before a
site is linked wait and go as soon as it is. Allergens match dishes whose **Dish Reference**
is the till PLU.

## Workforce clocking

Clock-ins on the tills are sent to Workforce once this is set on `epos-api` (add it yourself
in the Raw Editor):

| Variable | Value |
|---|---|
| `WORKFORCE_TOKEN` | A Workforce API token with the `user`, `device`, `department` and `datastream` scopes (mark sealed) |
| `WORKFORCE_URL` | Leave unset (defaults to `https://my.workforce.com`) |

Then in the back office under **Workforce clocking**, press **Link by name** (links till staff
to Workforce people with exactly the same name), pick anyone left from the list, and choose
each site's team. Clock-ins made before someone is linked wait and go as soon as they are.
The time sent is the server's time, never the till's.

### Demand data for scheduling

On the same page, under **Demand data for scheduling**, choose each site's Workforce
location. The server then makes four data streams per site ("EPOS <site>: Sales (£ ex VAT)",
"Covers", "Plates", "Glasses", 15-minute intervals), joins them to that location, and every
5 minutes sends today's and yesterday's figures. A whole day goes at a time, replacing what
Workforce had, so late changes correct themselves. **Queue history** sends past weeks so
Workforce has something to forecast from. In Workforce, set the rostering ratios on each
stream (e.g. covers per server, plates per chef) under the location's data stream settings.
Only the "sales" type shows on Workforce's weekly planner.

What counts: each plate, side and glass/bottle/pint is 1. Food items (small plates, large
plates, desserts, sides) count as plates and drinks items as glasses by default. On a
product, **Counts for scheduling** overrides that (e.g. set "Cous Cous Side", "Mushy Peas" and
"Wholegrain Mustard Mash" from the old Modifiers group to *1 plate each*; crisps stay not
counted). In **Options & notes**, tick **Side** on options such as "Extra chips" so each one
chosen counts as a plate.

## Email receipts

Email receipts stay off until both are set on `epos-api`:

| Variable | Value |
|---|---|
| `SMTP_URL` | e.g. `smtps://receipts%40innventure.co.uk:APP-PASSWORD@smtp.gmail.com:465` (an app password for a Google Workspace mailbox made for receipts; `@` in the user name written as `%40`; mark sealed) |
| `RECEIPT_FROM` | e.g. `Innventure <receipts@innventure.co.uk>` |

Only a masked address (j***@example.com) is kept with each receipt.

## Leat (loyalty, rewards, vouchers, gift cards, prepaid)

Leat stays off until `LEAT_API_KEY` is set on `epos-api`.

1. In the Leat Business Dashboard go to **Apps › Integrations › Personal Access Tokens**
   and create a token. Add it yourself in Railway (epos-api › Variables › Raw Editor) as
   `LEAT_API_KEY` and mark it sealed. Never paste it into chat or email.
2. Only if Leat gives a different API address for the account, set `LEAT_URL`
   (default `https://api.leat.com`).
3. In the back office, **Discounts**: add the discounts rewards and vouchers should give and
   tick **Leat only** (e.g. "Leat free pint", comp, free item worth up to £6.50; "Leat £5 off").
   Staff can't give these themselves.
4. **Leat** page: choose the Leat shop for each site (Leat buttons appear on that site's
   tills once it's set), then link each Leat reward and voucher promotion to its discount.

Points go to Leat within a minute of a bill being paid (items after discounts; not service
or tips). A refund takes the points back and re-awards on what's left. Vouchers are locked
when scanned, used up when the bill is paid, and handed back if the discount is removed. Gift
card and prepaid payments are taken in Leat before the bill counts them. If Leat doesn't
answer, the payment shows on the Leat page under **Payments to check** until a manager has
looked it up in Leat.

To check against a Leat test account before going live: find a guest by card and by email,
earn points on a bill, use a reward and remove it, use a voucher, pay part of a bill by gift
card and refund it. The sign of gift card and prepaid amounts (negative = spend) comes from
Leat's POS guide; confirm it on the test account first.

## Accommodation

Rooms are rung on the till so the sale reaches IndiCater. The Tevalis import brings the
Accommodation items in as **price typed on the till** (up to £3,000 each until a manager
changes it on the product), with no service charge. Staff type the amount from the guest's
eviivo bill and a booking reference or room. A stay already paid to Booking.com, Expedia,
eviivo online or by bank transfer is settled with **Room paid elsewhere** (supervisor or
manager, booking reference; covers the accommodation only; no money in the till; refunds
happen where it was paid). **Accommodation** in the back office lists every room charge
with its reference and how it was paid, to check against eviivo.

### Card holds at check-in

Functions › **Check in** opens a room bill (room, guest, booking reference, nights) and holds an
amount on the guest's card with the till's Dojo card machine: a pre-authorisation, nothing
taken. Dojo lets a hold go after at most 7 days, so holds are set for the stay plus a day, up
to 6 days; take payment part-way through longer stays. At check-out, **Take from card hold**
on the pay screen takes what the bill comes to; if the bill is more than the hold it raises
the hold first, and if the card says no it takes the hold and the rest is paid as usual.
Dojo returns whatever is not taken. Letting a hold go untaken needs a manager. Live holds
and their expiry are on the Accommodation page. Check pre-authorisation, raising a hold,
capture and reversal on the Dojo test account before going live.

### Charge to room

On the pay screen, **Charge to room** puts what is left on a table or bar bill onto a checked-in
room: staff pick the room (the guest's name shows), the guest signs on the till, and the room
bill collects it at check-out. The sale and its service charge stay on the original bill (VAT,
IndiCater, Workforce and tronc see it there once); the room bill adds no service of its own, so
the room itself never carries service charge. A room with no card held needs a manager to allow
it. Charged bills cannot be refunded or reopened on the till: adjust the room bill instead. The
room bill and its receipt list each charged bill, and the signature can be shown to the guest.

## Till screen: top level, then pages

The till shows a top level first (Food, Drink, Accommodation, Retail), then the pages in it (Starters, Mains; Red Wine, White Wine, Soft Drinks). In a till layout each page has a **Top level** box in the editor. A layout built from a site's products sets it from the product (drinks → Drink, accommodation → Accommodation, the rest → Food). A site with no layout shows Food, Drink and Accommodation, then the product categories under each. When building from a menu, FOOD and DRINKS headings on the menu set the top level; it can be changed per section on the review screen.

## Voiding something already paid for

On an open bill, if the customer has already paid for the item being voided (for example part-paid, then a drink is taken off), the till asks for the void reason and how to give the difference back: cash from the drawer for a cash payment, or back to the card, gift card or prepaid balance it was paid with. A manager approves (their PIN if someone else is signed in). If a card refund fails, the bill shows "Overpaid by £X" and can't close until the money is given back again.

## Till layout from a menu

Back office → Till layouts → **New from a menu**. Pick the site, then upload the menu as a PDF (saved from the design file, not a scan), a Word (.docx) file or text, or paste the menu text. Press **Match to products**: each section becomes a page and each item a button, in menu order, matched by name (and price, to pick the right size) to what that site sells. Review: green rows matched, amber rows are guesses to check, red rows weren't found (search for the right product, add it as a new product, or leave it off). A till price different from the menu shows as "Price differs" — the till keeps the site's price; change it in Products if the menu is right. **Build layout** saves it as a normal layout to tidy in the editor and give to the site.

The file is read in the browser; only the text reaches the server, and nothing is saved until Build layout. A photo or scanned PDF has no text: export the menu from the design file as a PDF, or paste the text.

## Alcohol and licensed hours

Products marked as alcohol get the Challenge 25 prompt and the licensed-hours block. Running
the Tevalis import again sets the flag from Tevalis's IsAlcohol column; it can also be ticked
per product. Licensed hours are set per site under Sites & receipts; a site with none set has
no block.

## Admin tasks in production

Run them inside the service so the owner address never leaves Railway:
`railway ssh --service epos-api` then e.g. `npm run admin -- staff:create "Sam Smith" RUSTY team`.

## Domain

Add a custom domain such as `epos.innventure.co.uk` to `epos-api` (CNAME at the DNS
provider). Tills, kitchen screens and the hub use that address. HTTPS is automatic.
