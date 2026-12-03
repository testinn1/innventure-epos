-- Accommodation on the till, and other items whose price is typed in.
--
--  * A product can be "price typed on the till" (open price): staff type the amount, up to a
--    limit a manager sets on the product, and must give a reference (e.g. the eviivo booking
--    number or room). One at a time. Every one is journaled, so the till's accommodation
--    takings can be checked against eviivo.
--  * Accommodation products are marked as such: they carry no service charge, are left out
--    of the Workforce sales figures, and are the only thing that can be "paid elsewhere".
--  * "Paid elsewhere" is a way of paying for stays already paid to Booking.com, Expedia, eviivo
--    online, or by bank transfer. The sale still goes to IndiCater and the reports, but no
--    money goes in the till. It needs a supervisor or manager, a reference, can only cover the
--    accommodation on that bill, and cannot be refunded on the till (that happens where it was paid).

alter table product add column open_price boolean not null default false;
alter table product add column open_price_max_pence int check (open_price_max_pence is null or open_price_max_pence between 1 and 1000000);
alter table product add column accommodation boolean not null default false;
alter table product add constraint open_price_has_limit check (not open_price or open_price_max_pence is not null);
grant insert (open_price, open_price_max_pence, accommodation), update (open_price, open_price_max_pence, accommodation) on product to epos_app;

create function journal_product_open() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('product.open_price', null, jsonb_build_object('admin', app_admin(), 'plu', new.plu,
    'open_price', new.open_price, 'max', new.open_price_max_pence, 'accommodation', new.accommodation,
    'old_open_price', old.open_price, 'old_max', old.open_price_max_pence, 'old_accommodation', old.accommodation));
  return null;
end $$;
create trigger journal_product_open after update of open_price, open_price_max_pence, accommodation on product
  for each row when ((new.open_price, new.open_price_max_pence, new.accommodation) is distinct from (old.open_price, old.open_price_max_pence, old.accommodation))
  execute function journal_product_open();

-- ---------------------------------------------------------------- typed prices

alter table order_line add column typed_price_pence int check (typed_price_pence is null or typed_price_pence between 1 and 1000000);
grant insert (typed_price_pence) on order_line to epos_app;

-- Runs after order_line_fill and order_line_fill_mods (name order), before stock, VAT and weight.
create function order_line_open_price() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p product%rowtype;
begin
  select * into p from product where id = new.product_id;
  if p.open_price then
    if new.typed_price_pence is null then
      raise exception 'type the price for %', new.name using errcode = 'check_violation';
    end if;
    if new.typed_price_pence > p.open_price_max_pence then
      raise exception '% can be at most £%', new.name, to_char(p.open_price_max_pence / 100.0, 'FM999990.00') using errcode = 'check_violation';
    end if;
    if new.note is null or length(trim(new.note)) < 3 then
      raise exception 'give a reference for % (booking number or room)', new.name using errcode = 'check_violation';
    end if;
    if new.qty <> 1 then raise exception 'typed-price items are added one at a time' using errcode = 'check_violation'; end if;
    if cardinality(new.modifier_ids) > 0 then raise exception 'typed-price items cannot have options' using errcode = 'check_violation'; end if;
    new.unit_price_pence := new.typed_price_pence;
  elsif new.typed_price_pence is not null then
    raise exception 'the price of % is set in the back office', new.name using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger order_line_fill_open before insert on order_line for each row execute function order_line_open_price();

create function journal_open_price() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('line.typed_price', new.site_id, jsonb_build_object(
    'order', new.order_id, 'line', new.id, 'plu', new.plu, 'name', new.name, 'pence', new.typed_price_pence, 'reference', new.note));
  return null;
end $$;
create trigger order_line_typed_journal after insert on order_line for each row
  when (new.typed_price_pence is not null) execute function journal_open_price();

-- ---------------------------------------------------------------- paid elsewhere

alter table payment drop constraint payment_tender_check;
alter table payment add constraint payment_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid', 'elsewhere'));
alter table payment add column paid_via text check (paid_via is null or paid_via in ('booking_com', 'expedia', 'eviivo', 'bank_transfer', 'other'));
alter table payment add column approved_by bigint references staff;
alter table payment add constraint elsewhere_has_details check (tender <> 'elsewhere' or (paid_via is not null and provider_ref is not null));
alter table refund drop constraint refund_tender_check;
alter table refund add constraint refund_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid', 'elsewhere'));

-- What on this bill can be paid elsewhere: its accommodation, after discounts, less what has been.
create function order_elsewhere_left(p_order uuid) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select (coalesce((select sum(a.net) from order_line_amounts(p_order) a
                      join order_line l on l.id = a.line_id join product p on p.id = l.product_id
                     where p.accommodation and l.status = 'active'), 0)
        - coalesce((select sum(amount_pence) from payment where order_id = p_order and tender = 'elsewhere'), 0))::int
$$;
grant execute on function order_elsewhere_left(uuid) to epos_app;

create function payment_elsewhere_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.tender = 'elsewhere' then
    if new.approved_by is null and staff_role_rank(app_staff(), new.site_id) < 2 then
      raise exception 'paid elsewhere needs a supervisor or manager' using errcode = 'insufficient_privilege';
    end if;
    if new.approved_by is not null and (new.approved_by = app_staff() or staff_role_rank(new.approved_by, new.site_id) < 2) then
      raise exception 'that person cannot approve this' using errcode = 'insufficient_privilege';
    end if;
    if length(trim(new.provider_ref)) < 3 then
      raise exception 'give the booking reference' using errcode = 'check_violation';
    end if;
    if new.amount_pence > order_elsewhere_left(new.order_id) then
      raise exception 'paid elsewhere can only cover the accommodation on this bill' using errcode = 'check_violation';
    end if;
    if new.tendered_pence <> new.amount_pence then
      raise exception 'paid elsewhere is for the exact amount' using errcode = 'check_violation';
    end if;
  elsif new.paid_via is not null or new.approved_by is not null then
    raise exception 'only paid elsewhere has these details' using errcode = 'check_violation';
  end if;
  return new;
end $$;
-- After payment_check (which fills the site), in name order.
create trigger payment_zz_elsewhere before insert on payment for each row execute function payment_elsewhere_check();

create function refund_elsewhere_block() returns trigger language plpgsql as $$
begin
  if (select tender from payment where id = new.payment_id) = 'elsewhere' then
    raise exception 'that was paid elsewhere: refund it where it was paid (e.g. Booking.com or eviivo)' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger refund_a_elsewhere before insert on refund for each row execute function refund_elsewhere_block();

create function journal_elsewhere() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('payment.elsewhere', new.site_id, jsonb_build_object(
    'order', new.order_id, 'payment', new.id, 'amount', new.amount_pence, 'via', new.paid_via, 'reference', new.provider_ref),
    new.approved_by);
  return null;
end $$;
create trigger payment_elsewhere_journal after insert on payment for each row
  when (new.tender = 'elsewhere') execute function journal_elsewhere();

-- ---------------------------------------------------------------- Workforce: rooms are not F&B demand

create or replace function workforce_demand(p_site smallint, p_day date)
returns table (at timestamptz, sales_pence bigint, covers bigint, plates bigint, glasses bigint)
language sql stable security definer set search_path = public, pg_temp as $$
  with d as (select (p_day::timestamp at time zone 'Europe/London') as d0, ((p_day + 1)::timestamp at time zone 'Europe/London') as d1),
  slots as (select generate_series(d.d0, d.d1 - interval '15 minutes', interval '15 minutes') as at from d),
  orders as (
    select distinct l.order_id from order_line l join guest_order o on o.id = l.order_id, d
     where l.site_id = p_site and l.added_at >= d.d0 and l.added_at < d.d1 and not o.training
  ),
  amounts as (select a.line_id, a.net from orders, lateral order_line_amounts(orders.order_id) a),
  lines as (
    select date_bin('15 minutes', l.added_at, d.d0) as at, l.qty,
           case when p.demand_count <> 'auto' then p.demand_count
                when l.course in ('small', 'large', 'dessert') then 'plate'
                when l.course = 'drinks' then 'glass' else 'none' end as counts,
           l.qty * (select count(*) from modifier_option mo where mo.id = any(l.modifier_ids) and mo.is_side) as sides,
           case when p.accommodation then 0 else a.net - round(a.net::numeric * l.vat_rate_bp / (10000 + l.vat_rate_bp)) end as ex_vat
      from order_line l join amounts a on a.line_id = l.id join product p on p.id = l.product_id, d
     where l.status = 'active'
  ),
  cov as (
    select date_bin('15 minutes', o.opened_at, d.d0) as at, sum(o.covers) as covers
      from guest_order o, d
     where o.site_id = p_site and o.opened_at >= d.d0 and o.opened_at < d.d1 and o.covers is not null and not o.training
     group by 1
  )
  select s.at,
         coalesce((select sum(ex_vat) from lines where lines.at = s.at), 0)::bigint,
         coalesce((select covers from cov where cov.at = s.at), 0)::bigint,
         coalesce((select sum(case when counts = 'plate' then qty else 0 end + sides) from lines where lines.at = s.at), 0)::bigint,
         coalesce((select sum(qty) from lines where lines.at = s.at and counts = 'glass'), 0)::bigint
    from slots s order by s.at
$$;

-- ---------------------------------------------------------------- report: till accommodation against eviivo

create function accommodation_report(p_site text, p_from date, p_to date)
returns table (at timestamptz, site text, bill text, item text, pence int, reference text, staff text, paid text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  if p_to - p_from > 93 then raise exception 'choose up to three months' using errcode = 'check_violation'; end if;
  return query
    select l.added_at, s.code, s.code || '-' || o.bill_no, l.name, l.line_total_pence, l.note, st.display_name,
           (select string_agg(case when pm.tender = 'elsewhere' then 'Paid elsewhere (' || replace(pm.paid_via, '_', '.') || ' ' || pm.provider_ref || ')'
                                   else initcap(pm.tender) end, ', ' order by pm.taken_at)
              from payment pm where pm.order_id = o.id)
      from order_line l join product p on p.id = l.product_id join guest_order o on o.id = l.order_id
      join site s on s.id = l.site_id join staff st on st.id = l.added_by
     where p.accommodation and l.status = 'active' and not o.training
       and (p_site is null or s.code = p_site)
       and l.added_at >= (p_from::timestamp at time zone 'Europe/London') and l.added_at < ((p_to + 1)::timestamp at time zone 'Europe/London')
     order by l.added_at;
end $$;
revoke all on function accommodation_report(text, date, date) from public;
grant execute on function accommodation_report(text, date, date) to epos_app;
