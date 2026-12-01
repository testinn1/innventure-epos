-- Selling by weight (the Cheesemonger) and scanning barcodes.
--
--  * Products sold by weight are priced per kg at each site. A line records the weight and
--    the price per kg; the database works out the price itself (rounded to the penny), so the
--    till never sends a price.
--  * Weights come from the Avery Berkel scale's label barcode (20 + 5-digit PLU + 5-digit grams
--    + check digit; the scale uses the same PLUs as the tills) or are typed in by hand, and
--    which is recorded on the line; typed weights are counted on the X and Z reads.
--  * Packaged items can carry their own barcode (from the Tevalis export).

alter table product add column barcode text check (barcode is null or barcode ~ '^[0-9]{8,14}$');
create unique index product_barcode on product (barcode) where barcode is not null;
grant insert (barcode) on product to epos_app;
grant update (barcode) on product to epos_app;

alter table order_line
  add column weight_g           int  check (weight_g is null or weight_g between 1 and 50000),
  add column weight_source      text check (weight_source is null or weight_source in ('scale', 'typed')),
  add column price_per_kg_pence int  check (price_per_kg_pence is null or price_per_kg_pence >= 0),
  add column scan_code          text check (scan_code is null or scan_code ~ '^[0-9]{8,14}$'),
  add constraint order_line_weight_whole check ((weight_g is null) = (weight_source is null));

-- Runs after order_line_fill (triggers fire in name order) and prices weighed items.
create function order_line_weigh() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  by_weight boolean;
begin
  select sold_by_weight into by_weight from product where id = new.product_id;
  if by_weight then
    if new.weight_g is null or new.weight_source is null then
      raise exception '% is sold by weight: scan its label or enter the weight', new.name using errcode = 'check_violation';
    end if;
    if new.qty <> 1 then raise exception 'weighed items are added one piece at a time' using errcode = 'check_violation'; end if;
    -- order_line_fill has put the site's price (per kg for these items) in unit_price_pence.
    new.price_per_kg_pence := new.unit_price_pence;
    new.unit_price_pence := round(new.price_per_kg_pence * new.weight_g / 1000.0)::int;
  else
    if new.weight_g is not null or new.weight_source is not null then
      raise exception '% is not sold by weight', new.name using errcode = 'check_violation';
    end if;
    new.price_per_kg_pence := null;
  end if;
  return new;
end $$;
create trigger order_line_fill_weight before insert on order_line for each row execute function order_line_weigh();

create function order_line_weight_fixed() returns trigger language plpgsql as $$
begin
  if (new.weight_g, new.weight_source, new.price_per_kg_pence, new.scan_code)
     is distinct from (old.weight_g, old.weight_source, old.price_per_kg_pence, old.scan_code) then
    raise exception 'sale lines cannot be edited, only voided' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger order_line_guard_weight before update on order_line for each row execute function order_line_weight_fixed();

-- Weighed lines are journaled with their weight and where it came from.
create or replace function journal_line() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('line.add', new.site_id, jsonb_strip_nulls(jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'name', new.name, 'qty', new.qty,
      'unit', new.unit_price_pence, 'total', new.line_total_pence, 'vat', new.vat_rate_bp, 'note', new.note,
      'grams', new.weight_g, 'weight_from', new.weight_source, 'per_kg', new.price_per_kg_pence, 'scan', new.scan_code)));
  elsif new.status = 'voided' and old.status = 'active' then
    perform journal_write('line.void', new.site_id, jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'qty', new.qty,
      'total', new.line_total_pence, 'reason', new.void_reason, 'voided_by', new.voided_by),
      new.void_approved_by);
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------- X and Z reads: weighed sales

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
    'weighed', (select jsonb_build_object('lines', count(*), 'typed', count(*) filter (where weight_source = 'typed'),
                                         'grams', coalesce(sum(weight_g), 0), 'pence', coalesce(sum(net), 0))
                  from l where weight_g is not null),
    'voids', (select jsonb_build_object('count', count(*), 'pence', coalesce(sum(line_total_pence), 0))
                from order_line where site_id = p_site and status = 'voided' and voided_at > p_from and voided_at <= p_to),
    'service_removed', (select count(*) from journal where site_id = p_site and event = 'order.service_removed' and at > p_from and at <= p_to),
    'no_sales', (select count(*) from journal where site_id = p_site and event = 'drawer.no_sale' and at > p_from and at <= p_to),
    'open_bills', (select count(*) from guest_order where site_id = p_site and status = 'open')
  )
$$;
revoke all on function trading_totals(smallint, timestamptz, timestamptz) from public;
