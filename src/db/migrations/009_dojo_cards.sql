-- Card payments through Dojo card machines.
--
--  * Each till can be linked to one Dojo card machine (chosen by a manager).
--  * Every card payment starts as a card attempt: the server creates a Dojo payment intent
--    and sends it to the machine. Only once the server has confirmed with Dojo that the
--    payment intent was captured, for exactly that amount, is the attempt marked approved.
--  * The database refuses any card payment that does not match an approved attempt for the
--    same bill, the same amount and the same Dojo payment intent, and each intent can only
--    ever settle one payment. So the till can never just say "card, £40".

alter table device add column dojo_terminal_id text check (dojo_terminal_id is null or dojo_terminal_id ~ '^[A-Za-z0-9_-]{1,80}$');

create or replace function device_admin_update() returns trigger language plpgsql as $$
begin
  if (new.name, new.site_id, new.kind, new.station, new.revoked_at, new.receipt_printer_id, new.dojo_terminal_id)
     is distinct from (old.name, old.site_id, old.kind, old.station, old.revoked_at, old.receipt_printer_id, old.dojo_terminal_id)
     and current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

create table card_attempt (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references guest_order,
  site_id              smallint not null references site,
  device_id            uuid not null references device,
  staff_id             bigint not null references staff,
  amount_pence         int not null check (amount_pence > 0),
  terminal_id          text not null,
  payment_intent_id    text not null unique check (payment_intent_id ~ '^[A-Za-z0-9_-]{1,120}$'),
  terminal_session_id  text,
  status               text not null default 'started'
                         check (status in ('started', 'signature', 'approved', 'declined', 'cancelled', 'failed')),
  detail               text check (detail is null or length(detail) <= 200),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  check (status <> 'approved' or terminal_session_id is not null)
);
create index card_attempt_order on card_attempt (order_id);
-- Only one card machine payment can be in progress on a bill at a time.
create unique index card_attempt_one_live on card_attempt (order_id) where status in ('started', 'signature');

create function card_attempt_before() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if app_staff() is null or app_device() is null then
      raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
    end if;
    new.staff_id := app_staff();
    new.device_id := app_device();
    new.status := 'started';
    new.created_at := now();
  else
    -- What was asked for never changes; only the outcome moves on, and a finished attempt stays finished.
    if (new.id, new.order_id, new.site_id, new.device_id, new.staff_id, new.amount_pence, new.terminal_id, new.payment_intent_id)
       is distinct from (old.id, old.order_id, old.site_id, old.device_id, old.staff_id, old.amount_pence, old.terminal_id, old.payment_intent_id) then
      raise exception 'card attempts cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status in ('approved', 'declined', 'cancelled', 'failed') and new.status <> old.status then
      raise exception 'a finished card attempt cannot change' using errcode = 'insufficient_privilege';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger card_attempt_guard before insert or update on card_attempt for each row execute function card_attempt_before();
create trigger card_attempt_no_delete before delete on card_attempt for each row execute function forbid_change();

alter table card_attempt enable row level security;
create policy site_only on card_attempt to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on card_attempt to epos_app using (app_admin() is not null);

-- A card payment must match an approved attempt: same bill, same amount, same Dojo intent.
create or replace function payment_before_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o guest_order%rowtype;
  remaining int;
begin
  select * into o from guest_order where id = new.order_id for update;
  if not found then raise exception 'order not found' using errcode = 'foreign_key_violation'; end if;
  if o.status <> 'open' then raise exception 'order is closed' using errcode = 'check_violation'; end if;
  remaining := order_due(o.id) - order_paid(o.id);
  if new.amount_pence > remaining then
    raise exception 'payment is more than the amount due' using errcode = 'check_violation';
  end if;
  if app_staff() is null or app_device() is null then
    raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
  end if;
  if new.tender = 'card' and not exists (
       select 1 from card_attempt a
        where a.order_id = new.order_id and a.payment_intent_id = new.provider_ref
          and a.status = 'approved' and a.amount_pence = new.amount_pence) then
    raise exception 'card payments must come from a card machine payment confirmed by Dojo' using errcode = 'insufficient_privilege';
  end if;
  -- While the card machine is taking a payment, nothing else may pay this bill, or the card
  -- could end up paying more than is owed.
  if new.tender <> 'card' and exists (
       select 1 from card_attempt a where a.order_id = new.order_id and a.status in ('started', 'signature')) then
    raise exception 'the card machine is taking a payment on this bill' using errcode = 'check_violation';
  end if;
  new.taken_by := app_staff();
  new.taken_device := app_device();
  new.site_id := o.site_id;
  new.taken_at := now();
  return new;
end $$;

-- The API may now also record card machine outcomes in the journal.
create or replace function journal_app_event(p_event text, p_data jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_event not in ('auth.login', 'auth.logout', 'auth.pin_failed', 'auth.device_locked',
                     'device.enrolled', 'drawer.no_sale', 'approval.refused',
                     'card.started', 'card.declined', 'card.cancelled', 'card.failed', 'card.signature') then
    raise exception 'event % cannot be written by the API', p_event using errcode = 'insufficient_privilege';
  end if;
  perform journal_write(p_event, app_site(), p_data);
end $$;

grant select, insert on card_attempt to epos_app;
grant update (terminal_session_id, status, detail) on card_attempt to epos_app;
grant update (dojo_terminal_id) on device to epos_app;

-- Which card machine a till uses is recorded in the journal, with the manager who changed it.
create or replace function journal_device() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('device.created', new.site_id, jsonb_build_object('device', new.id, 'name', new.name, 'kind', new.kind));
  elsif new.revoked_at is not null and old.revoked_at is null then
    perform journal_write('device.revoked', new.site_id, jsonb_build_object('device', new.id, 'name', new.name));
  end if;
  if tg_op = 'UPDATE' and new.dojo_terminal_id is distinct from old.dojo_terminal_id then
    perform journal_write('device.card_machine', new.site_id, jsonb_build_object(
      'device', new.id, 'name', new.name, 'from', old.dojo_terminal_id, 'to', new.dojo_terminal_id));
  end if;
  return null;
end $$;
