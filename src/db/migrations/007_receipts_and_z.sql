-- Receipts and end-of-day reads.
--
--  * Each site carries the details a VAT receipt needs, set by Home Office managers.
--  * A till can be pointed at a receipt printer.
--  * X and Z reads are worked out by the database from the bills themselves, so the figures
--    cannot be typed in or adjusted. A Z read closes the trading period: it is numbered per
--    site, can never be edited or deleted, needs a manager, needs every bill closed, and
--    records the cash counted against the cash taken, with a reason for any difference.

-- ---------------------------------------------------------------- receipt details

alter table site
  add column legal_name text check (legal_name is null or length(legal_name) <= 80),
  add column address text check (address is null or length(address) <= 200),
  add column phone text check (phone is null or length(phone) <= 30),
  add column vat_number text check (vat_number is null or vat_number ~ '^(GB)?\d{9}(\d{3})?$'),
  add column receipt_footer text check (receipt_footer is null or length(receipt_footer) <= 200);

create trigger site_admin before update on site for each row execute function require_admin();

create function journal_site() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('site.changed', new.id, jsonb_build_object(
    'legal_name', new.legal_name, 'address', new.address, 'vat_number', new.vat_number,
    'service_charge_bp', new.service_charge_bp, 'old_service_charge_bp', old.service_charge_bp));
  return null;
end $$;
create trigger journal_site after update on site for each row execute function journal_site();

alter table device add column receipt_printer_id uuid references printer;

create or replace function device_admin_update() returns trigger language plpgsql as $$
begin
  if (new.name, new.site_id, new.kind, new.station, new.revoked_at, new.receipt_printer_id)
     is distinct from (old.name, old.site_id, old.kind, old.station, old.revoked_at, old.receipt_printer_id)
     and current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------- totals

-- Everything about the bills closed at a site in (p_from, p_to]. Prices include VAT; VAT is
-- worked out per rate on the total at that rate. Service charge is discretionary and
-- outside the scope of VAT.
create function trading_totals(p_site smallint, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (
    select id from guest_order where site_id = p_site and status = 'closed' and closed_at > p_from and closed_at <= p_to
  ), l as (
    select ol.*, coalesce(p.category, 'Other') as category
      from order_line ol join product p on p.id = ol.product_id
     where ol.order_id in (select id from o) and ol.status = 'active'
  ), pay as (
    select * from payment where order_id in (select id from o)
  )
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'bills', (select count(*) from o),
    'items_pence', (select coalesce(sum(line_total_pence), 0) from l),
    'service_pence', (select coalesce(sum(order_service(id)), 0) from o),
    'total_pence', (select coalesce(sum(order_due(id)), 0) from o),
    'by_course', (select coalesce(jsonb_agg(x order by x->>'course'), '[]') from (
        select jsonb_build_object('course', course, 'qty', sum(qty), 'pence', sum(line_total_pence)) as x
          from l group by course) c),
    'by_category', (select coalesce(jsonb_agg(x order by (x->>'pence')::int desc), '[]') from (
        select jsonb_build_object('category', category, 'qty', sum(qty), 'pence', sum(line_total_pence)) as x
          from l group by category) c),
    'vat', (select coalesce(jsonb_agg(x order by (x->>'rate_bp')::int desc), '[]') from (
        select jsonb_build_object('code', vat_code, 'rate_bp', vat_rate_bp, 'gross_pence', g,
               'vat_pence', round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int,
               'net_pence', g - round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int) as x
          from (select vat_code, vat_rate_bp, sum(line_total_pence) as g from l group by vat_code, vat_rate_bp) v) vv),
    'payments', (select coalesce(jsonb_agg(x order by x->>'tender'), '[]') from (
        select jsonb_build_object('tender', tender, 'count', count(*), 'pence', sum(amount_pence)) as x
          from pay group by tender) p),
    'cash_pence', (select coalesce(sum(amount_pence), 0) from pay where tender = 'cash'),
    'voids', (select jsonb_build_object('count', count(*), 'pence', coalesce(sum(line_total_pence), 0))
                from order_line where site_id = p_site and status = 'voided' and voided_at > p_from and voided_at <= p_to),
    'service_removed', (select count(*) from journal where site_id = p_site and event = 'order.service_removed' and at > p_from and at <= p_to),
    'no_sales', (select count(*) from journal where site_id = p_site and event = 'drawer.no_sale' and at > p_from and at <= p_to),
    'open_bills', (select count(*) from guest_order where site_id = p_site and status = 'open')
  )
$$;

-- ---------------------------------------------------------------- Z reads

create table z_report (
  id              bigint generated always as identity primary key,
  site_id         smallint not null references site,
  number          int not null,
  from_at         timestamptz not null,
  to_at           timestamptz not null,
  totals          jsonb not null,
  cash_expected   int not null,
  cash_counted    int not null check (cash_counted between 0 and 100000000),
  variance        int not null,
  variance_reason text check (variance_reason is null or length(variance_reason) between 3 and 200),
  made_by         bigint not null references staff,
  made_on         uuid not null references device,
  created_at      timestamptz not null default now(),
  unique (site_id, number)
);
create trigger z_no_change   before update or delete on z_report for each row execute function forbid_change();
create trigger z_no_truncate before truncate on z_report for each statement execute function forbid_change();
alter table z_report enable row level security;
create policy site_only on z_report to epos_app using (site_id = app_site());
create policy admin_read on z_report to epos_app using (app_admin() is not null);

create function staff_is_manager(p_staff bigint, p_site smallint) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from staff_site ss join staff s on s.id = ss.staff_id
                  where ss.staff_id = p_staff and ss.site_id = p_site and s.active and ss.role in ('manager', 'admin'))
$$;

-- The current trading period starts at the last Z read, or before the site's first bill.
create function period_start(p_site smallint) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select max(to_at) from z_report where site_id = p_site),
                  (select min(opened_at) - interval '1 second' from guest_order where site_id = p_site),
                  now())
$$;

-- The figures for the current period so far (an X read). Changes nothing.
create function x_read() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare since timestamptz;
begin
  if app_site() is null or not staff_can_approve(app_staff(), app_site()) then
    raise exception 'X reads need a supervisor or manager' using errcode = 'insufficient_privilege';
  end if;
  since := period_start(app_site());
  return trading_totals(app_site(), since, now());
end $$;

-- Closes the trading period. The only way a Z read is ever made.
create function make_z_report(p_counted int, p_reason text) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s smallint := app_site();
  since timestamptz;
  t jsonb;
  expected int;
  n int;
  new_id bigint;
begin
  if s is null or app_staff() is null or app_device() is null or not staff_is_manager(app_staff(), s) then
    raise exception 'only a manager can do a Z read' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(7303, s);
  if exists (select 1 from guest_order where site_id = s and status = 'open') then
    raise exception 'close or pay every open bill before the Z read' using errcode = 'check_violation';
  end if;
  since := period_start(s);
  select coalesce(max(number), 0) + 1 into n from z_report where site_id = s;
  t := trading_totals(s, since, now());
  expected := (t->>'cash_pence')::int;
  if p_counted <> expected and (p_reason is null or length(trim(p_reason)) < 3) then
    raise exception 'The cash is % different: give a reason', to_char(abs(p_counted - expected) / 100.0, 'FM£999990.00')
      using errcode = 'check_violation';
  end if;
  insert into z_report (site_id, number, from_at, to_at, totals, cash_expected, cash_counted, variance, variance_reason, made_by, made_on)
  values (s, n, since, now(), t, expected, p_counted, p_counted - expected, nullif(trim(p_reason), ''), app_staff(), app_device())
  returning id into new_id;
  perform journal_write('z.report', s, jsonb_build_object('z', new_id, 'number', n, 'total', t->'total_pence',
    'cash_expected', expected, 'cash_counted', p_counted, 'variance', p_counted - expected, 'reason', nullif(trim(p_reason), '')));
  return new_id;
end $$;

revoke all on function trading_totals(smallint, timestamptz, timestamptz), x_read(), make_z_report(int, text) from public;
grant execute on function x_read(), make_z_report(int, text) to epos_app;
grant select on z_report to epos_app;
grant update (legal_name, address, phone, vat_number, receipt_footer, service_charge_bp) on site to epos_app;
grant update (receipt_printer_id) on device to epos_app;

alter table print_job drop constraint print_job_kind_check;
alter table print_job add constraint print_job_kind_check check (kind in ('send', 'away', 'void', 'test', 'receipt', 'report'));
