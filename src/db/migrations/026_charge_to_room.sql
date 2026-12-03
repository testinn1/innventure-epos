-- Charging a bill to a hotel room, signed by the guest.
--
--  * A table or bar bill can be settled by "charge to room": the sale stays on that bill (its
--    items, service charge, VAT, IndiCater, Workforce), and the room bill takes the amount as a
--    room charge to be paid at check-out. Service charge is on the food and drink, never the room.
--  * The guest signs on the till; a room charge cannot be made without a signature. The room
--    must have a card hold, or a manager allows it.
--  * Room charges are not sales on the room bill (no VAT, no service, not sent anywhere twice);
--    the room bill's total includes them so check-out collects them.
--  * A bill charged to a room cannot be refunded or reopened on the till; it is put right on the
--    room bill.

alter table payment drop constraint payment_tender_check;
alter table payment add constraint payment_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid', 'elsewhere', 'room'));
alter table refund drop constraint refund_tender_check;
alter table refund add constraint refund_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid', 'elsewhere', 'room'));

create table room_charge (
  id             uuid primary key,
  from_order_id  uuid not null references guest_order,
  room_order_id  uuid not null references guest_order,
  site_id        smallint not null references site,
  amount_pence   int not null check (amount_pence > 0),
  signature      text not null check (signature ~ '^data:image/png;base64,[A-Za-z0-9+/=]+$' and length(signature) between 200 and 200000),
  guest          text not null,
  staff_id       bigint not null references staff,
  approved_by    bigint references staff,
  created_at     timestamptz not null default now()
);
create index room_charge_room on room_charge (room_order_id);
create index room_charge_from on room_charge (from_order_id);

create function room_charge_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  f guest_order%rowtype;
  r guest_order%rowtype;
begin
  if app_staff() is null or app_device() is null then raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege'; end if;
  select * into f from guest_order where id = new.from_order_id for update;
  select * into r from guest_order where id = new.room_order_id for update;
  if f.id is null or f.site_id <> app_site() or f.status <> 'open' then raise exception 'that bill is not open' using errcode = 'check_violation'; end if;
  if f.order_type = 'room' then raise exception 'a room bill cannot be charged to a room' using errcode = 'check_violation'; end if;
  if f.training then raise exception 'training bills take cash only' using errcode = 'check_violation'; end if;
  if r.id is null or r.site_id <> f.site_id or r.status <> 'open' or r.order_type <> 'room' then
    raise exception 'choose a room that is checked in' using errcode = 'check_violation';
  end if;
  if new.amount_pence > order_due(f.id) - order_paid(f.id) then raise exception 'that is more than is owed' using errcode = 'check_violation'; end if;
  if new.approved_by is null and not exists (select 1 from card_hold h where h.order_id = r.id and h.status = 'held') then
    raise exception 'that room has no card held: a manager must allow charging it' using errcode = 'insufficient_privilege';
  end if;
  if new.approved_by is not null and (new.approved_by = app_staff() or not staff_is_manager(new.approved_by, f.site_id)) then
    raise exception 'that person cannot allow this' using errcode = 'insufficient_privilege';
  end if;
  new.site_id := f.site_id; new.staff_id := app_staff(); new.guest := r.room_guest; new.created_at := now();
  return new;
end $$;
create trigger room_charge_guard before insert on room_charge for each row execute function room_charge_before();
create trigger room_charge_no_change before update or delete on room_charge for each row execute function forbid_change();
alter table room_charge enable row level security;
create policy site_only on room_charge to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on room_charge to epos_app using (app_admin() is not null);
grant select, insert on room_charge to epos_app;

create function journal_room_charge() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('order.charged_to_room', new.site_id, jsonb_build_object(
    'charge', new.id, 'from', new.from_order_id, 'room_order', new.room_order_id, 'amount', new.amount_pence, 'guest', new.guest,
    'signed', true), new.approved_by);
  return null;
end $$;
create trigger room_charge_journal after insert on room_charge for each row execute function journal_room_charge();

-- The payment on the bill charged to the room must match its signed room charge, once.
create function payment_room_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.tender = 'room' and not exists (
       select 1 from room_charge rc where rc.id::text = new.provider_ref and rc.from_order_id = new.order_id and rc.amount_pence = new.amount_pence) then
    raise exception 'charge to room needs the guest''s signed room charge' using errcode = 'insufficient_privilege';
  end if;
  if new.tender = 'room' and new.tendered_pence <> new.amount_pence then
    raise exception 'charge to room is for the exact amount' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger payment_zz_room before insert on payment for each row execute function payment_room_check();
create unique index payment_room_ref_once on payment (provider_ref) where tender = 'room';

-- What a bill comes to as sales (items, discounts, service), and what is owed on it (sales
-- plus anything charged to it as a room).
create function order_sales_due(p_order uuid) returns int language sql stable security definer set search_path = public, pg_temp as $$
  select order_lines_total(p_order) - order_discount_total(p_order) + order_service(p_order)
$$;
create or replace function order_due(p_order uuid) returns int language sql stable security definer set search_path = public, pg_temp as $$
  select order_sales_due(p_order) + coalesce((select sum(amount_pence) from room_charge where room_order_id = p_order), 0)::int
$$;
grant execute on function order_sales_due(uuid) to epos_app;

-- Charged to a room: put right on the room bill, not refunded or reopened here.
create function refund_room_block() returns trigger language plpgsql as $$
begin
  if (select tender from payment where id = new.payment_id) = 'room' then
    raise exception 'that was charged to a room: adjust the room bill instead' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger refund_a_room before insert on refund for each row execute function refund_room_block();

create function reopen_room_block() returns trigger language plpgsql as $$
begin
  if old.status = 'closed' and new.status = 'open' and exists (select 1 from payment where order_id = old.id and tender = 'room') then
    raise exception 'that bill was charged to a room: adjust the room bill instead' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger guest_order_room_reopen before update on guest_order for each row execute function reopen_room_block();

-- X and Z: sales once (on the bill charged to the room), and room charges shown apart.
create or replace function trading_totals(p_site smallint, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (
    select id from guest_order where site_id = p_site and status = 'closed' and not training and closed_at > p_from and closed_at <= p_to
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
    'total_pence', (select coalesce(sum(order_sales_due(id)), 0) from o),
    -- Bills charged to rooms: paid for when the guest checks out, so not money yet.
    'charged_to_rooms_pence', (select coalesce(sum(amount_pence), 0) from pay where tender = 'room'),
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
    'weighed', (select jsonb_build_object('lines', count(*), 'typed', count(*) filter (where weight_source = 'typed'),
                                         'grams', coalesce(sum(weight_g), 0), 'pence', coalesce(sum(net), 0))
                  from l where weight_g is not null),
    'voids', (select jsonb_build_object('count', count(*), 'pence', coalesce(sum(line_total_pence), 0))
                from order_line where site_id = p_site and status = 'voided' and voided_at > p_from and voided_at <= p_to
                 and not exists (select 1 from guest_order g where g.id = order_line.order_id and g.training)),
    'service_removed', (select count(*) from journal where site_id = p_site and event = 'order.service_removed' and at > p_from and at <= p_to),
    'no_sales', (select count(*) from journal where site_id = p_site and event = 'drawer.no_sale' and at > p_from and at <= p_to),
    'reopened', (select count(*) from journal where site_id = p_site and event = 'order.reopened' and at > p_from and at <= p_to),
    'refusals', (select count(*) from refusal where site_id = p_site and at > p_from and at <= p_to),
    'licence_overrides', (select count(*) from journal where site_id = p_site and event = 'alcohol.licence_override' and at > p_from and at <= p_to),
    'open_bills', (select count(*) from guest_order where site_id = p_site and status = 'open' and not training)
  )
$$;
