-- IndiCater corrections and Workforce demand data.
--
--  * Bills still go to IndiCater as soon as they close. If one is reopened afterwards, or
--    refunded, the sale in IndiCater is rewritten to match (its lines deleted and sent again),
--    so reopening no longer has to be refused once a bill has gone.
--  * Refunds lower the money sent to IndiCater (spread over the items); quantities stay, as
--    the food and drink were still used.
--  * Workforce gets 15-minute demand figures per site for scheduling: sales (ex VAT, after
--    discounts, by the time each item was rung in), covers (table bills, when opened), plates
--    (food items) and glasses (drinks items). Training bills and voids are left out.

-- ---------------------------------------------------------------- IndiCater corrections

alter table indicater_outbox add column resync boolean not null default false;
alter table indicater_outbox add column version int not null default 0;
alter table indicater_outbox drop constraint indicater_outbox_status_check;
alter table indicater_outbox add constraint indicater_outbox_status_check check (status in ('pending', 'sent', 'failed', 'skipped', 'held'));

create or replace function queue_indicater() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'closed' and old.status = 'open' and not new.training then
    insert into indicater_outbox (order_id, site_id) values (new.id, new.site_id)
    on conflict (order_id) do update set
      status = 'pending', resync = (indicater_outbox.cash_sale_id is not null or indicater_outbox.card_sale_id is not null),
      cash_lines_done = false, card_lines_done = false, attempts = 0, next_at = now(), last_error = null,
      version = indicater_outbox.version + 1;
  end if;
  return null;
end $$;

-- A completed refund changes what IndiCater should show for the bill.
create function queue_indicater_refund() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'done' and (tg_op = 'INSERT' or old.status is distinct from 'done') then
    update indicater_outbox set
      status = case when status = 'held' then 'held' else 'pending' end,
      resync = (cash_sale_id is not null or card_sale_id is not null),
      cash_lines_done = false, card_lines_done = false, attempts = 0, next_at = now(), last_error = null,
      version = version + 1
     where order_id = new.order_id and status <> 'skipped';
  end if;
  return null;
end $$;
create trigger refund_indicater_queue after insert or update on refund for each row execute function queue_indicater_refund();

-- What IndiCater should show for a bill, after refunds.
create or replace function indicater_sale(p_order uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (select * from guest_order where id = p_order),
  pay as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) as card,
           coalesce(sum(amount_pence), 0) as paid
      from payment where order_id = p_order
  ),
  rf as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) as card,
           coalesce(sum(amount_pence), 0) as total
      from refund where order_id = p_order and status = 'done'
  ),
  k as (select case when pay.paid > 0 then greatest(pay.paid - rf.total, 0)::numeric / pay.paid else 1 end as keep from pay, rf),
  lines as (
    select ol.id, ol.plu, ol.name, ol.qty, ol.vat_rate_bp, round(a.net * k.keep)::int as gross
      from order_line ol join order_line_amounts(p_order) a on a.line_id = ol.id, k
  )
  select jsonb_build_object(
    'order', o.id, 'site', o.site_id, 'outlet', s.indicater_outlet_id, 'closed_at', o.closed_at,
    'cash_pence', greatest(pay.cash - rf.cash, 0), 'card_pence', greatest(pay.card - rf.card, 0),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'plu', plu, 'name', name, 'qty', qty,
                         'vat_rate_bp', vat_rate_bp, 'gross_pence', gross) order by id) from lines), '[]'))
    from o join site s on s.id = o.site_id, pay, rf
$$;

create or replace function reopen_order(p_order uuid, p_approver bigint, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o guest_order%rowtype;
  approver bigint := coalesce(p_approver, app_staff());
  ob indicater_outbox%rowtype;
begin
  if app_staff() is null or app_site() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  select * into o from guest_order where id = p_order and site_id = app_site() for update;
  if not found then raise exception 'bill not found' using errcode = 'no_data_found'; end if;
  if o.status <> 'closed' then raise exception 'that bill is still open' using errcode = 'check_violation'; end if;
  if p_approver is not null and p_approver = app_staff() then
    raise exception 'you cannot approve your own request' using errcode = 'insufficient_privilege';
  end if;
  if not staff_is_manager(approver, o.site_id) then
    raise exception 'reopening a bill needs a manager' using errcode = 'insufficient_privilege';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'give a reason' using errcode = 'check_violation';
  end if;
  if not o.training and o.closed_at <= period_start(o.site_id) then
    raise exception 'that bill is on a Z read already: refund it instead' using errcode = 'check_violation';
  end if;
  if exists (select 1 from refund where order_id = o.id and status <> 'failed') then
    raise exception 'that bill has a refund: it cannot be reopened' using errcode = 'check_violation';
  end if;
  select * into ob from indicater_outbox where order_id = o.id for update;
  if found and (ob.cash_sale_id is not null or ob.card_sale_id is not null) then
    -- Already (partly) in IndiCater: held while the bill is open; when it closes again the
    -- sale in IndiCater is rewritten to match.
    update indicater_outbox set status = 'held', version = version + 1 where order_id = o.id;
  elsif found then
    -- Not sent yet: it is queued again when the bill closes again.
    delete from indicater_outbox where order_id = o.id;
  end if;
  insert into order_reopen (order_id, site_id, reason, requested_by, approved_by)
  values (o.id, o.site_id, trim(p_reason), app_staff(), approver);
  perform set_config('app.reopen', o.id::text, true);
  update guest_order set status = 'open' where id = o.id;
  perform set_config('app.reopen', '', true);
  perform journal_write('order.reopened', o.site_id, jsonb_build_object(
    'order', o.id, 'bill', o.bill_no, 'reason', trim(p_reason), 'was_closed_at', o.closed_at,
    'total', order_due(o.id), 'paid', order_paid(o.id)), approver);
end $$;


-- ---------------------------------------------------------------- Workforce demand data

alter table site add column workforce_location_id int check (workforce_location_id is null or workforce_location_id > 0);
grant update (workforce_location_id) on site to epos_app;

-- The four Workforce data streams made for each site.
create table workforce_stream (
  site_id        smallint not null references site,
  metric         text not null check (metric in ('sales', 'covers', 'plates', 'glasses')),
  datastream_id  int not null,
  join_id        int,
  location_id    int,
  primary key (site_id, metric)
);
grant select, insert, update, delete on workforce_stream to epos_app;

-- Which days have gone, and what was sent (so unchanged days are not sent again).
create table workforce_demand_day (
  site_id     smallint not null references site,
  day         date not null,
  hash        text,
  sent_at     timestamptz,
  last_error  text check (last_error is null or length(last_error) <= 300),
  primary key (site_id, day)
);
grant select, insert, update on workforce_demand_day to epos_app;

-- One row per 15 minutes of the day (UK time) for a site.
create function workforce_demand(p_site smallint, p_day date)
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
    select date_bin('15 minutes', l.added_at, d.d0) as at, l.course, l.qty,
           a.net - round(a.net::numeric * l.vat_rate_bp / (10000 + l.vat_rate_bp)) as ex_vat
      from order_line l join amounts a on a.line_id = l.id, d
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
         coalesce((select sum(qty) from lines where lines.at = s.at and course in ('small', 'large', 'dessert')), 0)::bigint,
         coalesce((select sum(qty) from lines where lines.at = s.at and course = 'drinks'), 0)::bigint
    from slots s order by s.at
$$;
revoke all on function workforce_demand(smallint, date) from public;
grant execute on function workforce_demand(smallint, date) to epos_app;
