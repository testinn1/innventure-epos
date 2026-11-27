-- Innventure EPOS core schema.
--
-- Security model (see docs/SECURITY.md):
--  * Migrations run as the owner role. The API connects as epos_app, which owns nothing,
--    has no DELETE anywhere, and may UPDATE only the specific columns listed at the bottom.
--  * Prices, names and VAT on a sale line are filled in by the database from the product
--    tables. Whatever the till sends for them is ignored.
--  * Every sale, void, payment, close and price change is written to an append-only,
--    hash-chained journal by triggers the API cannot skip. epos_app cannot write to the
--    journal directly at all.
--  * Row-level security limits epos_app to the site set for the current transaction.

create extension if not exists pgcrypto;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'epos_app') then
    create role epos_app login;
  end if;
end $$;

-- ---------------------------------------------------------------- reference data

create table site (
  id                 smallint primary key,
  code               text not null unique check (code ~ '^[A-Z]{2,8}$'),
  name               text not null check (length(name) between 1 and 80),
  site_type          text not null check (site_type in ('pub', 'restaurant', 'hotel', 'shop', 'takeaway')),
  service_charge_bp  int  not null default 1000 check (service_charge_bp between 0 and 2500),
  active             boolean not null default true
);

create table vat_code (
  id    smallint primary key,
  code  text not null unique check (code ~ '^[A-Z]{2,8}$'),
  name  text not null
);

-- Rates are dated, so a government change is a new row, not an edit.
create table vat_rate (
  vat_code_id  smallint not null references vat_code,
  rate_bp      int  not null check (rate_bp between 0 and 10000),
  valid_from   date not null,
  valid_to     date,
  primary key (vat_code_id, valid_from),
  check (valid_to is null or valid_to > valid_from)
);

create table product (
  id                     bigint generated always as identity primary key,
  plu                    int  not null unique check (plu > 0),
  name                   text not null check (length(name) between 1 and 80),
  vat_code_id            smallint not null references vat_code,
  default_course         text not null default 'none'
                           check (default_course in ('none', 'drinks', 'small', 'large', 'dessert')),
  master_price_pence     int  not null check (master_price_pence between 0 and 1000000),
  service_charge_exempt  boolean not null default false,
  active                 boolean not null default true
);

-- The same PLU can be a different item at a different price at each site.
create table site_product (
  site_id        smallint not null references site,
  product_id     bigint   not null references product,
  name_override  text check (name_override is null or length(name_override) between 1 and 80),
  price_pence    int  check (price_pence is null or price_pence between 0 and 1000000),
  available      boolean not null default true,
  primary key (site_id, product_id)
);

-- ---------------------------------------------------------------- people and devices

create table staff (
  id            bigint generated always as identity primary key,
  display_name  text not null check (length(display_name) between 1 and 60),
  -- HMAC-SHA256(PIN_PEPPER, pin). The pepper is not in the database, so a copy of the
  -- database alone does not reveal anyone's PIN. PINs are unique so a PIN identifies one person.
  pin_lookup    bytea not null unique check (length(pin_lookup) = 32),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);

create table staff_site (
  staff_id  bigint   not null references staff,
  site_id   smallint not null references site,
  role      text not null check (role in ('team', 'supervisor', 'manager', 'admin')),
  primary key (staff_id, site_id)
);

create table device (
  id                uuid primary key default gen_random_uuid(),
  site_id           smallint not null references site,
  name              text not null check (length(name) between 1 and 60),
  -- One-time enrolment code, stored only as a hash, valid for a short time.
  enrol_code_hash   bytea unique,
  enrol_expires_at  timestamptz,
  -- Long-lived device secret, stored only as HMAC(DEVICE_TOKEN_PEPPER, token).
  token_hash        bytea unique,
  enrolled_at       timestamptz,
  revoked_at        timestamptz,
  failed_pins       int not null default 0,
  pin_locked_until  timestamptz,
  created_at        timestamptz not null default now()
);

-- ---------------------------------------------------------------- the journal

create table journal (
  seq                bigint generated always as identity primary key,
  at                 timestamptz not null,
  site_id            smallint,
  device_id          uuid,
  actor_staff_id     bigint,
  approver_staff_id  bigint,
  event              text  not null,
  data               jsonb not null default '{}'::jsonb,
  prev_hash          bytea not null,
  hash               bytea not null
);
create index journal_site_seq on journal (site_id, seq);

-- Fills in time and hash. Holds a transaction-level lock so entries form one unbroken chain.
create function journal_chain() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  last_hash bytea;
begin
  perform pg_advisory_xact_lock(7301);
  select j.hash into last_hash from journal j order by j.seq desc limit 1;
  new.prev_hash := coalesce(last_hash, digest('innventure-epos-genesis', 'sha256'));
  new.at := clock_timestamp();
  new.hash := digest(
    new.prev_hash || convert_to(concat_ws('|',
      new.seq, to_char(new.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
      new.site_id, new.device_id, new.actor_staff_id, new.approver_staff_id,
      new.event, new.data::text), 'UTF8'),
    'sha256');
  return new;
end $$;

create trigger journal_chain before insert on journal
  for each row execute function journal_chain();

create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% on % is not allowed', tg_op, tg_table_name using errcode = 'insufficient_privilege';
end $$;

create trigger journal_no_update before update or delete on journal
  for each row execute function forbid_change();
create trigger journal_no_truncate before truncate on journal
  for each statement execute function forbid_change();

-- The only way anything reaches the journal. Runs with the owner's rights; epos_app has
-- no INSERT on journal. Actor and device come from the transaction settings the API sets
-- after checking the device token and staff session.
create function journal_write(p_event text, p_site smallint, p_data jsonb, p_approver bigint default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into journal (site_id, device_id, actor_staff_id, approver_staff_id, event, data, prev_hash, hash)
  values (p_site,
          nullif(current_setting('app.device_id', true), '')::uuid,
          nullif(current_setting('app.staff_id', true), '')::bigint,
          p_approver, p_event, p_data, '\x'::bytea, '\x'::bytea);
end $$;
revoke all on function journal_write(text, smallint, jsonb, bigint) from public;

-- The API may record only these events itself (sign-ins, enrolments, drawer). Sales, voids,
-- payments and price changes are journaled by triggers and cannot be written this way.
create function journal_app_event(p_event text, p_data jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_event not in ('auth.login', 'auth.logout', 'auth.pin_failed', 'auth.device_locked',
                     'device.enrolled', 'drawer.no_sale', 'approval.refused') then
    raise exception 'event % cannot be written by the API', p_event using errcode = 'insufficient_privilege';
  end if;
  perform journal_write(p_event, app_site(), p_data);
end $$;
revoke all on function journal_app_event(text, jsonb) from public;

-- Recomputes the whole chain. Returns the first broken sequence number, or null if intact.
create function journal_verify() returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  expected_prev bytea := digest('innventure-epos-genesis', 'sha256');
  h bytea;
begin
  for r in select * from journal order by seq loop
    if r.prev_hash <> expected_prev then return r.seq; end if;
    h := digest(r.prev_hash || convert_to(concat_ws('|',
          r.seq, to_char(r.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
          r.site_id, r.device_id, r.actor_staff_id, r.approver_staff_id,
          r.event, r.data::text), 'UTF8'), 'sha256');
    if h <> r.hash then return r.seq; end if;
    expected_prev := r.hash;
  end loop;
  return null;
end $$;
revoke all on function journal_verify() from public;

-- Who is acting, taken from the transaction settings the API sets after authenticating.
create function app_staff() returns bigint language sql stable as $$
  select nullif(current_setting('app.staff_id', true), '')::bigint
$$;
create function app_device() returns uuid language sql stable as $$
  select nullif(current_setting('app.device_id', true), '')::uuid
$$;

create function staff_can_approve(p_staff bigint, p_site smallint) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from staff_site ss join staff s on s.id = ss.staff_id
                  where ss.staff_id = p_staff and ss.site_id = p_site and s.active
                    and ss.role in ('supervisor', 'manager', 'admin'))
$$;

-- ---------------------------------------------------------------- orders

create table guest_order (
  id             uuid primary key default gen_random_uuid(),
  site_id        smallint not null references site,
  order_type     text not null check (order_type in ('table', 'bar', 'takeaway')),
  table_label    text check (table_label is null or length(table_label) between 1 and 20),
  status         text not null default 'open' check (status in ('open', 'closed')),
  opened_by      bigint not null references staff,
  opened_device  uuid   not null references device,
  opened_at      timestamptz not null default now(),
  closed_by      bigint references staff,
  closed_at      timestamptz
);

create table order_line (
  id                     uuid primary key default gen_random_uuid(),
  order_id               uuid not null references guest_order,
  site_id                smallint not null references site,
  idempotency_key        uuid not null,
  product_id             bigint not null references product,
  plu                    int  not null,
  name                   text not null,
  qty                    int  not null check (qty between 1 and 999),
  unit_price_pence       int  not null check (unit_price_pence >= 0),
  line_total_pence       int  generated always as (qty * unit_price_pence) stored,
  vat_code               text not null,
  vat_rate_bp            int  not null,
  service_charge_exempt  boolean not null,
  course                 text not null check (course in ('none', 'drinks', 'small', 'large', 'dessert')),
  note                   text check (note is null or length(note) <= 140),
  status                 text not null default 'active' check (status in ('active', 'voided')),
  added_by               bigint not null references staff,
  added_device           uuid   not null references device,
  added_at               timestamptz not null default now(),
  voided_by              bigint references staff,
  void_approved_by       bigint references staff,
  void_reason            text check (void_reason is null or length(void_reason) between 3 and 140),
  voided_at              timestamptz,
  unique (order_id, idempotency_key),
  check ((status = 'voided') = (voided_by is not null and void_reason is not null and voided_at is not null))
);

create table payment (
  id               uuid primary key default gen_random_uuid(),
  order_id         uuid not null references guest_order,
  site_id          smallint not null references site,
  idempotency_key  uuid not null,
  tender           text not null check (tender in ('cash', 'card')),
  amount_pence     int  not null check (amount_pence > 0),
  tendered_pence   int  not null,
  provider_ref     text check (provider_ref is null or length(provider_ref) <= 100),
  taken_by         bigint not null references staff,
  taken_device     uuid   not null references device,
  taken_at         timestamptz not null default now(),
  unique (order_id, idempotency_key),
  check (tendered_pence >= amount_pence),
  check (tender = 'cash' or (tendered_pence = amount_pence and provider_ref is not null))
);

-- One card payment can only ever settle one bill.
create unique index payment_provider_ref_once on payment (provider_ref) where provider_ref is not null;

create function order_due(p_order uuid) returns int language sql stable as $$
  select coalesce(sum(line_total_pence), 0)::int from order_line where order_id = p_order and status = 'active'
$$;
create function order_paid(p_order uuid) returns int language sql stable as $$
  select coalesce(sum(amount_pence), 0)::int from payment where order_id = p_order
$$;

-- Fill a new line from the product tables. Client-supplied price, name and VAT are overwritten.
create function order_line_before_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o guest_order%rowtype;
  p product%rowtype;
  sp site_product%rowtype;
  rate int;
  vcode text;
begin
  select * into o from guest_order where id = new.order_id for update;
  if not found then raise exception 'order not found' using errcode = 'foreign_key_violation'; end if;
  if o.status <> 'open' then raise exception 'order is closed' using errcode = 'check_violation'; end if;

  select * into p from product where id = new.product_id and active;
  if not found then raise exception 'product not available' using errcode = 'check_violation'; end if;
  select * into sp from site_product where site_id = o.site_id and product_id = p.id;
  if not found or not sp.available then
    raise exception 'product not sold at this site' using errcode = 'check_violation';
  end if;

  select vr.rate_bp, vc.code into rate, vcode
    from vat_rate vr join vat_code vc on vc.id = vr.vat_code_id
   where vr.vat_code_id = p.vat_code_id and vr.valid_from <= current_date
     and (vr.valid_to is null or vr.valid_to > current_date)
   order by vr.valid_from desc limit 1;
  if rate is null then raise exception 'no VAT rate in force for product' using errcode = 'check_violation'; end if;

  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.added_by := app_staff();
  new.added_device := app_device();
  new.site_id := o.site_id;
  new.plu := p.plu;
  new.name := coalesce(sp.name_override, p.name);
  new.unit_price_pence := coalesce(sp.price_pence, p.master_price_pence);
  new.vat_code := vcode;
  new.vat_rate_bp := rate;
  new.service_charge_exempt := p.service_charge_exempt;
  new.course := coalesce(new.course, p.default_course);
  new.status := 'active';
  new.added_at := now();
  new.voided_by := null; new.void_approved_by := null; new.void_reason := null; new.voided_at := null;
  return new;
end $$;
create trigger order_line_fill before insert on order_line
  for each row execute function order_line_before_insert();

-- A line can only ever go from active to voided, and nothing else about it can change.
create function order_line_before_update() returns trigger language plpgsql as $$
begin
  if old.status <> 'active' or new.status <> 'voided' then
    raise exception 'only an active line can be voided' using errcode = 'insufficient_privilege';
  end if;
  if (select status from guest_order where id = old.order_id) <> 'open' then
    raise exception 'order is closed' using errcode = 'check_violation';
  end if;
  if (new.id, new.order_id, new.site_id, new.product_id, new.plu, new.name, new.qty, new.unit_price_pence,
      new.vat_code, new.vat_rate_bp, new.course, new.note, new.added_by, new.added_device, new.added_at)
     is distinct from
     (old.id, old.order_id, old.site_id, old.product_id, old.plu, old.name, old.qty, old.unit_price_pence,
      old.vat_code, old.vat_rate_bp, old.course, old.note, old.added_by, old.added_device, old.added_at) then
    raise exception 'sale lines cannot be edited, only voided' using errcode = 'insufficient_privilege';
  end if;
  if app_staff() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.voided_by := app_staff();
  if new.void_approved_by is not null and new.void_approved_by = new.voided_by then
    raise exception 'a void cannot be approved by the person making it' using errcode = 'insufficient_privilege';
  end if;
  -- Team members need a supervisor or manager to approve; supervisors and above can void their own.
  if not staff_can_approve(coalesce(new.void_approved_by, new.voided_by), old.site_id) then
    raise exception 'void needs approval from a supervisor or manager' using errcode = 'insufficient_privilege';
  end if;
  new.voided_at := now();
  return new;
end $$;
create trigger order_line_guard before update on order_line
  for each row execute function order_line_before_update();

create function payment_before_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o guest_order%rowtype;
  remaining int;
begin
  select * into o from guest_order where id = new.order_id for update;
  if not found then raise exception 'order not found' using errcode = 'foreign_key_violation'; end if;
  if o.status <> 'open' then raise exception 'order is closed' using errcode = 'check_violation'; end if;
  remaining := order_due(o.id) - order_paid(o.id);
  if new.amount_pence > remaining then
    raise exception 'payment is more than the amount due' using errcode = 'check_violation';
  end if;
  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.taken_by := app_staff();
  new.taken_device := app_device();
  new.site_id := o.site_id;
  new.taken_at := now();
  return new;
end $$;
create trigger payment_check before insert on payment
  for each row execute function payment_before_insert();

create function guest_order_before_insert() returns trigger language plpgsql as $$
begin
  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.opened_by := app_staff();
  new.opened_device := app_device();
  new.opened_at := now();
  new.status := 'open';
  new.closed_by := null;
  new.closed_at := null;
  return new;
end $$;
create trigger guest_order_open before insert on guest_order
  for each row execute function guest_order_before_insert();

create function guest_order_before_update() returns trigger language plpgsql as $$
begin
  if old.status <> 'open' then
    raise exception 'a closed order cannot be changed' using errcode = 'insufficient_privilege';
  end if;
  if (new.id, new.site_id, new.order_type, new.table_label, new.opened_by, new.opened_device, new.opened_at)
     is distinct from
     (old.id, old.site_id, old.order_type, old.table_label, old.opened_by, old.opened_device, old.opened_at) then
    raise exception 'order details cannot be edited' using errcode = 'insufficient_privilege';
  end if;
  if new.status = 'closed' then
    if order_paid(old.id) <> order_due(old.id) then
      raise exception 'order cannot close until it is fully paid' using errcode = 'check_violation';
    end if;
    new.closed_at := now();
    new.closed_by := app_staff();
  end if;
  return new;
end $$;
create trigger guest_order_guard before update on guest_order
  for each row execute function guest_order_before_update();

create trigger order_no_delete      before delete on guest_order for each row execute function forbid_change();
create trigger line_no_delete       before delete on order_line  for each row execute function forbid_change();
create trigger payment_no_update    before update or delete on payment for each row execute function forbid_change();
create trigger order_no_truncate    before truncate on guest_order for each statement execute function forbid_change();
create trigger line_no_truncate     before truncate on order_line  for each statement execute function forbid_change();
create trigger payment_no_truncate  before truncate on payment     for each statement execute function forbid_change();

-- ---------------------------------------------------------------- journal triggers

create function journal_order() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('order.open', new.site_id,
      jsonb_build_object('order', new.id, 'type', new.order_type, 'table', new.table_label));
  elsif new.status = 'closed' and old.status = 'open' then
    perform journal_write('order.close', new.site_id,
      jsonb_build_object('order', new.id, 'total', order_due(new.id), 'paid', order_paid(new.id)));
  end if;
  return null;
end $$;
create trigger journal_order after insert or update on guest_order
  for each row execute function journal_order();

create function journal_line() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('line.add', new.site_id, jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'name', new.name, 'qty', new.qty,
      'unit', new.unit_price_pence, 'total', new.line_total_pence, 'vat', new.vat_rate_bp, 'note', new.note));
  elsif new.status = 'voided' and old.status = 'active' then
    perform journal_write('line.void', new.site_id, jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'qty', new.qty,
      'total', new.line_total_pence, 'reason', new.void_reason, 'voided_by', new.voided_by),
      new.void_approved_by);
  end if;
  return null;
end $$;
create trigger journal_line after insert or update on order_line
  for each row execute function journal_line();

create function journal_payment() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('payment.take', new.site_id, jsonb_build_object(
    'order', new.order_id, 'payment', new.id, 'tender', new.tender, 'amount', new.amount_pence,
    'tendered', new.tendered_pence, 'ref', new.provider_ref));
  return null;
end $$;
create trigger journal_payment after insert on payment
  for each row execute function journal_payment();

create function journal_price() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'product' then
    if tg_op = 'INSERT' or old.master_price_pence is distinct from new.master_price_pence
       or old.name is distinct from new.name or old.vat_code_id is distinct from new.vat_code_id then
      perform journal_write('product.change', null, jsonb_build_object(
        'plu', new.plu, 'name', new.name, 'price', new.master_price_pence, 'vat_code', new.vat_code_id,
        'old_price', case when tg_op = 'UPDATE' then old.master_price_pence end));
    end if;
  else
    perform journal_write('site_product.change', new.site_id, jsonb_build_object(
      'product', new.product_id, 'name', new.name_override, 'price', new.price_pence,
      'available', new.available,
      'old_price', case when tg_op = 'UPDATE' then old.price_pence end));
  end if;
  return null;
end $$;
create trigger journal_product after insert or update on product
  for each row execute function journal_price();
create trigger journal_site_product after insert or update on site_product
  for each row execute function journal_price();

-- ---------------------------------------------------------------- row-level security

create function app_site() returns smallint language sql stable as $$
  select nullif(current_setting('app.site_id', true), '')::smallint
$$;

alter table guest_order enable row level security;
alter table order_line  enable row level security;
alter table payment     enable row level security;
alter table journal     enable row level security;

create policy site_only on guest_order to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy site_only on order_line  to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy site_only on payment     to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy site_only on journal     to epos_app using (site_id = app_site());

-- ---------------------------------------------------------------- grants for the API role

revoke all on all tables in schema public from epos_app;
revoke create on schema public from public;
grant usage on schema public to epos_app;

grant select on site, vat_code, vat_rate, product, site_product, staff, staff_site to epos_app;
grant select, insert on guest_order, order_line, payment to epos_app;
grant select on journal to epos_app;
grant select on device to epos_app;
grant update (status, closed_by) on guest_order to epos_app;
grant update (status, voided_by, void_approved_by, void_reason) on order_line to epos_app;
grant update (enrol_code_hash, enrol_expires_at, token_hash, enrolled_at, failed_pins, pin_locked_until)
  on device to epos_app;
grant execute on function journal_app_event(text, jsonb) to epos_app;
grant execute on function journal_verify() to epos_app;
grant execute on function order_due(uuid), order_paid(uuid), app_site(), app_staff(), app_device() to epos_app;
