-- Hotel stays: a room bill opened at check-in with a card hold (pre-authorisation) taken on
-- the Dojo card machine, and the bill paid from that hold at check-out.
--
--  * A room bill is one open bill per room, named by the room, with the guest's name. Room
--    charges and anything the guest has during the stay go on it.
--  * At check-in the card machine holds an amount (Dojo pre-authorisation: nothing is taken
--    yet). Dojo lets a hold go after at most 7 days; the hold here is set to the stay plus a
--    day, up to 6 days.
--  * At check-out the till takes from the hold what the bill comes to. If the bill is more
--    than the hold, the hold is raised first; if Dojo will not raise it, the rest is paid the
--    usual way. Dojo gives back the part of the hold that is not taken.
--  * A payment from a hold is only recorded once Dojo has confirmed the capture, for that
--    bill, never more than is owed. Letting a hold go without taking it needs a manager.

alter table guest_order drop constraint guest_order_order_type_check;
alter table guest_order add constraint guest_order_order_type_check check (order_type in ('table', 'bar', 'takeaway', 'room'));
alter table guest_order add column room_guest text check (room_guest is null or length(room_guest) between 2 and 80);
alter table guest_order add column room_booking_ref text check (room_booking_ref is null or room_booking_ref ~ '^[\w ./#-]{3,60}$');
alter table guest_order add constraint room_bills_named check (order_type <> 'room' or (table_label is not null and room_guest is not null));
grant insert (room_guest, room_booking_ref) on guest_order to epos_app;
create unique index guest_order_one_open_per_room on guest_order (site_id, lower(table_label)) where status = 'open' and order_type = 'room';

-- ---------------------------------------------------------------- holds

create table card_hold (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references guest_order,
  site_id              smallint not null references site,
  device_id            uuid not null references device,
  staff_id             bigint not null references staff,
  asked_pence          int not null check (asked_pence between 100 and 1000000),
  held_pence           int not null default 0 check (held_pence >= 0),
  captured_pence       int not null default 0 check (captured_pence >= 0),
  terminal_id          text not null,
  payment_intent_id    text not null unique check (payment_intent_id ~ '^[A-Za-z0-9_-]{1,120}$'),
  terminal_session_id  text,
  status               text not null default 'started'
                         check (status in ('started', 'signature', 'held', 'declined', 'cancelled', 'failed', 'taken', 'released')),
  expires_at           timestamptz not null,
  detail               text check (detail is null or length(detail) <= 200),
  released_by          bigint references staff,
  release_reason       text check (release_reason is null or length(release_reason) between 3 and 140),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  check (captured_pence <= greatest(held_pence, asked_pence)),
  check (status <> 'released' or (released_by is not null and release_reason is not null))
);
create index card_hold_order on card_hold (order_id);
-- One hold per room bill at a time.
create unique index card_hold_one_live on card_hold (order_id) where status in ('started', 'signature', 'held');

create function card_hold_before() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if app_staff() is null or app_device() is null then
      raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
    end if;
    if (select order_type from guest_order where id = new.order_id) is distinct from 'room'
       or (select status from guest_order where id = new.order_id) <> 'open' then
      raise exception 'card holds are for open room bills' using errcode = 'check_violation';
    end if;
    if (select training from guest_order where id = new.order_id) then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    end if;
    new.staff_id := app_staff(); new.device_id := app_device();
    new.status := 'started'; new.held_pence := 0; new.captured_pence := 0;
    new.released_by := null; new.release_reason := null; new.created_at := now();
  else
    if (new.id, new.order_id, new.site_id, new.device_id, new.staff_id, new.asked_pence, new.terminal_id, new.payment_intent_id, new.expires_at, new.created_at)
       is distinct from (old.id, old.order_id, old.site_id, old.device_id, old.staff_id, old.asked_pence, old.terminal_id, old.payment_intent_id, old.expires_at, old.created_at) then
      raise exception 'card holds cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status in ('declined', 'cancelled', 'failed', 'taken', 'released') and new.status <> old.status then
      raise exception 'a finished card hold cannot change' using errcode = 'insufficient_privilege';
    end if;
    if new.captured_pence < old.captured_pence then
      raise exception 'what was taken from a hold cannot go down' using errcode = 'insufficient_privilege';
    end if;
    if new.status = 'released' and old.status <> 'released' then
      if new.released_by is null or not staff_is_manager(new.released_by, old.site_id) then
        raise exception 'letting a card hold go needs a manager' using errcode = 'insufficient_privilege';
      end if;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger card_hold_guard before insert or update on card_hold for each row execute function card_hold_before();
create trigger card_hold_no_delete before delete on card_hold for each row execute function forbid_change();
alter table card_hold enable row level security;
create policy site_only on card_hold to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on card_hold to epos_app using (app_admin() is not null);
grant select, insert on card_hold to epos_app;
grant update (terminal_session_id, status, detail, held_pence, captured_pence, released_by, release_reason) on card_hold to epos_app;

create function journal_card_hold() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status or new.held_pence is distinct from old.held_pence then
    perform journal_write('hold.' || new.status, new.site_id, jsonb_build_object(
      'hold', new.id, 'order', new.order_id, 'asked', new.asked_pence, 'held', new.held_pence, 'taken', new.captured_pence,
      'intent', new.payment_intent_id, 'expires', new.expires_at, 'detail', new.detail, 'reason', new.release_reason),
      new.released_by);
  end if;
  return null;
end $$;
create trigger card_hold_journal after insert or update on card_hold for each row execute function journal_card_hold();

-- One capture from a hold. Its row exists before Dojo is asked, so a retry uses the same key.
create table card_hold_capture (
  id            uuid primary key default gen_random_uuid(),
  hold_id       uuid not null references card_hold,
  order_id      uuid not null references guest_order,
  site_id       smallint not null references site,
  amount_pence  int not null check (amount_pence > 0),
  capture_id    text unique check (capture_id is null or capture_id ~ '^[A-Za-z0-9_-]{1,120}$'),
  status        text not null default 'started' check (status in ('started', 'done', 'failed')),
  detail        text check (detail is null or length(detail) <= 200),
  staff_id      bigint not null references staff,
  created_at    timestamptz not null default now(),
  check (status <> 'done' or capture_id is not null)
);
create unique index card_hold_capture_one_live on card_hold_capture (hold_id) where status = 'started';

create function card_hold_capture_before() returns trigger language plpgsql as $$
declare
  h card_hold%rowtype;
begin
  if tg_op = 'INSERT' then
    select * into h from card_hold where id = new.hold_id for update;
    if h.status <> 'held' then raise exception 'that card hold cannot be used' using errcode = 'check_violation'; end if;
    if h.order_id <> new.order_id then raise exception 'that card hold is for another bill' using errcode = 'insufficient_privilege'; end if;
    if new.amount_pence > order_due(new.order_id) - order_paid(new.order_id) then
      raise exception 'that is more than is owed' using errcode = 'check_violation';
    end if;
    if new.amount_pence > h.held_pence then raise exception 'that is more than is held' using errcode = 'check_violation'; end if;
    new.staff_id := app_staff(); new.site_id := h.site_id; new.status := 'started'; new.capture_id := null; new.created_at := now();
  else
    if (new.id, new.hold_id, new.order_id, new.site_id, new.amount_pence, new.staff_id, new.created_at)
       is distinct from (old.id, old.hold_id, old.order_id, old.site_id, old.amount_pence, old.staff_id, old.created_at)
       or old.status <> 'started' then
      raise exception 'captures cannot be edited' using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end $$;
create trigger card_hold_capture_guard before insert or update on card_hold_capture for each row execute function card_hold_capture_before();
create trigger card_hold_capture_no_delete before delete on card_hold_capture for each row execute function forbid_change();
alter table card_hold_capture enable row level security;
create policy site_only on card_hold_capture to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert on card_hold_capture to epos_app;
grant update (capture_id, status, detail) on card_hold_capture to epos_app;

-- A card payment is one Dojo confirmed: a card machine payment, or a capture from a hold.
create unique index payment_card_ref_once on payment (provider_ref) where tender = 'card';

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
          and a.status = 'approved' and a.amount_pence = new.amount_pence
          and a.gratuity_pence = new.gratuity_pence)
     and not exists (
       select 1 from card_hold_capture c
        where c.order_id = new.order_id and c.capture_id = new.provider_ref and c.status = 'done'
          and c.amount_pence = new.amount_pence and new.gratuity_pence = 0) then
    raise exception 'card payments must come from a card machine payment confirmed by Dojo' using errcode = 'insufficient_privilege';
  end if;
  if new.tender <> 'card' and exists (
       select 1 from card_attempt a where a.order_id = new.order_id and a.status in ('started', 'signature', 'unknown')) then
    raise exception 'the card machine is taking a payment on this bill' using errcode = 'check_violation';
  end if;
  if exists (select 1 from card_hold h where h.order_id = new.order_id and h.status in ('started', 'signature')) then
    raise exception 'the card machine is taking a hold on this bill' using errcode = 'check_violation';
  end if;
  new.taken_by := app_staff();
  new.taken_device := app_device();
  new.site_id := o.site_id;
  new.taken_at := now();
  return new;
end $$;

-- The Dojo payment behind a card payment, for refunds (a hold's capture refunds on its hold).
create function payment_card_intent(p_payment uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select h.payment_intent_id from card_hold_capture c join card_hold h on h.id = c.hold_id
                    where c.capture_id = p.provider_ref), p.provider_ref)
    from payment p where p.id = p_payment
$$;
grant execute on function payment_card_intent(uuid) to epos_app;

-- A room bill cannot close while its hold is still held and nothing was taken: let it go first.
create function room_close_check() returns trigger language plpgsql as $$
begin
  if new.status = 'closed' and old.status = 'open' and old.order_type = 'room'
     and exists (select 1 from card_hold where order_id = old.id and status in ('started', 'signature', 'held')) then
    raise exception 'this room has a card hold: take the bill from it, or a manager lets it go' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger guest_order_room_close before update on guest_order for each row execute function room_close_check();

-- For the back office: holds that are live, with how long they have left.
create function card_holds_live() returns table (id uuid, site text, room text, guest text, held int, expires_at timestamptz, status text, opened timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  return query
    select h.id, s.code, o.table_label, o.room_guest, h.held_pence, h.expires_at, h.status, h.created_at
      from card_hold h join guest_order o on o.id = h.order_id join site s on s.id = h.site_id
     where h.status in ('started', 'signature', 'held') order by h.expires_at;
end $$;
revoke all on function card_holds_live() from public;
grant execute on function card_holds_live() to epos_app;
