-- Till functions: modifiers and preset notes, allergy tags, seats and split bills, moving
-- items and joining tables, transferring a table, reopening a bill, sold-out items and
-- counts, alcohol checks, takeaway VAT, email receipts and training mode.
--
-- Rules the database enforces:
--  * Modifier prices are added by the database from the modifier list. A required choice
--    (a steak's cooking) must be made, and only options linked to the product are allowed.
--  * Items move between bills only through move_lines(): both bills open, at this site,
--    no item discount on what moves, no card payment in progress, and neither bill left
--    with more paid than it owes.
--  * A closed bill reopens only through reopen_order(): a manager, a reason, not on a Z read
--    yet, no refunds, and not yet sent to IndiCater. Every reopen is journaled.
--  * Sold-out items and counts are checked and counted down by the database as items are
--    added, and given back when an item is voided.
--  * Alcohol cannot be added outside a site's licensed hours unless a manager overrides it
--    for that bill.
--  * Takeaway bills use a product's takeaway VAT code where it has one.
--  * Bills on a till in training mode are marked as training, cannot take cards, refunds or
--    cash movements, and are left out of X and Z reads, IndiCater and sold-out counts.

-- ---------------------------------------------------------------- helpers

-- The trading day: sales before 4am belong to the day before.
create function trading_date() returns date language sql stable as $$
  select ((now() at time zone 'Europe/London') - interval '4 hours')::date
$$;
grant execute on function trading_date() to epos_app;

-- ---------------------------------------------------------------- modifiers and preset notes

create table modifier_group (
  id           int generated always as identity primary key,
  name         text not null check (length(name) between 1 and 60),
  min_choices  smallint not null default 0 check (min_choices between 0 and 10),
  max_choices  smallint not null default 1 check (max_choices between 1 and 10),
  active       boolean not null default true,
  check (max_choices >= min_choices)
);

create table modifier_option (
  id           int generated always as identity primary key,
  group_id     int not null references modifier_group,
  name         text not null check (length(name) between 1 and 60),
  price_pence  int not null default 0 check (price_pence between 0 and 100000),
  sort         smallint not null default 0,
  active       boolean not null default true
);

create table product_modifier_group (
  product_id  bigint not null references product,
  group_id    int not null references modifier_group,
  sort        smallint not null default 0,
  primary key (product_id, group_id)
);

-- Quick notes on the till, by kind (food or drinks) or by product category.
create table preset_note (
  id          int generated always as identity primary key,
  applies_to  text not null check (length(applies_to) between 1 and 60),
  text        text not null check (length(text) between 1 and 40),
  sort        smallint not null default 0,
  active      boolean not null default true
);
insert into preset_note (applies_to, text, sort) values
  ('food', 'Sauce on the side', 1), ('food', 'No sauce', 2), ('food', 'No onion', 3), ('food', 'No salad', 4),
  ('food', 'Extra hot', 5), ('food', 'Well done chips', 6), ('food', 'Gluten free', 7), ('food', 'Child portion', 8),
  ('drinks', 'No ice', 1), ('drinks', 'No lemon', 2), ('drinks', 'Ice on the side', 3), ('drinks', 'Lime not lemon', 4),
  ('drinks', 'In a jug', 5), ('drinks', 'Top up lemonade', 6), ('drinks', 'Dash of lime', 7), ('drinks', 'Straw', 8);

create trigger modifier_group_admin  before insert or update or delete on modifier_group  for each row execute function require_admin();
create trigger modifier_option_admin before insert or update or delete on modifier_option for each row execute function require_admin();
create trigger product_modifier_admin before insert or update or delete on product_modifier_group for each row execute function require_admin();
create trigger preset_note_admin     before insert or update or delete on preset_note     for each row execute function require_admin();
create trigger modifier_group_no_delete  before delete on modifier_group  for each row execute function forbid_change();
create trigger modifier_option_no_delete before delete on modifier_option for each row execute function forbid_change();

create function journal_modifier() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'modifier_option' then
    perform journal_write('modifier.option', null, jsonb_build_object('admin', app_admin(), 'id', new.id, 'group', new.group_id,
      'name', new.name, 'price', new.price_pence, 'active', new.active,
      'old_price', case when tg_op = 'UPDATE' then old.price_pence end));
  elsif tg_table_name = 'modifier_group' then
    perform journal_write('modifier.group', null, jsonb_build_object('admin', app_admin(), 'id', new.id, 'name', new.name,
      'min', new.min_choices, 'max', new.max_choices, 'active', new.active));
  else
    perform journal_write('modifier.link', null, jsonb_build_object('admin', app_admin(), 'op', tg_op,
      'product', coalesce(new.product_id, old.product_id), 'group', coalesce(new.group_id, old.group_id)));
  end if;
  return null;
end $$;
create trigger modifier_group_journal  after insert or update on modifier_group  for each row execute function journal_modifier();
create trigger modifier_option_journal after insert or update on modifier_option for each row execute function journal_modifier();
create trigger product_modifier_journal after insert or delete on product_modifier_group for each row execute function journal_modifier();

grant select, insert, update on modifier_group, modifier_option, preset_note to epos_app;
grant select, insert, delete on product_modifier_group to epos_app;

alter table order_line
  add column modifier_ids int[] not null default '{}' check (cardinality(modifier_ids) <= 20),
  add column modifiers jsonb not null default '[]',
  add column modifier_pence int not null default 0 check (modifier_pence >= 0);
grant insert (modifier_ids) on order_line to epos_app;

-- Checks the chosen options and adds their prices. Runs after order_line_fill.
create function order_line_mods() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  bad int;
  g record;
  n int;
begin
  new.modifiers := '[]'; new.modifier_pence := 0;
  if exists (select 1 from product_modifier_group pmg join modifier_group mg on mg.id = pmg.group_id
              where pmg.product_id = new.product_id and mg.active and mg.min_choices > 0)
     and cardinality(new.modifier_ids) = 0 then
    raise exception 'choose the options for % first', new.name using errcode = 'check_violation';
  end if;
  if cardinality(new.modifier_ids) = 0 then return new; end if;
  if (select sold_by_weight from product where id = new.product_id) then
    raise exception 'items sold by weight cannot have options' using errcode = 'check_violation';
  end if;
  if (select count(*) from unnest(new.modifier_ids) x) <> (select count(distinct x) from unnest(new.modifier_ids) x) then
    raise exception 'an option was chosen twice' using errcode = 'check_violation';
  end if;
  select count(*) into bad from unnest(new.modifier_ids) x
   where not exists (select 1 from modifier_option o join modifier_group mg on mg.id = o.group_id and mg.active
                       join product_modifier_group pmg on pmg.group_id = o.group_id and pmg.product_id = new.product_id
                      where o.id = x and o.active);
  if bad > 0 then raise exception 'that option is not available for %', new.name using errcode = 'check_violation'; end if;
  for g in select mg.* from product_modifier_group pmg join modifier_group mg on mg.id = pmg.group_id
            where pmg.product_id = new.product_id and mg.active loop
    select count(*) into n from modifier_option o where o.group_id = g.id and o.id = any(new.modifier_ids);
    if n < g.min_choices then raise exception 'choose % for %', lower(g.name), new.name using errcode = 'check_violation'; end if;
    if n > g.max_choices then raise exception 'too many choices for %', lower(g.name) using errcode = 'check_violation'; end if;
  end loop;
  select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'group', mg.name, 'name', o.name, 'price', o.price_pence)
                            order by pmg.sort, mg.id, o.sort, o.id), '[]'),
         coalesce(sum(o.price_pence), 0)
    into new.modifiers, new.modifier_pence
    from modifier_option o join modifier_group mg on mg.id = o.group_id
    join product_modifier_group pmg on pmg.group_id = o.group_id and pmg.product_id = new.product_id
   where o.id = any(new.modifier_ids);
  new.unit_price_pence := new.unit_price_pence + new.modifier_pence;
  return new;
end $$;
create trigger order_line_fill_mods before insert on order_line for each row execute function order_line_mods();

-- ---------------------------------------------------------------- bills: allergies, server, training, licence

alter table guest_order
  add column allergies text[] not null default '{}'
    check (cardinality(allergies) <= 14 and array_to_string(allergies, '') !~ '[<>]'),
  add column server_id bigint references staff,
  add column training boolean not null default false,
  add column licence_override_by bigint references staff,
  add column licence_override_reason text check (licence_override_reason is null or length(licence_override_reason) between 3 and 140),
  add column age_checked_by bigint references staff;
grant update (allergies, server_id, licence_override_by, licence_override_reason, age_checked_by) on guest_order to epos_app;

alter table device add column training boolean not null default false;

-- Who the bill belongs to starts as whoever opened it; training comes from the till.
create function guest_order_setup() returns trigger language plpgsql
security definer set search_path = public, pg_temp as $$
begin
  new.server_id := new.opened_by;
  new.training := coalesce((select training from device where id = new.opened_device), false);
  new.allergies := '{}';
  new.licence_override_by := null; new.licence_override_reason := null; new.age_checked_by := null;
  return new;
end $$;
create trigger guest_order_setup before insert on guest_order for each row execute function guest_order_setup();

create or replace function device_admin_update() returns trigger language plpgsql as $$
begin
  if (new.name, new.site_id, new.kind, new.station, new.revoked_at, new.receipt_printer_id, new.dojo_terminal_id, new.training)
     is distinct from (old.name, old.site_id, old.kind, old.station, old.revoked_at, old.receipt_printer_id, old.dojo_terminal_id, old.training)
     and current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
grant update (training) on device to epos_app;

-- For the back office: whether a till still has bills open (it cannot switch training then).
create function device_has_open_bills(p_device uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from guest_order where opened_device = p_device and status = 'open')
$$;
revoke all on function device_has_open_bills(uuid) from public;
grant execute on function device_has_open_bills(uuid) to epos_app;

-- Site choices: the Challenge 25 reminder, and whether removing service charge needs a PIN.
alter table site
  add column challenge25 boolean not null default true,
  add column service_removal_pin boolean not null default true;
grant update (challenge25, service_removal_pin) on site to epos_app;

-- ---------------------------------------------------------------- seats and split bills

alter table order_line
  add column seat smallint check (seat is null or seat between 1 and 99),
  -- Marked when the guest paying for these items has paid (split by item or seat). Only a
  -- reminder on the till: what is owed always comes from the bill itself.
  add column split_paid_at timestamptz;
grant update (seat, split_paid_at) on order_line to epos_app;

-- ---------------------------------------------------------------- reopening a bill

create table order_reopen (
  id            bigint generated always as identity primary key,
  order_id      uuid not null references guest_order,
  site_id       smallint not null references site,
  reason        text not null check (length(reason) between 3 and 140),
  requested_by  bigint not null references staff,
  approved_by   bigint not null references staff,
  at            timestamptz not null default now()
);
create trigger order_reopen_no_change before update or delete on order_reopen for each row execute function forbid_change();
alter table order_reopen enable row level security;
create policy site_only on order_reopen to epos_app using (site_id = app_site());
grant select on order_reopen to epos_app;

create function reopen_order(p_order uuid, p_approver bigint, p_reason text) returns void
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
  if found and (ob.status = 'sent' or ob.cash_sale_id is not null or ob.card_sale_id is not null) then
    raise exception 'that bill has gone to IndiCater already: refund it instead' using errcode = 'check_violation';
  end if;
  -- Not sent yet: it is queued again when the bill closes again.
  delete from indicater_outbox where order_id = o.id;
  insert into order_reopen (order_id, site_id, reason, requested_by, approved_by)
  values (o.id, o.site_id, trim(p_reason), app_staff(), approver);
  perform set_config('app.reopen', o.id::text, true);
  update guest_order set status = 'open' where id = o.id;
  perform set_config('app.reopen', '', true);
  perform journal_write('order.reopened', o.site_id, jsonb_build_object(
    'order', o.id, 'bill', o.bill_no, 'reason', trim(p_reason), 'was_closed_at', o.closed_at,
    'total', order_due(o.id), 'paid', order_paid(o.id)), approver);
end $$;
revoke all on function reopen_order(uuid, bigint, text) from public;
grant execute on function reopen_order(uuid, bigint, text) to epos_app;

-- ---------------------------------------------------------------- moving items and joining tables

create function move_lines(p_lines uuid[], p_to uuid) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t guest_order%rowtype;
  src uuid;
  n int;
begin
  if app_staff() is null or app_site() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  if cardinality(p_lines) = 0 then raise exception 'choose the items to move' using errcode = 'check_violation'; end if;
  select * into t from guest_order where id = p_to and site_id = app_site() for update;
  if not found or t.status <> 'open' then raise exception 'move to an open bill' using errcode = 'check_violation'; end if;
  -- Lock the bills the items come from, in a fixed order.
  perform 1 from guest_order where id in (select order_id from order_line where id = any(p_lines)) order by id for update;
  select count(*) into n from order_line l join guest_order o on o.id = l.order_id
   where l.id = any(p_lines) and l.status = 'active' and o.status = 'open' and o.site_id = app_site()
     and o.id <> t.id and o.training = t.training;
  if n <> cardinality(p_lines) then
    raise exception 'only items still on an open bill at this site can move' using errcode = 'check_violation';
  end if;
  if exists (select 1 from order_discount d where d.line_id = any(p_lines) and d.removed_at is null) then
    raise exception 'take the discount off that item before moving it' using errcode = 'check_violation';
  end if;
  if exists (select 1 from card_attempt a where a.status in ('started', 'signature')
              and (a.order_id = t.id or a.order_id in (select order_id from order_line where id = any(p_lines)))) then
    raise exception 'wait for the card payment to finish' using errcode = 'check_violation';
  end if;
  for src in select distinct order_id from order_line where id = any(p_lines) loop
    perform journal_write('order.lines_moved', app_site(), jsonb_build_object(
      'from', src, 'to', t.id, 'to_table', t.table_label,
      'lines', (select jsonb_agg(jsonb_build_object('line', id, 'plu', plu, 'qty', qty, 'total', line_total_pence))
                  from order_line where order_id = src and id = any(p_lines))));
  end loop;
  perform set_config('app.move_lines', '1', true);
  update order_line set order_id = t.id, seat = null, split_paid_at = null where id = any(p_lines);
  perform set_config('app.move_lines', '', true);
  return cardinality(p_lines);
end $$;
revoke all on function move_lines(uuid[], uuid) from public;
grant execute on function move_lines(uuid[], uuid) to epos_app;

-- After items move, neither bill may have more paid than it owes.
create function order_line_moved_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.order_id is distinct from old.order_id then
    if order_paid(old.order_id) > order_due(old.order_id) then
      raise exception 'that bill has been paid for those items: refund first' using errcode = 'check_violation';
    end if;
    if exists (select 1 from order_discount d where d.order_id = old.order_id and d.line_id = new.id and d.removed_at is null) then
      raise exception 'take the discount off that item before moving it' using errcode = 'check_violation';
    end if;
  end if;
  return null;
end $$;
create constraint trigger line_move_keeps_paid_within_due after update on order_line
  deferrable initially immediate for each row execute function order_line_moved_check();

-- Joins one table's bill onto another: every item moves, guests are added, and the empty
-- bill closes. The bill being joined must not have any payments.
create function merge_orders(p_from uuid, p_into uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  f guest_order%rowtype;
  i guest_order%rowtype;
  lines uuid[];
begin
  if p_from = p_into then raise exception 'choose a different bill' using errcode = 'check_violation'; end if;
  select * into f from guest_order where id = p_from and site_id = app_site() for update;
  select * into i from guest_order where id = p_into and site_id = app_site() for update;
  if f.id is null or i.id is null or f.status <> 'open' or i.status <> 'open' then
    raise exception 'both bills must be open' using errcode = 'check_violation';
  end if;
  if order_paid(f.id) > 0 then
    raise exception 'that bill has payments on it: take payment for the rest separately' using errcode = 'check_violation';
  end if;
  select coalesce(array_agg(id), '{}') into lines from order_line where order_id = f.id and status = 'active';
  if cardinality(lines) > 0 then perform move_lines(lines, i.id); end if;
  if f.covers is not null then
    update guest_order set covers = least(99, coalesce(covers, 0) + f.covers) where id = i.id;
  end if;
  if cardinality(f.allergies) > 0 then
    update guest_order set allergies = (select array_agg(distinct a) from unnest(i.allergies || f.allergies) a) where id = i.id;
  end if;
  perform journal_write('order.merged', app_site(), jsonb_build_object(
    'from', f.id, 'from_table', f.table_label, 'into', i.id, 'into_table', i.table_label, 'lines', cardinality(lines)));
  update guest_order set status = 'closed' where id = f.id;
end $$;
revoke all on function merge_orders(uuid, uuid) from public;
grant execute on function merge_orders(uuid, uuid) to epos_app;

-- ---------------------------------------------------------------- sold out and counts

-- One row per product a site has limited today: remaining null means sold out ("86"),
-- otherwise how many are left. until_date null keeps it until someone puts it back on.
create table item_limit (
  site_id     smallint not null references site,
  product_id  bigint not null references product,
  remaining   int check (remaining is null or remaining between 0 and 9999),
  until_date  date,
  cleared     boolean not null default false,
  set_by      bigint not null references staff,
  set_at      timestamptz not null default now(),
  primary key (site_id, product_id)
);
alter table item_limit enable row level security;
create policy site_only on item_limit to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert, update (remaining, until_date, cleared, set_by, set_at) on item_limit to epos_app;

create function item_limit_live(l item_limit) returns boolean language sql stable as $$
  select not l.cleared and (l.until_date is null or l.until_date >= trading_date())
$$;

create function item_limit_before() returns trigger language plpgsql as $$
begin
  if app_staff() is null and current_user = 'epos_app' then raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege'; end if;
  if current_setting('app.item_count', true) is distinct from '1' and app_staff() is not null then
    new.set_by := app_staff();
    new.set_at := now();
  end if;
  return new;
end $$;
create trigger item_limit_guard before insert or update on item_limit for each row execute function item_limit_before();

create function journal_item_limit() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Counting down as items sell is not journaled; setting and clearing is.
  if current_setting('app.item_count', true) = '1' then return null; end if;
  perform journal_write(case when new.cleared then 'item.back_on' when new.remaining is null then 'item.sold_out' else 'item.count' end,
    new.site_id, jsonb_build_object('product', new.product_id, 'plu', (select plu from product where id = new.product_id),
                                    'remaining', new.remaining, 'until', new.until_date));
  return null;
end $$;
create trigger item_limit_journal after insert or update on item_limit for each row execute function journal_item_limit();

create function order_line_stock() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  l item_limit%rowtype;
  tr boolean;
begin
  select training into tr from guest_order where id = new.order_id;
  select * into l from item_limit where site_id = new.site_id and product_id = new.product_id for update;
  if not found or not item_limit_live(l) then return new; end if;
  if l.remaining is null or l.remaining = 0 then
    raise exception '% is sold out', new.name using errcode = 'check_violation';
  end if;
  if l.remaining < new.qty then
    raise exception 'only % % left', l.remaining, new.name using errcode = 'check_violation';
  end if;
  if not tr then
    perform set_config('app.item_count', '1', true);
    update item_limit set remaining = remaining - new.qty where site_id = l.site_id and product_id = l.product_id;
    perform set_config('app.item_count', '', true);
  end if;
  return new;
end $$;
create trigger order_line_fill_stock before insert on order_line for each row execute function order_line_stock();

-- A voided item goes back into the count.
create function order_line_unstock() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'voided' and old.status = 'active'
     and not (select training from guest_order where id = new.order_id) then
    perform set_config('app.item_count', '1', true);
    update item_limit l set remaining = l.remaining + new.qty
     where l.site_id = new.site_id and l.product_id = new.product_id and l.remaining is not null and item_limit_live(l);
    perform set_config('app.item_count', '', true);
  end if;
  return null;
end $$;
create trigger order_line_void_stock after update on order_line for each row execute function order_line_unstock();

-- ---------------------------------------------------------------- alcohol

alter table product add column alcohol boolean not null default false;
grant insert (alcohol), update (alcohol) on product to epos_app;

-- Licensed hours for alcohol, per day of the week (0 = Sunday). A closing time at or
-- before the opening time is the next morning. A site with no hours set has no block.
create table site_licence_hours (
  site_id  smallint not null references site,
  dow      smallint not null check (dow between 0 and 6),
  opens    time not null,
  closes   time not null,
  primary key (site_id, dow)
);
create trigger site_licence_hours_admin before insert or update or delete on site_licence_hours for each row execute function require_admin();
grant select, insert, update, delete on site_licence_hours to epos_app;

create function journal_licence_hours() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('site.licence_hours', coalesce(new.site_id, old.site_id), jsonb_build_object(
    'admin', app_admin(), 'op', tg_op, 'dow', coalesce(new.dow, old.dow), 'opens', new.opens, 'closes', new.closes));
  return null;
end $$;
create trigger site_licence_hours_journal after insert or update or delete on site_licence_hours for each row execute function journal_licence_hours();

create function alcohol_allowed_now(p_site smallint) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with n as (select (now() at time zone 'Europe/London') as t)
  select not exists (select 1 from site_licence_hours where site_id = p_site)
      or exists (
        select 1 from site_licence_hours h, n
         where h.site_id = p_site and (
           -- today's hours
           (h.dow = extract(dow from n.t) and (
              (h.closes > h.opens and n.t::time >= h.opens and n.t::time < h.closes)
              or (h.closes <= h.opens and n.t::time >= h.opens)))
           -- yesterday's hours running past midnight
           or (h.dow = extract(dow from n.t - interval '1 day') and h.closes <= h.opens and n.t::time < h.closes)))
$$;
grant execute on function alcohol_allowed_now(smallint) to epos_app;

create function order_line_licence() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if (select alcohol from product where id = new.product_id) and not alcohol_allowed_now(new.site_id)
     and (select licence_override_by from guest_order where id = new.order_id) is null then
    raise exception 'alcohol cannot be sold outside licensed hours' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger order_line_fill_licence before insert on order_line for each row execute function order_line_licence();

-- The refusals register: every refused sale, by whom and why.
create table refusal (
  id         uuid primary key default gen_random_uuid(),
  site_id    smallint not null references site,
  staff_id   bigint not null references staff,
  device_id  uuid not null references device,
  at         timestamptz not null default now(),
  reason     text not null check (reason in ('no_id', 'under_age', 'drunk', 'proxy', 'other')),
  note       text check (note is null or length(note) <= 200)
);
create function refusal_before() returns trigger language plpgsql as $$
begin
  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.staff_id := app_staff(); new.device_id := app_device(); new.at := now();
  return new;
end $$;
create trigger refusal_guard before insert on refusal for each row execute function refusal_before();
create trigger refusal_no_change before update or delete on refusal for each row execute function forbid_change();
create function journal_refusal() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('alcohol.refused', new.site_id, jsonb_build_object('refusal', new.id, 'reason', new.reason, 'note', new.note));
  return null;
end $$;
create trigger refusal_journal after insert on refusal for each row execute function journal_refusal();
alter table refusal enable row level security;
create policy site_only on refusal to epos_app using (site_id = app_site() or app_admin() is not null) with check (site_id = app_site());
grant select, insert on refusal to epos_app;

-- ---------------------------------------------------------------- takeaway VAT

-- Cold food and drink taken away can be zero-rated while the same item eaten in is not.
alter table product add column takeaway_vat_code_id smallint references vat_code;
grant update (takeaway_vat_code_id) on product to epos_app;

create function journal_product_flags() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('product.flags', null, jsonb_build_object('admin', app_admin(), 'plu', new.plu,
    'alcohol', new.alcohol, 'takeaway_vat', new.takeaway_vat_code_id,
    'old_alcohol', old.alcohol, 'old_takeaway_vat', old.takeaway_vat_code_id));
  return null;
end $$;
create trigger journal_product_flags after update of alcohol, takeaway_vat_code_id on product
  for each row when ((new.alcohol, new.takeaway_vat_code_id) is distinct from (old.alcohol, old.takeaway_vat_code_id))
  execute function journal_product_flags();

create function order_line_takeaway_vat() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  ta_code smallint;
  rate int;
  vcode text;
begin
  if (select order_type from guest_order where id = new.order_id) <> 'takeaway' then return new; end if;
  select takeaway_vat_code_id into ta_code from product where id = new.product_id;
  if ta_code is null then return new; end if;
  select vr.rate_bp, vc.code into rate, vcode
    from vat_rate vr join vat_code vc on vc.id = vr.vat_code_id
   where vr.vat_code_id = ta_code and vr.valid_from <= current_date and (vr.valid_to is null or vr.valid_to > current_date)
   order by vr.valid_from desc limit 1;
  if rate is null then raise exception 'no VAT rate in force for the takeaway code' using errcode = 'check_violation'; end if;
  new.vat_code := vcode; new.vat_rate_bp := rate;
  return new;
end $$;
create trigger order_line_fill_vat before insert on order_line for each row execute function order_line_takeaway_vat();

-- ---------------------------------------------------------------- training mode

create function training_blocks() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'cash_movement' then
    if (select training from device where id = app_device()) and current_setting('app.z_carry', true) is distinct from new.carried_from_z::text then
      raise exception 'this till is in training mode: no cash movements' using errcode = 'check_violation';
    end if;
  elsif (select training from guest_order where id = new.order_id) then
    if tg_table_name = 'payment' and new.tender = 'card' then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    elsif tg_table_name = 'card_attempt' then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    elsif tg_table_name = 'refund' then
      raise exception 'training bills cannot be refunded' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
create trigger payment_training before insert on payment for each row execute function training_blocks();
create trigger card_attempt_training before insert on card_attempt for each row execute function training_blocks();
create trigger refund_training before insert on refund for each row execute function training_blocks();
create trigger cash_movement_training before insert on cash_movement for each row execute function training_blocks();

-- ---------------------------------------------------------------- email receipts

create table email_receipt (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references guest_order,
  site_id     smallint not null references site,
  -- Only a masked address is kept (j***@example.com): enough to see it was sent, no more.
  to_masked   text not null check (length(to_masked) <= 120),
  status      text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  error       text check (error is null or length(error) <= 300),
  sent_by     bigint not null references staff,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);
create function email_receipt_before() returns trigger language plpgsql as $$
begin
  if app_staff() is null then raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege'; end if;
  new.sent_by := app_staff(); new.created_at := now(); new.status := 'pending'; new.sent_at := null; new.error := null;
  return new;
end $$;
create trigger email_receipt_guard before insert on email_receipt for each row execute function email_receipt_before();
create trigger email_receipt_no_delete before delete on email_receipt for each row execute function forbid_change();
create function journal_email_receipt() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('receipt.emailed', new.site_id, jsonb_build_object('order', new.order_id, 'to', new.to_masked));
  return null;
end $$;
create trigger email_receipt_journal after insert on email_receipt for each row execute function journal_email_receipt();
alter table email_receipt enable row level security;
create policy site_only on email_receipt to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert on email_receipt to epos_app;
grant update (status, error, sent_at) on email_receipt to epos_app;

-- ---------------------------------------------------------------- the API may journal these itself

create or replace function journal_app_event(p_event text, p_data jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_event not in ('auth.login', 'auth.logout', 'auth.pin_failed', 'auth.device_locked',
                     'device.enrolled', 'drawer.no_sale', 'approval.refused',
                     'card.started', 'card.declined', 'card.cancelled', 'card.failed', 'card.signature',
                     'card.unknown', 'card.not_paid', 'card.charged_after_not_paid') then
    raise exception 'event % cannot be written by the API', p_event using errcode = 'insufficient_privilege';
  end if;
  perform journal_write(p_event, app_site(), p_data);
end $$;


-- ---------------------------------------------------------------- changed rules (from earlier migrations)

-- Sale lines: as migration 004, plus moving items between bills and the modifier columns.
create or replace function order_line_before_update() returns trigger language plpgsql as $$
begin
  -- Items moving to another bill. Only move_lines() can do this (the API role has no right
  -- to change order_id), and nothing else about the item may change with it.
  if new.order_id is distinct from old.order_id then
    if current_setting('app.move_lines', true) is distinct from '1' or current_user = 'epos_app' then
      raise exception 'sale lines cannot be edited, only voided' using errcode = 'insufficient_privilege';
    end if;
    if old.status <> 'active' or (new.id, new.site_id, new.status, new.product_id, new.plu, new.name, new.qty,
        new.unit_price_pence, new.vat_code, new.vat_rate_bp, new.course, new.note, new.sent_at, new.away_at, new.done_at,
        new.added_by, new.added_at, new.modifiers)
       is distinct from (old.id, old.site_id, old.status, old.product_id, old.plu, old.name, old.qty,
        old.unit_price_pence, old.vat_code, old.vat_rate_bp, old.course, old.note, old.sent_at, old.away_at, old.done_at,
        old.added_by, old.added_at, old.modifiers) then
      raise exception 'only the bill can change when items move' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;

  -- The kitchen marking food as done: the only change allowed without a signed-in person,
  -- and the only change allowed after the bill is closed. Nothing else may change with it.
  if new.done_at is distinct from old.done_at then
    if old.done_at is not null or new.done_at is null then
      raise exception 'done items cannot be undone' using errcode = 'insufficient_privilege';
    end if;
    if old.away_at is null or old.status <> 'active' then
      raise exception 'only called items can be marked done' using errcode = 'check_violation';
    end if;
    if (new.id, new.order_id, new.site_id, new.idempotency_key, new.product_id, new.plu, new.name, new.qty,
        new.unit_price_pence, new.vat_code, new.vat_rate_bp, new.service_charge_exempt, new.course, new.note,
        new.status, new.added_by, new.added_device, new.added_at, new.voided_by, new.void_approved_by,
        new.void_reason, new.voided_at, new.sent_at, new.away_at)
       is distinct from
       (old.id, old.order_id, old.site_id, old.idempotency_key, old.product_id, old.plu, old.name, old.qty,
        old.unit_price_pence, old.vat_code, old.vat_rate_bp, old.service_charge_exempt, old.course, old.note,
        old.status, old.added_by, old.added_device, old.added_at, old.voided_by, old.void_approved_by,
        old.void_reason, old.voided_at, old.sent_at, old.away_at) then
      raise exception 'marking done cannot change anything else' using errcode = 'insufficient_privilege';
    end if;
    new.done_at := now();
    return new;
  end if;

  if (select status from guest_order where id = old.order_id) <> 'open' then
    raise exception 'order is closed' using errcode = 'check_violation';
  end if;
  if app_staff() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  -- What was sold, at what price, by whom, can never change.
  if (new.id, new.order_id, new.site_id, new.product_id, new.plu, new.name, new.qty, new.unit_price_pence,
      new.vat_code, new.vat_rate_bp, new.service_charge_exempt, new.added_by, new.added_device, new.added_at,
      new.idempotency_key, new.modifier_ids, new.modifiers, new.modifier_pence)
     is distinct from
     (old.id, old.order_id, old.site_id, old.product_id, old.plu, old.name, old.qty, old.unit_price_pence,
      old.vat_code, old.vat_rate_bp, old.service_charge_exempt, old.added_by, old.added_device, old.added_at,
      old.idempotency_key, old.modifier_ids, old.modifiers, old.modifier_pence) then
    raise exception 'sale lines cannot be edited, only voided' using errcode = 'insufficient_privilege';
  end if;

  if old.status = 'voided' then
    raise exception 'a voided line cannot be changed' using errcode = 'insufficient_privilege';
  end if;

  if new.status = 'voided' then
    new.voided_by := app_staff();
    if new.void_approved_by is not null and new.void_approved_by = new.voided_by then
      raise exception 'a void cannot be approved by the person making it' using errcode = 'insufficient_privilege';
    end if;
    -- Team members need a supervisor or manager to approve; supervisors and above can void their own.
    if not staff_can_approve(coalesce(new.void_approved_by, new.voided_by), old.site_id) then
      raise exception 'void needs approval from a supervisor or manager' using errcode = 'insufficient_privilege';
    end if;
    new.voided_at := now();
    new.course := old.course; new.note := old.note; new.sent_at := old.sent_at; new.away_at := old.away_at;
    return new;
  end if;

  if (new.voided_by, new.void_approved_by, new.void_reason, new.voided_at)
     is distinct from (old.voided_by, old.void_approved_by, old.void_reason, old.voided_at) then
    raise exception 'void details can only be set by voiding' using errcode = 'insufficient_privilege';
  end if;

  -- Kitchen state only moves forward, and the database sets the times.
  if old.sent_at is not null and new.sent_at is distinct from old.sent_at then
    raise exception 'a sent line cannot be unsent' using errcode = 'insufficient_privilege';
  end if;
  if old.away_at is not null and new.away_at is distinct from old.away_at then
    raise exception 'a called course cannot be uncalled' using errcode = 'insufficient_privilege';
  end if;
  if old.sent_at is null and new.sent_at is not null then new.sent_at := now(); end if;
  if old.away_at is null and new.away_at is not null then
    if new.sent_at is null then
      raise exception 'send the order before calling a course' using errcode = 'check_violation';
    end if;
    new.away_at := now();
  end if;

  if new.note is distinct from old.note and old.sent_at is not null then
    raise exception 'notes cannot change once the item has gone to the kitchen' using errcode = 'check_violation';
  end if;
  if new.course is distinct from old.course and old.away_at is not null then
    raise exception 'this course has already been called' using errcode = 'check_violation';
  end if;
  return new;
end $$;

-- Bills: as migration 014, plus reopening, handing over, licence override, Challenge 25,
-- training and the site's service-charge PIN choice.
create or replace function guest_order_before_update() returns trigger language plpgsql as $$
begin
  if old.status <> 'open' then
    -- Reopening, only through reopen_order(), which checks the manager and the rules.
    if new.status = 'open' and current_setting('app.reopen', true) = old.id::text and current_user <> 'epos_app'
       and (new.id, new.site_id, new.order_type, new.table_label, new.opened_by, new.opened_at, new.training, new.service_charge_bp)
           is not distinct from (old.id, old.site_id, old.order_type, old.table_label, old.opened_by, old.opened_at, old.training, old.service_charge_bp) then
      new.closed_at := null;
      new.closed_by := null;
      return new;
    end if;
    raise exception 'a closed order cannot be changed' using errcode = 'insufficient_privilege';
  end if;
  if (new.id, new.site_id, new.order_type, new.opened_by, new.opened_device, new.opened_at, new.training)
     is distinct from
     (old.id, old.site_id, old.order_type, old.opened_by, old.opened_device, old.opened_at, old.training) then
    raise exception 'order details cannot be edited' using errcode = 'insufficient_privilege';
  end if;
  -- A table bill can move to another table (the one-open-bill-per-table rule still holds).
  if new.table_label is distinct from old.table_label then
    if old.order_type <> 'table' or new.table_label is null or app_staff() is null then
      raise exception 'only table bills can move tables' using errcode = 'check_violation';
    end if;
  end if;

  -- Handing the bill to another member of staff working at this site.
  if new.server_id is distinct from old.server_id then
    if app_staff() is null or new.server_id is null or not exists (
         select 1 from staff_site ss join staff s on s.id = ss.staff_id
          where ss.staff_id = new.server_id and ss.site_id = old.site_id and s.active) then
      raise exception 'hand the bill to someone working at this site' using errcode = 'check_violation';
    end if;
  end if;
  -- Alcohol outside licensed hours: a manager allows it for this bill, once, with a reason.
  if new.licence_override_by is distinct from old.licence_override_by or new.licence_override_reason is distinct from old.licence_override_reason then
    if old.licence_override_by is not null or new.licence_override_by is null or new.licence_override_reason is null
       or not staff_is_manager(new.licence_override_by, old.site_id) or app_staff() is null then
      raise exception 'only a manager can allow alcohol outside licensed hours' using errcode = 'insufficient_privilege';
    end if;
  end if;
  -- Challenge 25: recorded once, against whoever is signed in.
  if new.age_checked_by is distinct from old.age_checked_by then
    if old.age_checked_by is not null or app_staff() is null then
      raise exception 'order details cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    new.age_checked_by := app_staff();
  end if;

  if new.service_charge_bp is distinct from old.service_charge_bp then
    if new.service_charge_bp <> 0 then
      raise exception 'service charge can only be removed, not changed' using errcode = 'insufficient_privilege';
    end if;
    if app_staff() is null or new.service_removed_reason is null then
      raise exception 'removing service charge needs a reason' using errcode = 'check_violation';
    end if;
    new.service_removed_by := app_staff();
    if new.service_removed_approved_by = new.service_removed_by then
      raise exception 'you cannot approve your own request' using errcode = 'insufficient_privilege';
    end if;
    if (select service_removal_pin from site where id = old.site_id)
       and not staff_can_approve(coalesce(new.service_removed_approved_by, new.service_removed_by), old.site_id) then
      raise exception 'removing service charge needs a supervisor or manager' using errcode = 'insufficient_privilege';
    end if;
  elsif (new.service_removed_by, new.service_removed_approved_by, new.service_removed_reason)
        is distinct from (old.service_removed_by, old.service_removed_approved_by, old.service_removed_reason) then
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

create or replace function journal_order() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('order.open', new.site_id,
      jsonb_build_object('order', new.id, 'type', new.order_type, 'table', new.table_label,
                         'service_bp', new.service_charge_bp, 'covers', new.covers, 'training', new.training));
    return null;
  end if;
  if new.table_label is distinct from old.table_label then
    perform journal_write('order.moved', new.site_id, jsonb_build_object('order', new.id, 'from', old.table_label, 'to', new.table_label));
  end if;
  if new.server_id is distinct from old.server_id and old.server_id is not null then
    perform journal_write('order.transferred', new.site_id, jsonb_build_object('order', new.id, 'from', old.server_id, 'to', new.server_id));
  end if;
  if new.allergies is distinct from old.allergies then
    perform journal_write('order.allergies', new.site_id, jsonb_build_object('order', new.id, 'allergies', new.allergies));
  end if;
  if new.licence_override_by is distinct from old.licence_override_by then
    perform journal_write('alcohol.licence_override', new.site_id, jsonb_build_object('order', new.id, 'reason', new.licence_override_reason),
      new.licence_override_by);
  end if;
  if new.age_checked_by is distinct from old.age_checked_by then
    perform journal_write('alcohol.age_checked', new.site_id, jsonb_build_object('order', new.id));
  end if;
  if new.service_charge_bp = 0 and old.service_charge_bp <> 0 then
    perform journal_write('order.service_removed', new.site_id, jsonb_build_object(
      'order', new.id, 'was_bp', old.service_charge_bp, 'reason', new.service_removed_reason,
      'removed_by', new.service_removed_by), new.service_removed_approved_by);
  end if;
  if new.status = 'open' and old.status = 'closed' then
    return null; -- journaled by reopen_order()
  end if;
  if new.status = 'closed' and old.status = 'open' then
    perform journal_write('order.close', new.site_id, jsonb_build_object(
      'order', new.id, 'items', order_lines_total(new.id), 'service', order_service(new.id),
      'total', order_due(new.id), 'paid', order_paid(new.id), 'covers', new.covers));
  end if;
  return null;
end $$;

create or replace function journal_line() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('line.add', new.site_id, jsonb_strip_nulls(jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'name', new.name, 'qty', new.qty,
      'unit', new.unit_price_pence, 'total', new.line_total_pence, 'vat', new.vat_rate_bp, 'note', new.note,
      'grams', new.weight_g, 'weight_from', new.weight_source, 'per_kg', new.price_per_kg_pence, 'scan', new.scan_code,
      'options', case when new.modifier_pence > 0 or cardinality(new.modifier_ids) > 0 then new.modifiers end)));
  elsif new.status = 'voided' and old.status = 'active' then
    perform journal_write('line.void', new.site_id, jsonb_build_object(
      'order', new.order_id, 'line', new.id, 'plu', new.plu, 'qty', new.qty,
      'total', new.line_total_pence, 'reason', new.void_reason, 'voided_by', new.voided_by),
      new.void_approved_by);
  end if;
  return null;
end $$;

create or replace function journal_site() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('site.changed', new.id, jsonb_build_object(
    'legal_name', new.legal_name, 'address', new.address, 'vat_number', new.vat_number,
    'service_charge_bp', new.service_charge_bp, 'old_service_charge_bp', old.service_charge_bp,
    'float_pence', new.float_pence, 'old_float_pence', old.float_pence,
    'challenge25', new.challenge25, 'service_removal_pin', new.service_removal_pin,
    'logo_changed', new.logo_bitmap is distinct from old.logo_bitmap,
    'logo', case when new.logo_bitmap is null then null else new.logo_width || 'x' || new.logo_height end));
  return null;
end $$;

-- X and Z reads leave out training bills, and show reopened bills, refusals and licence overrides.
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

create or replace function make_z_report(p_counted int, p_reason text) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s smallint := app_site();
  since timestamptz;
  t jsonb;
  expected int;
  n int;
  new_id bigint;
  std int;
  left_in int;
begin
  if s is null or app_staff() is null or app_device() is null or not staff_is_manager(app_staff(), s) then
    raise exception 'only a manager can do a Z read' using errcode = 'insufficient_privilege';
  end if;
  if (select training from device where id = app_device()) then
    raise exception 'a till in training mode cannot do a Z read' using errcode = 'check_violation';
  end if;
  perform pg_advisory_xact_lock(7303, s);
  if exists (select 1 from guest_order where site_id = s and status = 'open' and not training) then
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
  select float_pence into std from site where id = s;
  left_in := least(std, p_counted);
  insert into z_report (site_id, number, from_at, to_at, totals, cash_expected, cash_counted, variance, variance_reason,
                        made_by, made_on, float_left, to_bank)
  values (s, n, since, now(), t, expected, p_counted, p_counted - expected, nullif(trim(p_reason), ''),
          app_staff(), app_device(), left_in, p_counted - left_in)
  returning id into new_id;
  perform journal_write('z.report', s, jsonb_build_object('z', new_id, 'number', n, 'total', t->'total_pence',
    'cash_expected', expected, 'cash_counted', p_counted, 'variance', p_counted - expected, 'reason', nullif(trim(p_reason), ''),
    'float_left', left_in, 'to_bank', p_counted - left_in));
  if left_in > 0 then
    perform set_config('app.z_carry', new_id::text, true);
    insert into cash_movement (kind, amount_pence, reason, carried_from_z)
    values ('float', left_in, 'Float carried over from Z ' || n, new_id);
    perform set_config('app.z_carry', '', true);
  end if;
  return new_id;
end $$;

-- Training bills do not go to IndiCater.
create or replace function queue_indicater() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'closed' and old.status = 'open' and not new.training then
    insert into indicater_outbox (order_id, site_id) values (new.id, new.site_id) on conflict do nothing;
  end if;
  return null;
end $$;
