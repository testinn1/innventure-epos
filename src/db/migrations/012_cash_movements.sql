-- Cash float, cash lifts and paid outs.
--
--  * Float: cash put in the drawer at the start of trading (and any top-ups).
--  * Lift: cash taken out to the safe during trading. Never more than should be in the drawer.
--  * Paid out: cash spent from the drawer (e.g. milk from the shop), with what it was for.
-- Each needs a supervisor or manager (themselves or by PIN), cannot be edited or deleted,
-- is journaled, and feeds the cash expected on the X and Z reads:
--   float + cash sales - cash refunds - lifts - paid outs.

create table cash_movement (
  id           uuid primary key default gen_random_uuid(),
  site_id      smallint not null references site,
  kind         text not null check (kind in ('float', 'lift', 'paid_out')),
  amount_pence int not null check (amount_pence between 1 and 1000000),
  reason       text check (reason is null or length(reason) between 2 and 120),
  staff_id     bigint not null references staff,
  approved_by  bigint references staff,
  device_id    uuid not null references device,
  at           timestamptz not null default now(),
  check (kind <> 'paid_out' or reason is not null)
);
create index cash_movement_site_at on cash_movement (site_id, at);

create function cash_movement_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  in_drawer int;
begin
  if app_staff() is null or app_device() is null or app_site() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  if new.approved_by = app_staff() then new.approved_by := null; end if;
  if not staff_can_approve(coalesce(new.approved_by, app_staff()), app_site()) then
    raise exception 'cash in or out of the drawer needs a supervisor or manager' using errcode = 'insufficient_privilege';
  end if;
  new.site_id := app_site();
  new.staff_id := app_staff();
  new.device_id := app_device();
  new.at := now();
  if new.kind in ('lift', 'paid_out') then
    perform pg_advisory_xact_lock(7304, new.site_id);
    in_drawer := (trading_totals(new.site_id, period_start(new.site_id), now())->>'cash_pence')::int;
    if new.amount_pence > in_drawer then
      raise exception 'only % should be in the drawer', to_char(greatest(in_drawer, 0) / 100.0, 'FM£999990.00')
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
create trigger cash_movement_guard before insert on cash_movement for each row execute function cash_movement_before();
create trigger cash_movement_no_change before update or delete on cash_movement for each row execute function forbid_change();

create function journal_cash_movement() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('cash.' || new.kind, new.site_id,
    jsonb_build_object('movement', new.id, 'amount', new.amount_pence, 'reason', new.reason), new.approved_by);
  return null;
end $$;
create trigger cash_movement_journal after insert on cash_movement for each row execute function journal_cash_movement();

alter table cash_movement enable row level security;
create policy site_only on cash_movement to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on cash_movement to epos_app using (app_admin() is not null);
grant select on cash_movement to epos_app;
grant insert (kind, amount_pence, reason, approved_by, site_id, staff_id, device_id) on cash_movement to epos_app;

-- ---------------------------------------------------------------- X and Z reads: cash expected includes float, lifts and paid outs

create or replace function trading_totals(p_site smallint, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (
    select id from guest_order where site_id = p_site and status = 'closed' and closed_at > p_from and closed_at <= p_to
  ), amt as (
    select x.* from o, lateral order_line_amounts(o.id) x
  ), l as (
    select ol.*, coalesce(p.category, 'Other') as category, amt.net, amt.discount
      from order_line ol join amt on amt.line_id = ol.id join product p on p.id = ol.product_id
  ), pay as (
    select * from payment where order_id in (select id from o)
  ), rf as (
    select * from refund where site_id = p_site and status = 'done' and done_at > p_from and done_at <= p_to
  ), dc as (
    select d.* from order_discount d where d.order_id in (select id from o) and d.removed_at is null
  ), cm as (
    select * from cash_movement where site_id = p_site and at > p_from and at <= p_to
  ), cash as (
    select (select coalesce(sum(amount_pence), 0) from pay where tender = 'cash')
           - (select coalesce(sum(amount_pence), 0) from rf where tender = 'cash') as sales,
           (select coalesce(sum(amount_pence), 0) from cm where kind = 'float') as float,
           (select coalesce(sum(amount_pence), 0) from cm where kind = 'lift') as lifts,
           (select coalesce(sum(amount_pence), 0) from cm where kind = 'paid_out') as paid_outs
  )
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'bills', (select count(*) from o),
    'items_pence', (select coalesce(sum(line_total_pence), 0) from l),
    'discounts_pence', (select coalesce(sum(discount), 0) from l),
    'discounts', (select coalesce(jsonb_agg(x order by x->>'name'), '[]') from (
        select jsonb_build_object('name', name, 'count', count(*)) as x from dc group by name) d),
    'service_pence', (select coalesce(sum(order_service(id)), 0) from o),
    'total_pence', (select coalesce(sum(order_due(id)), 0) from o),
    'by_course', (select coalesce(jsonb_agg(x order by x->>'course'), '[]') from (
        select jsonb_build_object('course', course, 'qty', sum(qty), 'pence', sum(net)) as x
          from l group by course) c),
    'by_category', (select coalesce(jsonb_agg(x order by (x->>'pence')::int desc), '[]') from (
        select jsonb_build_object('category', category, 'qty', sum(qty), 'pence', sum(net)) as x
          from l group by category) c),
    'vat', (select coalesce(jsonb_agg(x order by (x->>'rate_bp')::int desc), '[]') from (
        select jsonb_build_object('code', vat_code, 'rate_bp', vat_rate_bp, 'gross_pence', g,
               'vat_pence', round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int,
               'net_pence', g - round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int) as x
          from (select vat_code, vat_rate_bp, sum(net) as g from l group by vat_code, vat_rate_bp) v) vv),
    'payments', (select coalesce(jsonb_agg(x order by x->>'tender'), '[]') from (
        select jsonb_build_object('tender', tender, 'count', count(*), 'pence', sum(amount_pence)) as x
          from pay group by tender) p),
    'gratuity_pence', (select coalesce(sum(gratuity_pence), 0) from pay),
    'refunds', (select coalesce(jsonb_agg(x order by x->>'tender'), '[]') from (
        select jsonb_build_object('tender', tender, 'count', count(*), 'pence', sum(amount_pence)) as x
          from rf group by tender) r),
    'refunds_pence', (select coalesce(sum(amount_pence), 0) from rf),
    'cash_sales_pence', (select sales from cash),
    'float_pence', (select float from cash),
    'lifts_pence', (select lifts from cash),
    'lifts_count', (select count(*) from cm where kind = 'lift'),
    'paid_outs_pence', (select paid_outs from cash),
    'paid_outs', (select coalesce(jsonb_agg(jsonb_build_object('reason', reason, 'pence', amount_pence) order by at), '[]')
                    from cm where kind = 'paid_out'),
    -- What should be in the drawer now; the Z read's cash count is checked against this.
    'cash_pence', (select float + sales - lifts - paid_outs from cash),
    'voids', (select jsonb_build_object('count', count(*), 'pence', coalesce(sum(line_total_pence), 0))
                from order_line where site_id = p_site and status = 'voided' and voided_at > p_from and voided_at <= p_to),
    'service_removed', (select count(*) from journal where site_id = p_site and event = 'order.service_removed' and at > p_from and at <= p_to),
    'no_sales', (select count(*) from journal where site_id = p_site and event = 'drawer.no_sale' and at > p_from and at <= p_to),
    'open_bills', (select count(*) from guest_order where site_id = p_site and status = 'open')
  )
$$;
revoke all on function trading_totals(smallint, timestamptz, timestamptz) from public;

-- Before a site's first Z read, trading starts at its first bill or its first float, whichever came first.
create or replace function period_start(p_site smallint) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select max(to_at) from z_report where site_id = p_site),
                  least((select min(opened_at) from guest_order where site_id = p_site),
                        (select min(at) from cash_movement where site_id = p_site)) - interval '1 second',
                  now())
$$;

-- The running cash figures for the till's Cash screen (supervisors and managers).
create function cash_position() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare t jsonb;
begin
  if app_site() is null or not staff_can_approve(app_staff(), app_site()) then
    raise exception 'cash figures are for supervisors and managers' using errcode = 'insufficient_privilege';
  end if;
  t := trading_totals(app_site(), period_start(app_site()), now());
  return jsonb_build_object('in_drawer_pence', t->'cash_pence', 'float_pence', t->'float_pence', 'cash_sales_pence', t->'cash_sales_pence',
                            'lifts_pence', t->'lifts_pence', 'paid_outs_pence', t->'paid_outs_pence', 'period_start', period_start(app_site()));
end $$;
revoke all on function cash_position() from public;
grant execute on function cash_position() to epos_app;
