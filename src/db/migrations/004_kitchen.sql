-- Kitchen screens.
--
--  * Devices are tills or kitchen screens. A kitchen screen never signs anyone in and
--    can never take orders or money; it can only read its site's food and mark it done.
--  * Each product goes to a station (kitchen or bar), so the kitchen sees food, not drinks.
--  * "Done" is set once by the database and cannot be undone or used to change anything else.

alter table device
  add column kind text not null default 'till' check (kind in ('till', 'kitchen')),
  add column station text check (station in ('kitchen', 'bar')),
  add constraint kitchen_has_station check ((kind = 'kitchen') = (station is not null));

alter table product
  add column station text not null default 'kitchen' check (station in ('kitchen', 'bar', 'none'));
update product set station = 'bar' where default_course = 'drinks';

alter table order_line
  add column done_at timestamptz,
  add constraint done_after_away check (done_at is null or away_at is not null);

create or replace function order_line_before_update() returns trigger language plpgsql as $$
begin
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


grant update (done_at) on order_line to epos_app;
