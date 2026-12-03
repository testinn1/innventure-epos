#!/usr/bin/env python3
# Usage: python3 scripts/tevalis-dedupe.py export.csv export-no-duplicates.csv changes.csv
"""Removes duplicate products from a Tevalis Product Bulk Update export.

1. Each sellable item (ProductID + Measure) gets one PLU on every row: the Innventure
   (master) row's PLU, else the one most of its rows use.
2. Items that are the same thing listed twice are merged into one: the same name and size
   under two product ids, or the same PLU under two names (e.g. "Skin on Fries S" and
   "Skin on Fries Hp"). Every site keeps selling it; a site listed on both keeps the kept
   item's price (differences are logged to check).
3. Different products that shared a PLU: the PLU stays with the product it was made for
   (or the oldest); the others get their own, made the Tevalis way (product id + the size's
   two-digit code).
"""
import csv, collections, re, sys

SRC, OUT, LOG = sys.argv[1], sys.argv[2], sys.argv[3]
SKIP = {'Accommodation', 'Deposit', 'Service Charge Etc', 'Voucher', 'No Product Type'}

rows = list(csv.DictReader(open(SRC, encoding='utf-8-sig')))
fields = list(rows[0].keys())
clean = lambda p: (p or '').replace('"', '').strip()
valid = lambda p: re.fullmatch(r'\d{1,9}', p) is not None
norm = lambda s: re.sub(r'\s+', ' ', (s or '').strip().lower())
price = lambda r: f"£{float(r['GrossSellPrice'] or 0):.2f}"
log = []

def note(kind, item, detail, check=''):
    log.append({'What': kind, 'Product': item, 'Detail': detail, 'Check': check})

def items_of(rs):
    d = collections.defaultdict(list)
    for r in rs: d[(r['ProductID'], r['Measure'])].append(r)
    return d

def label(k, rs):
    r = rs[0]
    return f"{r['ProductName'].strip()} {'' if r['Measure'] in ('Each', 'No Measure') else r['Measure']}".strip() + f" (id {k[0]})"

# ---------------------------------------------------------------- 1. one PLU per item
items = items_of(rows)
for k, rs in items.items():
    if rs[0]['ProductType'].strip() in SKIP: continue
    plus = [clean(r['PLU']) for r in rs]
    master = [clean(r['PLU']) for r in rs if r['PriceGroup'] == 'Innventure']
    good = [p for p in plus if valid(p)]
    canon = master[0] if master and valid(master[0]) else (collections.Counter(good).most_common(1)[0][0] if good else None)
    if canon and len(set(plus)) > 1:
        odd = sorted({f"{r['PriceGroup']} {clean(r['PLU']) or 'blank'}" for r in rs if clean(r['PLU']) != canon})
        note('PLU made the same on every row', label(k, rs), f"now {canon} everywhere (was: {', '.join(odd)})")
        for r in rs: r['PLU'] = f'"{canon}"'

# ---------------------------------------------------------------- 2. merge the same item listed twice
items = items_of(rows)
sites_of = lambda rs: {r['PriceGroup'] for r in rs if r['PriceGroup'] != 'Innventure'}
has_master = lambda rs: any(r['PriceGroup'] == 'Innventure' for r in rs)

def pick_keeper(keys):
    return max(keys, key=lambda k: (len(sites_of(items[k])), has_master(items[k]), int(k[0])))

# Same name and size under different product ids.
groups = collections.defaultdict(list)
for k, rs in items.items():
    if rs[0]['ProductType'].strip() in SKIP: continue
    groups[(norm(rs[0]['ProductName']), norm(k[1]))].append(k)
NOT_SAME = {'roast lamb'}  # Sunday roast and the à la carte lamb are different dishes
KEEP = {'lt warm roasted butternut salad with feta': '3593'}  # the Food item, not the one filed under Liqueurs
merges = []  # (keeper, [duplicates], why)
for (name, measure), ks in groups.items():
    if len(ks) < 2: continue
    if name in NOT_SAME:
        note('Left as two products', ' / '.join(label(k, items[k]) for k in ks), 'Same name but different dishes and prices', 'Rename one so staff can tell them apart')
        continue
    keeper = next((k for k in ks if k[0] == KEEP.get(name)), None) or pick_keeper(ks)
    merges.append((keeper, [k for k in ks if k != keeper], 'same name and size'))

# Same PLU under two names: one dish entered twice (often an "HP"/"N"/"LT" copy for another
# Tevalis screen). Keeper first.
SAME_DISH = [
    ('2395', ['4169']),   # 8oz Fillet / 8oz Fillet N
    ('4222', ['2414']),   # Fish Finger Bap / Fish Finger Sandwich
    ('2428', ['4176']),   # Skin on Fries S / Skin on Fries Hp
    ('2692', ['4180']),   # Korean Caulifower / Hp
    ('3290', ['4106']),   # Poacher 50 Truffle Fries / HP
    ('3321', ['4167']),   # 10oz Ribeye RG / RG N
    ('4166', ['3322']),   # 10 oz Sirloin Steak N / SN (SN is the £13 Steak Night price at the Rusty Gun)
    ('4149', ['3728']),   # Margherita / d'Arrys Margherita
    ('3811', ['4108']),   # Fondue Loaded Skin on Fries / Hp
    ('3812', ['4107']),   # Charred Padron Peppers / HP
    ('4259', ['4261']),   # Plant Based Kebab / Plant Based Kebab LT
    # Same dish spelled slightly differently.
    ('2444', ['3598']),   # Rocket &Parmesan Salad / Rocket & Parmesan Salad
    ('3660', ['3661']),   # Peters Yard flatbread / Peter's Yard Sourdough Flatbread (same barcode)
    ('3880', ['4049']),   # Onion Tarte Tatin XD / XD Onion Tarte Tatin
]
# Look like copies (a trailing "." or ".." is how Tevalis copies get named) but have
# different prices or menus, so they are left in for a person to decide.
MAYBE = [('2556', '2451'), ('1754', '2347'), ('3911', '4285'), ('3335', '4019'), ('3737', '4287'),
         ('4118', '4279'), ('4214', '4195'), ('3231', '3323'), ('2478', '2457')]
for keep, dups in SAME_DISH:
    kk = [k for k in items if k[0] == keep]
    for k in kk:
        ds = [d for d in items if d[0] in dups and d[1] == k[1]]
        if ds: merges.append((k, ds, 'same PLU, same dish'))
# The same product with a stray "No Measure" copy of its "Each" item.
for k in list(items):
    if k[1] == 'No Measure' and (k[0], 'Each') in items:
        merges.append(((k[0], 'Each'), [k], 'stray "No Measure" copy'))

for x, y in MAYBE:
    kx = next(k for k in items if k[0] == x); ky = next(k for k in items if k[0] == y)
    desc = lambda k: f"{label(k, items[k])} master {next((price(r) for r in items[k] if r['PriceGroup'] == 'Innventure'), 'none')}, sold at {len(sites_of(items[k]))} sites"
    note('Left as two products', f"{label(kx, items[kx])} / {label(ky, items[ky])}", f"{desc(kx)}; {desc(ky)}",
         'Possible copy with a different price: keep one and switch the other off, or rename')

def clone(base, group, sell):
    r = dict(base); r['PriceGroup'] = group; r['GrossSellPrice'] = sell
    return r

drop = set()
for keeper, dups, why in merges:
    krs = items[keeper]
    base = next((r for r in krs if r['PriceGroup'] == 'Innventure'), krs[0])
    kname = label(keeper, krs)
    for d in dups:
        moved, clashes = [], []
        for r in items[d]:
            g = r['PriceGroup']
            mine = next((x for x in krs if x['PriceGroup'] == g), None)
            if mine is None:
                n = clone(base, g, r['GrossSellPrice']); rows.append(n); krs.append(n)
                moved.append(f"{g} {price(r)}")
            elif abs(float(mine['GrossSellPrice'] or 0) - float(r['GrossSellPrice'] or 0)) > 0.001:
                clashes.append(f"{'Master' if g == 'Innventure' else g}: kept {price(mine)}, the copy had {price(r)}")
            drop.add(id(r))
        note('Merged duplicate', f"{label(d, items[d])} into {kname}", f"{why}; " + (f"moved: {', '.join(moved)}" if moved else 'no listings to move'),
             '; '.join(clashes) and f"Was on the till at two prices — {'; '.join(clashes)}. Check the kept price; a second price (e.g. Steak Night, lunch) needs price levels")
rows = [r for r in rows if id(r) not in drop]

# ---------------------------------------------------------------- 3. different products sharing a PLU
items = items_of(rows)
suffix = collections.Counter()
for (pid, m), rs in items.items():
    p = clean(rs[0]['PLU'])
    if valid(p) and p.startswith(pid) and len(p) == len(pid) + 2: suffix[(m, p[-2:])] += 1
best = {}
for (m, s), n in suffix.most_common():
    best.setdefault(m, s)
used = {clean(r['PLU']) for r in rows}
by = collections.defaultdict(list)
for k, rs in items.items():
    if rs[0]['ProductType'].strip() in SKIP: continue
    p = clean(rs[0]['PLU'])
    if valid(p): by[p].append(k)
for p, ks in sorted(by.items()):
    if len(ks) < 2: continue
    # The PLU stays with the product it was made for (product id + size code), else the oldest.
    keeper = min(ks, key=lambda k: (not p.startswith(k[0]), int(k[0])))
    for k in ks:
        if k == keeper: continue
        rs = items[k]
        if rs[0]['ProductType'].strip() == 'Cheese':
            for r in rs: r['PLU'] = ''
            note('PLU taken off', label(k, rs), f"shared PLU {p} with {label(keeper, items[keeper])}",
                 'Cheese is weighed on the scales by a 5-digit PLU: give it its own scale PLU, or it is left out of the import')
            continue
        new = k[0] + best.get(k[1], '13')
        if new in used:
            for r in rs: r['PLU'] = ''
            note('PLU taken off', label(k, rs), f"shared PLU {p}; its usual PLU {new} is taken too", 'Give it a PLU, or it is left out of the import')
            continue
        used.add(new)
        for r in rs: r['PLU'] = f'"{new}"'
        note('New PLU', label(k, rs), f"shared PLU {p} with {label(keeper, items[keeper])}; now {new}",
             'Update the PLU in IndiCater (Dish Reference) if this dish is set up there')

with open(OUT, 'w', newline='', encoding='utf-8-sig') as f:
    w = csv.DictWriter(f, fieldnames=fields); w.writeheader(); w.writerows(rows)
with open(LOG, 'w', newline='', encoding='utf-8-sig') as f:
    w = csv.DictWriter(f, fieldnames=['What', 'Product', 'Detail', 'Check']); w.writeheader()
    order = {'Merged duplicate': 0, 'Left as two products': 1, 'New PLU': 2, 'PLU taken off': 3, 'PLU made the same on every row': 4}
    w.writerows(sorted(log, key=lambda x: (order.get(x['What'], 9), x['Product'].lower())))
print(len(rows), 'rows;', collections.Counter(x['What'] for x in log), '; to check:', sum(1 for x in log if x['Check']))
