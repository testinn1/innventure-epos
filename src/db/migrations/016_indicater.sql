-- IndiCater: every closed bill is sent as sales, and allergens come back by PLU.
--
--  * Each site is matched to its IndiCater outlet by a manager in the back office.
--  * Closing a bill queues it (the outbox). The server sends it to IndiCater as a cash sale
--    and/or a cashless (card) sale, one line per item with the PLU as the dish reference,
--    the bill as the transaction reference and the line as the line-item reference, so a
--    retry never sends a line twice. Bills paid partly by cash and partly by card are split
--    by money; the items (for stock) go with whichever paid more.
--  * Allergens are read from IndiCater's dishes (DishReference holds the PLU) and kept here
--    so tills can show them even when IndiCater is slow or down.

alter table site add column indicater_outlet_id int check (indicater_outlet_id is null or indicater_outlet_id > 0);
grant update (indicater_outlet_id) on site to epos_app;

create table indicater_outbox (
  order_id         uuid primary key references guest_order,
  site_id          smallint not null references site,
  status           text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
  attempts         int not null default 0,
  next_at          timestamptz not null default now(),
  last_error       text check (last_error is null or length(last_error) <= 300),
  cash_sale_id     int,
  cash_lines_done  boolean not null default false,
  card_sale_id     int,
  card_lines_done  boolean not null default false,
  created_at       timestamptz not null default now(),
  sent_at          timestamptz
);
create index indicater_outbox_due on indicater_outbox (next_at) where status = 'pending';

create function queue_indicater() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'closed' and old.status = 'open' then
    insert into indicater_outbox (order_id, site_id) values (new.id, new.site_id) on conflict do nothing;
  end if;
  return null;
end $$;
create trigger guest_order_indicater after update on guest_order for each row execute function queue_indicater();

-- What to send for one bill: lines with what was paid for them (after discounts), split into
-- the cash part and the card part. Only the server's IndiCater worker uses this.
create function indicater_sale(p_order uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (select * from guest_order where id = p_order),
  pay as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender = 'card'), 0) as card
      from payment where order_id = p_order
  ),
  lines as (
    select ol.id, ol.plu, ol.name, ol.qty, ol.vat_rate_bp, a.net as gross
      from order_line ol join order_line_amounts(p_order) a on a.line_id = ol.id
  )
  select jsonb_build_object(
    'order', o.id, 'site', o.site_id, 'outlet', s.indicater_outlet_id, 'closed_at', o.closed_at,
    'cash_pence', pay.cash, 'card_pence', pay.card,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'plu', plu, 'name', name, 'qty', qty,
                         'vat_rate_bp', vat_rate_bp, 'gross_pence', gross) order by id) from lines), '[]'))
    from o join site s on s.id = o.site_id, pay
$$;
revoke all on function indicater_sale(uuid) from public;
grant execute on function indicater_sale(uuid) to epos_app;

grant select, update on indicater_outbox to epos_app;

-- ---------------------------------------------------------------- allergens

create table product_allergen (
  plu            int primary key,
  dish_id        int,
  dish_name      text,
  contains       text[] not null default '{}',
  may_contain    text[] not null default '{}',
  missing        text[] not null default '{}',
  vegetarian     boolean,
  vegan          boolean,
  updated_at     timestamptz not null default now()
);
grant select, insert, update, delete on product_allergen to epos_app;

create table integration_state (
  name        text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);
grant select, insert, update on integration_state to epos_app;
