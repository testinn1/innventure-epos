-- Courses (send, hold, call away), item notes and service charge.
--
-- Rules the database enforces:
--  * A sent line's course can no longer be changed once its course has been called away.
--  * A note can be added or changed only before the line is sent to the kitchen.
--  * Sent and called-away times are set by the database, once, and never moved back.
--  * Service charge is set from the site when a table bill opens. It can only be removed,
--    never raised or edited, and removing it needs a reason and a supervisor or manager.
--  * Money taken can never exceed the bill, whatever is voided or removed after payment.

-- ---------------------------------------------------------------- columns

alter table order_line
  add column sent_at timestamptz,
  add column away_at timestamptz,
  add constraint away_after_send check (away_at is null or sent_at is not null);

alter table guest_order
  add column service_charge_bp int not null default 0 check (service_charge_bp between 0 and 2500),
  add column service_removed_by bigint references staff,
  add column service_removed_approved_by bigint references staff,
  add column service_removed_reason text
    check (service_removed_reason is null or length(service_removed_reason) between 3 and 140);

-- ---------------------------------------------------------------- money

create function order_lines_total(p_order uuid) returns int language sql stable as $$
  select coalesce(sum(line_total_pence), 0)::int from order_line where order_id = p_order and status = 'active'
$$;

-- Service charge on items that are not exempt, rounded to the nearest penny.
create function order_service(p_order uuid) returns int language sql stable as $$
  select coalesce(round(sum(l.line_total_pence) * o.service_charge_bp / 10000.0), 0)::int
    from guest_order o left join order_line l
      on l.order_id = o.id and l.status = 'active' and not l.service_charge_exempt
   where o.id = p_order
   group by o.service_charge_bp
$$;

create or replace function order_due(p_order uuid) returns int language sql stable as $$
  select order_lines_total(p_order) + order_service(p_order)
$$;

-- ---------------------------------------------------------------- opening a bill

create or replace function guest_order_before_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  new.opened_by := app_staff();
  new.opened_device := app_device();
  new.opened_at := now();
  new.status := 'open';
  new.closed_by := null;
  new.closed_at := null;
  -- Table service carries the site's service charge; bar and takeaway do not.
  new.service_charge_bp := case when new.order_type = 'table'
    then (select service_charge_bp from site where id = new.site_id) else 0 end;
  new.service_removed_by := null;
  new.service_removed_approved_by := null;
  new.service_removed_reason := null;
  return new;
end $$;

create or replace function guest_order_before_update() returns trigger language plpgsql as $$
begin
  if old.status <> 'open' then
    raise exception 'a closed order cannot be changed' using errcode = 'insufficient_privilege';
  end if;
  if (new.id, new.site_id, new.order_type, new.table_label, new.opened_by, new.opened_device, new.opened_at)
     is distinct from
     (old.id, old.site_id, old.order_type, old.table_label, old.opened_by, old.opened_device, old.opened_at) then
    raise exception 'order details cannot be edited' using errcode = 'insufficient_privilege';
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

-- ---------------------------------------------------------------- lines

create or replace function order_line_before_update() returns trigger language plpgsql as $$
begin
  if (select status from guest_order where id = old.order_id) <> 'open' then
    raise exception 'order is closed' using errcode = 'check_violation';
  end if;
  if app_staff() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  -- What was sold, at what price, by whom, can never change.
  if (new.id, new.order_id, new.site_id, new.product_id, new.plu, new.name, new.qty, new.unit_price_pence,
      new.vat_code, new.vat_rate_bp, new.service_charge_exempt, new.added_by, new.added_device, new.added_at,
      new.idempotency_key)
     is distinct from
     (old.id, old.order_id, old.site_id, old.product_id, old.plu, old.name, old.qty, old.unit_price_pence,
      old.vat_code, old.vat_rate_bp, old.service_charge_exempt, old.added_by, old.added_device, old.added_at,
      old.idempotency_key) then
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

-- ---------------------------------------------------------------- money taken never exceeds the bill

create function order_paid_not_above_due() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target uuid;
begin
  if tg_table_name = 'guest_order' then target := new.id; else target := new.order_id; end if;
  if order_paid(target) > order_due(target) then
    raise exception 'that would leave more paid than the bill; refund first' using errcode = 'check_violation';
  end if;
  return null;
end $$;

create constraint trigger line_keeps_paid_within_due after update on order_line
  deferrable initially immediate for each row execute function order_paid_not_above_due();
create constraint trigger order_keeps_paid_within_due after update on guest_order
  deferrable initially immediate for each row execute function order_paid_not_above_due();

-- ---------------------------------------------------------------- journal

create or replace function journal_order() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('order.open', new.site_id,
      jsonb_build_object('order', new.id, 'type', new.order_type, 'table', new.table_label,
                         'service_bp', new.service_charge_bp));
    return null;
  end if;
  if new.service_charge_bp = 0 and old.service_charge_bp <> 0 then
    perform journal_write('order.service_removed', new.site_id, jsonb_build_object(
      'order', new.id, 'was_bp', old.service_charge_bp, 'reason', new.service_removed_reason,
      'removed_by', new.service_removed_by), new.service_removed_approved_by);
  end if;
  if new.status = 'closed' and old.status = 'open' then
    perform journal_write('order.close', new.site_id, jsonb_build_object(
      'order', new.id, 'items', order_lines_total(new.id), 'service', order_service(new.id),
      'total', order_due(new.id), 'paid', order_paid(new.id)));
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------- grants

grant update (course, note, sent_at, away_at) on order_line to epos_app;
grant update (service_charge_bp, service_removed_approved_by, service_removed_reason) on guest_order to epos_app;
grant execute on function order_lines_total(uuid), order_service(uuid) to epos_app;
