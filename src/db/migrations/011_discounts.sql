-- Discounts, comps and staff meals.
--
--  * Every discount comes from a rule set by a manager in the back office (name, how much,
--    whole bill or one item, who may give it, whether a note is needed). Tills cannot invent one.
--  * The database checks the person giving it (or approving it with their PIN) has the role
--    the rule needs, works out the money itself, and journals every discount and removal.
--  * Bill discounts are spread across the items so VAT on receipts and Z reads is right.
--  * Service charge is worked out on what the guest pays for the items after discounts.

create table discount_rule (
  id          smallint generated always as identity primary key,
  code        text not null unique check (code ~ '^[A-Z0-9_]{2,20}$'),
  name        text not null check (length(name) between 2 and 40),
  kind        text not null check (kind in ('percent', 'amount', 'comp')),
  scope       text not null check (scope in ('line', 'bill')),
  percent_bp  int check (percent_bp is null or percent_bp between 1 and 10000),   -- fixed percent
  open        boolean not null default false,                                    -- staff type the value
  max_bp      int check (max_bp is null or max_bp between 1 and 10000),          -- limit for open percent
  max_pence   int check (max_pence is null or max_pence between 1 and 100000),   -- limit for money off
  min_role    text not null check (min_role in ('team', 'supervisor', 'manager')),
  needs_note  boolean not null default false,
  active      boolean not null default true,
  sort        smallint not null default 0,
  check (kind <> 'comp' or (scope = 'line' and percent_bp is null and not open)),
  check (kind <> 'percent' or (open and max_bp is not null and percent_bp is null) or (not open and percent_bp is not null)),
  check (kind <> 'amount' or max_pence is not null)
);

create table order_discount (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references guest_order,
  site_id              smallint not null references site,
  line_id              uuid references order_line,
  rule_id              smallint not null references discount_rule,
  name                 text not null,
  kind                 text not null,
  percent_bp           int check (percent_bp is null or percent_bp between 1 and 10000),
  amount_pence         int check (amount_pence is null or amount_pence between 1 and 100000),
  note                 text check (note is null or length(note) between 2 and 120),
  added_by             bigint not null references staff,
  approved_by          bigint references staff,
  added_at             timestamptz not null default now(),
  removed_at           timestamptz,
  removed_by           bigint references staff,
  removed_approved_by  bigint references staff
);
create index order_discount_order on order_discount (order_id) where removed_at is null;

create function role_rank(p_role text) returns int language sql immutable as $$
  select case p_role when 'team' then 1 when 'supervisor' then 2 when 'manager' then 3 when 'admin' then 4 else 0 end
$$;

create function staff_role_rank(p_staff bigint, p_site smallint) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(max(role_rank(ss.role)), 0) from staff_site ss join staff s on s.id = ss.staff_id
   where ss.staff_id = p_staff and ss.site_id = p_site and s.active
$$;

create function order_discount_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r discount_rule%rowtype;
  o guest_order%rowtype;
  who bigint;
begin
  if tg_op = 'INSERT' then
    select * into o from guest_order where id = new.order_id for update;
    if not found or o.site_id <> app_site() then raise exception 'order not found' using errcode = 'foreign_key_violation'; end if;
    if o.status <> 'open' then raise exception 'order is closed' using errcode = 'check_violation'; end if;
    if app_staff() is null or app_device() is null then
      raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
    end if;
    select * into r from discount_rule where id = new.rule_id;
    if not found or not r.active then raise exception 'that discount is not available' using errcode = 'check_violation'; end if;

    -- Who is responsible: the approver if there is one, else the person giving it.
    if new.approved_by is not null and new.approved_by = app_staff() then new.approved_by := null; end if;
    who := coalesce(new.approved_by, app_staff());
    if staff_role_rank(who, o.site_id) < role_rank(r.min_role) then
      raise exception '% needs a %', r.name, r.min_role using errcode = 'insufficient_privilege';
    end if;
    if r.needs_note and coalesce(length(trim(new.note)), 0) < 2 then
      raise exception '% needs a note (for example whose meal it is)', r.name using errcode = 'check_violation';
    end if;

    if r.scope = 'line' then
      if new.line_id is null or not exists (select 1 from order_line where id = new.line_id and order_id = o.id and status = 'active') then
        raise exception 'choose an item on this bill' using errcode = 'check_violation';
      end if;
      if exists (select 1 from order_discount where line_id = new.line_id and removed_at is null) then
        raise exception 'that item already has a discount' using errcode = 'check_violation';
      end if;
    else
      new.line_id := null;
    end if;

    -- The money comes from the rule, not the till.
    new.name := r.name;
    new.kind := r.kind;
    if r.kind = 'comp' then
      new.percent_bp := null; new.amount_pence := null;
    elsif r.kind = 'percent' then
      new.amount_pence := null;
      if not r.open then new.percent_bp := r.percent_bp;
      elsif new.percent_bp is null or new.percent_bp > r.max_bp then
        raise exception '% can be at most % percent', r.name, r.max_bp / 100.0 using errcode = 'check_violation';
      end if;
    else
      new.percent_bp := null;
      if new.amount_pence is null or new.amount_pence > r.max_pence then
        raise exception '% can be at most £%', r.name, to_char(r.max_pence / 100.0, 'FM999990.00') using errcode = 'check_violation';
      end if;
    end if;
    new.site_id := o.site_id;
    new.added_by := app_staff();
    new.added_at := now();
    new.removed_at := null; new.removed_by := null; new.removed_approved_by := null;
  else
    -- Only removal is possible, once, by someone allowed to give that discount.
    if (new.id, new.order_id, new.site_id, new.line_id, new.rule_id, new.name, new.kind, new.percent_bp, new.amount_pence,
        new.note, new.added_by, new.approved_by, new.added_at)
       is distinct from (old.id, old.order_id, old.site_id, old.line_id, old.rule_id, old.name, old.kind, old.percent_bp, old.amount_pence,
        old.note, old.added_by, old.approved_by, old.added_at) then
      raise exception 'discounts cannot be edited, only removed' using errcode = 'insufficient_privilege';
    end if;
    if old.removed_at is not null then raise exception 'already removed' using errcode = 'check_violation'; end if;
    if (select status from guest_order where id = old.order_id) <> 'open' then
      raise exception 'order is closed' using errcode = 'check_violation';
    end if;
    select * into r from discount_rule where id = old.rule_id;
    if new.removed_approved_by is not null and new.removed_approved_by = app_staff() then new.removed_approved_by := null; end if;
    who := coalesce(new.removed_approved_by, app_staff());
    if staff_role_rank(who, old.site_id) < role_rank(r.min_role) then
      raise exception 'removing % needs a %', r.name, r.min_role using errcode = 'insufficient_privilege';
    end if;
    new.removed_at := now();
    new.removed_by := app_staff();
  end if;
  return new;
end $$;
create trigger order_discount_guard before insert or update on order_discount for each row execute function order_discount_before();
create trigger order_discount_no_delete before delete on order_discount for each row execute function forbid_change();

-- ---------------------------------------------------------------- the money

-- Per active item: its price, the discount on it (its own plus its share of bill discounts),
-- and what the guest pays. Bill discounts are shared out by value, pennies left over going to
-- the largest items, so the shares always add up exactly.
create function order_line_amounts(p_order uuid)
returns table (line_id uuid, gross int, discount int, net int, service_exempt boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  with l as (
    select ol.id, ol.line_total_pence as gross, ol.service_charge_exempt
      from order_line ol where ol.order_id = p_order and ol.status = 'active'
  ), ld as (
    select l.id, l.gross, l.service_charge_exempt,
           least(l.gross, coalesce((
             select sum(case d.kind when 'comp' then l.gross
                                    when 'percent' then round(l.gross * d.percent_bp / 10000.0)::int
                                    else d.amount_pence end)
               from order_discount d where d.line_id = l.id and d.removed_at is null), 0))::int as own
      from l
  ), a as (
    select ld.*, ld.gross - ld.own as after from ld
  ), b as (
    select coalesce(sum(after), 0)::int as base from a
  ), bd as (
    select least(b.base,
             round(b.base * least(10000, coalesce(sum(d.percent_bp) filter (where d.kind = 'percent'), 0)) / 10000.0)::int
             + coalesce(sum(d.amount_pence) filter (where d.kind = 'amount'), 0))::int as total
      from b left join order_discount d on d.order_id = p_order and d.line_id is null and d.removed_at is null
     group by b.base
  ), s as (
    select a.*, b.base, bd.total,
           case when b.base = 0 then 0 else (bd.total::bigint * a.after / b.base)::int end as share,
           case when b.base = 0 then 0 else (bd.total::bigint * a.after % b.base) end as rem
      from a, b, bd
  ), r as (
    select s.*, (s.total - sum(s.share) over ()) as left_over,
           row_number() over (order by s.rem desc, s.after desc, s.id) as rn
      from s
  )
  select r.id, r.gross, (r.own + r.share + case when r.rn <= r.left_over then 1 else 0 end)::int,
         (r.after - r.share - case when r.rn <= r.left_over then 1 else 0 end)::int, r.service_charge_exempt
    from r
$$;

create function order_discount_total(p_order uuid) returns int language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(discount), 0)::int from order_line_amounts(p_order)
$$;

create or replace function order_service(p_order uuid) returns int language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(round((select coalesce(sum(net), 0) from order_line_amounts(p_order) where not service_exempt)
                        * o.service_charge_bp / 10000.0), 0)::int
    from guest_order o where o.id = p_order
$$;

create or replace function order_due(p_order uuid) returns int language sql stable security definer set search_path = public, pg_temp as $$
  select order_lines_total(p_order) - order_discount_total(p_order) + order_service(p_order)
$$;

-- A discount may not leave more paid than the bill.
create constraint trigger discount_keeps_paid_within_due after insert or update on order_discount
  deferrable initially immediate for each row execute function order_paid_not_above_due();

-- ---------------------------------------------------------------- journal

create function journal_discount() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('discount.added', new.site_id,
      jsonb_build_object('order', new.order_id, 'discount', new.id, 'rule', new.name, 'line', new.line_id,
                         'percent_bp', new.percent_bp, 'amount', new.amount_pence, 'note', new.note,
                         'bill_discount_now', order_discount_total(new.order_id)), new.approved_by);
  elsif new.removed_at is not null and old.removed_at is null then
    perform journal_write('discount.removed', new.site_id,
      jsonb_build_object('order', new.order_id, 'discount', new.id, 'rule', new.name), new.removed_approved_by);
  end if;
  return null;
end $$;
create trigger order_discount_journal after insert or update on order_discount for each row execute function journal_discount();

-- Rule changes in the back office: managers only, journaled.
create function discount_rule_guard() returns trigger language plpgsql as $$
begin
  if current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger discount_rule_admin before insert or update on discount_rule for each row execute function discount_rule_guard();
create trigger discount_rule_no_delete before delete on discount_rule for each row execute function forbid_change();

create function journal_discount_rule() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write(case when tg_op = 'INSERT' then 'discount_rule.created' else 'discount_rule.changed' end, null,
    jsonb_build_object('rule', new.id, 'code', new.code, 'name', new.name, 'kind', new.kind, 'scope', new.scope,
                       'percent_bp', new.percent_bp, 'open', new.open, 'max_bp', new.max_bp, 'max_pence', new.max_pence,
                       'min_role', new.min_role, 'active', new.active));
  return null;
end $$;
create trigger discount_rule_journal after insert or update on discount_rule for each row execute function journal_discount_rule();

alter table order_discount enable row level security;
create policy site_only on order_discount to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on order_discount to epos_app using (app_admin() is not null);

grant select on discount_rule to epos_app;
grant insert (code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, sort) on discount_rule to epos_app;
grant update (name, percent_bp, open, max_bp, max_pence, min_role, needs_note, active, sort) on discount_rule to epos_app;
grant select, insert on order_discount to epos_app;
grant update (removed_at, removed_by, removed_approved_by) on order_discount to epos_app;
grant execute on function order_line_amounts(uuid), order_discount_total(uuid) to epos_app;

-- Starting rules. Managers change them in the back office.
insert into discount_rule (code, name, kind, scope, percent_bp, open, max_bp, max_pence, min_role, needs_note, sort) values
  ('STAFF_MEAL', 'Staff meal 50%',        'percent', 'bill', 5000, false, null, null, 'supervisor', true,  10),
  ('COMP',       'Comp item (complaint)', 'comp',    'line', null, false, null, null, 'supervisor', true,  20),
  ('MANAGER_10', 'Manager 10% off',       'percent', 'bill', 1000, false, null, null, 'manager',    false, 30),
  ('PERCENT',    'Percent off bill',      'percent', 'bill', null, true,  5000, null, 'manager',    true,  40),
  ('MONEY_OFF',  'Money off bill',        'amount',  'bill', null, true,  null, 5000, 'manager',    true,  50);

-- ---------------------------------------------------------------- X and Z reads: discounts shown, VAT on what was paid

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
    'cash_pence', (select coalesce(sum(amount_pence), 0) from pay where tender = 'cash')
                  - (select coalesce(sum(amount_pence), 0) from rf where tender = 'cash'),
    'voids', (select jsonb_build_object('count', count(*), 'pence', coalesce(sum(line_total_pence), 0))
                from order_line where site_id = p_site and status = 'voided' and voided_at > p_from and voided_at <= p_to),
    'service_removed', (select count(*) from journal where site_id = p_site and event = 'order.service_removed' and at > p_from and at <= p_to),
    'no_sales', (select count(*) from journal where site_id = p_site and event = 'drawer.no_sale' and at > p_from and at <= p_to),
    'open_bills', (select count(*) from guest_order where site_id = p_site and status = 'open')
  )
$$;
revoke all on function trading_totals(smallint, timestamptz, timestamptz) from public;
