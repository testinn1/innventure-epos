-- What counts for Workforce scheduling: each plate, each side and each glass, bottle or pint is 1.
--
--  * By default food items (small plates, large plates, desserts, sides) are plates and drinks
--    items are glasses; a manager can set any product to plate, glass or not counted (e.g.
--    "Cous Cous Side" from the old Modifiers group is a plate; "Add Cheese" is not).
--  * An option chosen on an item (e.g. "Extra chips") counts as a plate when it is marked as
--    a side in Options & notes.

alter table product add column demand_count text not null default 'auto'
  check (demand_count in ('auto', 'plate', 'glass', 'none'));
grant insert (demand_count), update (demand_count) on product to epos_app;

alter table modifier_option add column is_side boolean not null default false;
grant insert (is_side), update (is_side) on modifier_option to epos_app;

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
           a.net - round(a.net::numeric * l.vat_rate_bp / (10000 + l.vat_rate_bp)) as ex_vat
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
