-- Table plans and till layouts.
--
--  * Each site has floor areas (Restaurant, Bar, Garden...) with tables placed on a grid.
--    Tills show the plan with each table's bill; managers draw it in the back office.
--  * Bills can move to another free table (journaled) and record how many guests (covers).
--  * Till layouts: pages of buttons in fixed places, set up in the back office and shared by
--    any sites that use the same layout. A button names a product (PLU); the price and whether
--    it is sold still come from the site, so a layout can never set a price.

-- ---------------------------------------------------------------- floor plan

create table floor_area (
  id      smallint generated always as identity primary key,
  site_id smallint not null references site,
  name    text not null check (length(name) between 1 and 30),
  sort    smallint not null default 0,
  active  boolean not null default true
);
create unique index floor_area_name on floor_area (site_id, lower(name)) where active;

create table dining_table (
  id      int generated always as identity primary key,
  site_id smallint not null references site,
  area_id smallint not null references floor_area,
  label   text not null check (length(label) between 1 and 20 and label = trim(label)),
  seats   smallint not null default 4 check (seats between 1 and 40),
  shape   text not null default 'square' check (shape in ('square', 'round', 'rect')),
  x       smallint not null check (x between 0 and 99),
  y       smallint not null check (y between 0 and 99),
  w       smallint not null default 8 check (w between 3 and 40),
  h       smallint not null default 8 check (h between 3 and 40),
  active  boolean not null default true
);
create unique index dining_table_label on dining_table (site_id, lower(label)) where active;

create function dining_table_same_site() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from floor_area where id = new.area_id and site_id = new.site_id) then
    raise exception 'that area is at a different site' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger dining_table_site before insert or update on dining_table for each row execute function dining_table_same_site();

create trigger floor_area_admin   before insert or update or delete on floor_area   for each row execute function require_admin();
create trigger dining_table_admin before insert or update or delete on dining_table for each row execute function require_admin();
create trigger floor_area_no_delete   before delete on floor_area   for each row execute function forbid_change();
create trigger dining_table_no_delete before delete on dining_table for each row execute function forbid_change();

-- Table names and seats are journaled; moving a table around the plan is not worth a line.
create function journal_dining_table() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or (new.label, new.seats, new.active, new.area_id) is distinct from (old.label, old.seats, old.active, old.area_id) then
    perform journal_write(case when tg_op = 'INSERT' then 'table.created' else 'table.changed' end, new.site_id,
      jsonb_build_object('table', new.id, 'label', new.label, 'seats', new.seats, 'active', new.active, 'area', new.area_id));
  end if;
  return null;
end $$;
create trigger dining_table_journal after insert or update on dining_table for each row execute function journal_dining_table();

alter table floor_area enable row level security;
alter table dining_table enable row level security;
create policy site_only on floor_area to epos_app using (site_id = app_site());
create policy admin_all on floor_area to epos_app using (app_admin() is not null) with check (app_admin() is not null);
create policy site_only on dining_table to epos_app using (site_id = app_site());
create policy admin_all on dining_table to epos_app using (app_admin() is not null) with check (app_admin() is not null);
grant select, insert on floor_area, dining_table to epos_app;
grant update (name, sort, active) on floor_area to epos_app;
grant update (area_id, label, seats, shape, x, y, w, h, active) on dining_table to epos_app;

-- ---------------------------------------------------------------- moving bills and covers

alter table guest_order add column covers smallint check (covers is null or covers between 1 and 99);
grant insert (covers) on guest_order to epos_app;
grant update (table_label, covers) on guest_order to epos_app;

create or replace function guest_order_before_update() returns trigger language plpgsql as $$
begin
  if old.status <> 'open' then
    raise exception 'a closed order cannot be changed' using errcode = 'insufficient_privilege';
  end if;
  if (new.id, new.site_id, new.order_type, new.opened_by, new.opened_device, new.opened_at)
     is distinct from
     (old.id, old.site_id, old.order_type, old.opened_by, old.opened_device, old.opened_at) then
    raise exception 'order details cannot be edited' using errcode = 'insufficient_privilege';
  end if;
  -- A table bill can move to another table (the one-open-bill-per-table rule still holds).
  if new.table_label is distinct from old.table_label then
    if old.order_type <> 'table' or new.table_label is null or app_staff() is null then
      raise exception 'only table bills can move tables' using errcode = 'check_violation';
    end if;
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
    if not staff_can_approve(coalesce(new.service_removed_approved_by, new.service_removed_by), old.site_id) then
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
                         'service_bp', new.service_charge_bp, 'covers', new.covers));
    return null;
  end if;
  if new.table_label is distinct from old.table_label then
    perform journal_write('order.moved', new.site_id, jsonb_build_object('order', new.id, 'from', old.table_label, 'to', new.table_label));
  end if;
  if new.service_charge_bp = 0 and old.service_charge_bp <> 0 then
    perform journal_write('order.service_removed', new.site_id, jsonb_build_object(
      'order', new.id, 'was_bp', old.service_charge_bp, 'reason', new.service_removed_reason,
      'removed_by', new.service_removed_by), new.service_removed_approved_by);
  end if;
  if new.status = 'closed' and old.status = 'open' then
    perform journal_write('order.close', new.site_id, jsonb_build_object(
      'order', new.id, 'items', order_lines_total(new.id), 'service', order_service(new.id),
      'total', order_due(new.id), 'paid', order_paid(new.id), 'covers', new.covers));
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------- till layouts

create table till_layout (
  id         int generated always as identity primary key,
  name       text not null check (length(name) between 2 and 40),
  cols       smallint not null default 5 check (cols between 3 and 8),
  rows       smallint not null default 5 check (rows between 3 and 8),
  updated_at timestamptz not null default now()
);
create unique index till_layout_name on till_layout (lower(name));

create table till_layout_page (
  id        int generated always as identity primary key,
  layout_id int not null references till_layout on delete cascade,
  name      text not null check (length(name) between 1 and 20),
  colour    text check (colour is null or colour ~ '^#[0-9a-f]{6}$'),
  sort      smallint not null default 0
);

create table till_layout_button (
  id      int generated always as identity primary key,
  page_id int not null references till_layout_page on delete cascade,
  pos     smallint not null check (pos between 0 and 63),
  plu     int not null,
  label   text check (label is null or length(label) between 1 and 24),
  colour  text check (colour is null or colour ~ '^#[0-9a-f]{6}$'),
  unique (page_id, pos)
);

alter table site add column till_layout_id int references till_layout;
grant update (till_layout_id) on site to epos_app;

create trigger till_layout_admin before insert or update or delete on till_layout for each row execute function require_admin();
create trigger till_layout_page_admin before insert or update or delete on till_layout_page for each row execute function require_admin();
create trigger till_layout_button_admin before insert or update or delete on till_layout_button for each row execute function require_admin();

-- Each save of a layout (the back office touches updated_at) and each site's choice is journaled.
create function journal_till_layout() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write(case when tg_op = 'INSERT' then 'layout.created' else 'layout.saved' end, null,
    jsonb_build_object('layout', new.id, 'name', new.name,
                       'buttons', (select count(*) from till_layout_button b join till_layout_page p on p.id = b.page_id where p.layout_id = new.id)));
  return null;
end $$;
create trigger till_layout_journal after insert or update on till_layout for each row execute function journal_till_layout();

create function journal_site_layout() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.till_layout_id is distinct from old.till_layout_id then
    perform journal_write('site.layout', new.id, jsonb_build_object('from', old.till_layout_id, 'to', new.till_layout_id));
  end if;
  return null;
end $$;
create trigger site_layout_journal after update of till_layout_id on site for each row execute function journal_site_layout();

grant select on till_layout, till_layout_page, till_layout_button to epos_app;
grant insert (name, cols, rows) on till_layout to epos_app;
grant update (name, cols, rows, updated_at) on till_layout to epos_app;
grant insert (layout_id, name, colour, sort) on till_layout_page to epos_app;
grant insert (page_id, pos, plu, label, colour) on till_layout_button to epos_app;
grant delete on till_layout_page, till_layout_button to epos_app;
