-- Standard float carried over automatically.
--
-- Each site has a standard float (set by a manager in Sites & receipts). At the Z read the
-- counted cash includes the float; the float stays in the drawer (or all the cash, if there is
-- less than the float) and the rest is banked. The float left is recorded at once as the next
-- trading period's opening float, so nobody has to enter it in the morning.

alter table site add column float_pence int not null default 0 check (float_pence between 0 and 1000000);
grant update (float_pence) on site to epos_app;

alter table z_report add column float_left int not null default 0 check (float_left >= 0);
alter table z_report add column to_bank int not null default 0;

alter table cash_movement add column carried_from_z bigint references z_report;
create unique index cash_movement_one_carry on cash_movement (carried_from_z) where carried_from_z is not null;

-- Carried floats come only from the Z read (below); they start the next period, a moment
-- after the Z read closes the last one.
create or replace function cash_movement_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  in_drawer int;
begin
  if app_staff() is null or app_device() is null or app_site() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  if new.approved_by = app_staff() then new.approved_by := null; end if;
  if not staff_can_approve(coalesce(new.approved_by, app_staff()), app_site()) then
    raise exception 'cash in or out of the drawer needs a supervisor or manager' using errcode = 'insufficient_privilege';
  end if;
  new.site_id := app_site();
  new.staff_id := app_staff();
  new.device_id := app_device();
  if new.carried_from_z is not null then
    if current_setting('app.z_carry', true) is distinct from new.carried_from_z::text or new.kind <> 'float' then
      raise exception 'carried floats come only from the Z read' using errcode = 'insufficient_privilege';
    end if;
    new.at := now() + interval '1 millisecond';
  else
    new.at := now();
  end if;
  if new.kind in ('lift', 'paid_out') then
    perform pg_advisory_xact_lock(7304, new.site_id);
    in_drawer := (trading_totals(new.site_id, period_start(new.site_id), now())->>'cash_pence')::int;
    if new.amount_pence > in_drawer then
      raise exception 'only % should be in the drawer', to_char(greatest(in_drawer, 0) / 100.0, 'FM£999990.00')
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;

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
  perform pg_advisory_xact_lock(7303, s);
  if exists (select 1 from guest_order where site_id = s and status = 'open') then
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

create or replace function journal_site() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('site.changed', new.id, jsonb_build_object(
    'legal_name', new.legal_name, 'address', new.address, 'vat_number', new.vat_number,
    'service_charge_bp', new.service_charge_bp, 'old_service_charge_bp', old.service_charge_bp,
    'float_pence', new.float_pence, 'old_float_pence', old.float_pence,
    'logo_changed', new.logo_bitmap is distinct from old.logo_bitmap,
    'logo', case when new.logo_bitmap is null then null else new.logo_width || 'x' || new.logo_height end));
  return null;
end $$;

-- The till's Cash screen also shows the site's standard float.
create or replace function cash_position() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare t jsonb;
begin
  if app_site() is null or not staff_can_approve(app_staff(), app_site()) then
    raise exception 'cash figures are for supervisors and managers' using errcode = 'insufficient_privilege';
  end if;
  t := trading_totals(app_site(), period_start(app_site()), now());
  return jsonb_build_object('in_drawer_pence', t->'cash_pence', 'float_pence', t->'float_pence', 'cash_sales_pence', t->'cash_sales_pence',
                            'lifts_pence', t->'lifts_pence', 'paid_outs_pence', t->'paid_outs_pence', 'period_start', period_start(app_site()),
                            'standard_float_pence', (select float_pence from site where id = app_site()));
end $$;
