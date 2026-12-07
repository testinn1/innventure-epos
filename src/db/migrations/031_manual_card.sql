-- Card payments taken on the card machine by itself (Dojo standalone mode on its own 4G), for
-- when the till cannot reach Dojo: the internet is down, or Dojo's link to the machine is.
--
--  * Recorded by a manager (signed in, or their PIN), with the machine's receipt reference and
--    the last 4 digits of the card. Not on training bills. The same machine receipt cannot be
--    recorded twice at a site.
--  * Counted as card takings (not cash) everywhere: X and Z reads, IndiCater, Workforce.
--  * Matched later in Home Office against Dojo's own list of transactions (dojo_match); any
--    manual card payment Dojo has no record of is flagged.
--  * Refunds: given back on the card machine by hand, so the refund is recorded as done at once,
--    with a manager's approval like any refund.

alter table payment drop constraint payment_tender_check;
alter table payment add constraint payment_tender_check
  check (tender in ('cash', 'card', 'card_manual', 'giftcard', 'prepaid', 'elsewhere', 'room'));
alter table refund drop constraint refund_tender_check;
alter table refund add constraint refund_tender_check
  check (tender in ('cash', 'card', 'card_manual', 'giftcard', 'prepaid', 'elsewhere', 'room'));

-- The card machine's receipt reference (an auth code repeats between machines and over time, so
-- it is not the payment's provider_ref, which must be unique everywhere).
alter table payment add column card_last4 text check (card_last4 is null or card_last4 ~ '^[0-9]{4}$');
alter table payment add column card_ref text check (card_ref is null or card_ref ~ '^[A-Z0-9/-]{4,30}$');
alter table payment add constraint manual_card_has_details
  check (tender <> 'card_manual' or (card_last4 is not null and card_ref is not null and approved_by is not null));
create unique index payment_manual_card_once on payment (site_id, card_ref, card_last4) where tender = 'card_manual';

-- Paid elsewhere was the only payment with an approver; manual card has one too.
create or replace function payment_elsewhere_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.tender = 'elsewhere' then
    if new.approved_by is null and staff_role_rank(app_staff(), new.site_id) < 2 then
      raise exception 'paid elsewhere needs a supervisor or manager' using errcode = 'insufficient_privilege';
    end if;
    if new.approved_by is not null and (new.approved_by = app_staff() or staff_role_rank(new.approved_by, new.site_id) < 2) then
      raise exception 'that person cannot approve this' using errcode = 'insufficient_privilege';
    end if;
    if length(trim(new.provider_ref)) < 3 then
      raise exception 'give the booking reference' using errcode = 'check_violation';
    end if;
    if new.amount_pence > order_elsewhere_left(new.order_id) then
      raise exception 'paid elsewhere can only cover the accommodation on this bill' using errcode = 'check_violation';
    end if;
    if new.tendered_pence <> new.amount_pence then
      raise exception 'paid elsewhere is for the exact amount' using errcode = 'check_violation';
    end if;
  elsif new.tender = 'card_manual' then
    null; -- checked by payment_zz_manual_card
  elsif new.paid_via is not null or new.approved_by is not null then
    raise exception 'only paid elsewhere has these details' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create function payment_manual_card_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.tender = 'card_manual' then
    if not staff_is_manager(new.approved_by, new.site_id) then
      raise exception 'a card taken on the card machine by itself must be recorded by a manager' using errcode = 'insufficient_privilege';
    end if;
    if new.card_last4 is null or new.card_last4 !~ '^[0-9]{4}$' then
      raise exception 'give the last 4 digits of the card' using errcode = 'check_violation';
    end if;
    new.card_ref := upper(trim(coalesce(new.card_ref, '')));
    if new.card_ref !~ '^[A-Z0-9/-]{4,30}$' then
      raise exception 'give the reference from the card machine receipt' using errcode = 'check_violation';
    end if;
    new.provider_ref := 'manual:' || new.id;
    if new.tendered_pence <> new.amount_pence or new.gratuity_pence <> 0 then
      raise exception 'a card payment is for the exact amount' using errcode = 'check_violation';
    end if;
    if new.paid_via is not null then
      raise exception 'only paid elsewhere has these details' using errcode = 'check_violation';
    end if;
  elsif new.card_last4 is not null or new.card_ref is not null then
    raise exception 'only a card taken on the card machine by itself has these details' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger payment_zz_manual_card before insert on payment for each row execute function payment_manual_card_check();

create function journal_manual_card() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('payment.card_manual', new.site_id, jsonb_build_object(
    'order', new.order_id, 'payment', new.id, 'amount', new.amount_pence,
    'reference', new.card_ref, 'last4', new.card_last4), new.approved_by);
  return null;
end $$;
create trigger payment_manual_card_journal after insert on payment for each row
  when (new.tender = 'card_manual') execute function journal_manual_card();

-- Refunds: as 028, plus a manual card refund is done at once (given back on the card machine).
create or replace function refund_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p payment%rowtype;
  o guest_order%rowtype;
  already int;
begin
  if tg_op = 'INSERT' then
    select * into p from payment where id = new.payment_id for update;
    if not found or p.order_id <> new.order_id then raise exception 'payment not found' using errcode = 'foreign_key_violation'; end if;
    select * into o from guest_order where id = p.order_id for update;
    if o.site_id <> app_site() then raise exception 'payment not found' using errcode = 'foreign_key_violation'; end if;
    if new.on_open then
      if o.status <> 'open' then raise exception 'that bill is closed: refund it instead' using errcode = 'check_violation'; end if;
      if new.amount_pence > order_paid(o.id) - order_due(o.id) then
        raise exception 'that is more than the customer has overpaid' using errcode = 'check_violation';
      end if;
    elsif o.status <> 'closed' then
      raise exception 'refunds are for closed bills; void the item on an open bill instead' using errcode = 'check_violation';
    end if;
    if app_staff() is null or app_device() is null then
      raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
    end if;
    if not staff_is_manager(new.approved_by, o.site_id) then
      raise exception 'a refund needs a manager''s approval' using errcode = 'insufficient_privilege';
    end if;
    select coalesce(sum(amount_pence), 0) into already from refund where payment_id = p.id and status <> 'failed';
    if already + new.amount_pence > p.amount_pence then
      raise exception 'that is more than is left to refund on this payment' using errcode = 'check_violation';
    end if;
    new.site_id := o.site_id;
    new.tender := p.tender;
    new.requested_by := app_staff();
    new.device_id := app_device();
    new.created_at := now();
    new.provider_refund_id := null;
    -- Cash leaves the drawer at once, and a manual card refund is given on the card machine by
    -- hand; card, gift card and prepaid wait for the provider.
    if p.tender in ('cash', 'card_manual') then new.status := 'done'; new.done_at := now(); else new.status := 'pending'; new.done_at := null; end if;
  else
    if (new.id, new.order_id, new.payment_id, new.site_id, new.tender, new.amount_pence, new.reason,
        new.requested_by, new.approved_by, new.device_id, new.created_at, new.on_open)
       is distinct from (old.id, old.order_id, old.payment_id, old.site_id, old.tender, old.amount_pence, old.reason,
        old.requested_by, old.approved_by, old.device_id, old.created_at, old.on_open) then
      raise exception 'refunds cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status <> 'pending' and new.status is distinct from old.status then
      raise exception 'a finished refund cannot change' using errcode = 'insufficient_privilege';
    end if;
    if new.status = 'done' and old.status = 'pending' then new.done_at := now(); end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------- matching against Dojo
-- Cloud only (Home Office): Dojo's own transaction list, uploaded from the Dojo portal, and the
-- result of matching each manual card payment against it. Not part of a site's data.

create table dojo_txn (
  id            bigint generated always as identity primary key,
  site_id       smallint references site,
  at            timestamptz not null,
  amount_pence  int not null,
  last4         text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  reference     text,
  terminal      text,
  kind          text not null default 'sale' check (kind in ('sale', 'refund')),
  uploaded_by   bigint,
  uploaded_at   timestamptz not null default now(),
  unique nulls not distinct (at, amount_pence, last4, reference)
);
create index dojo_txn_at on dojo_txn (at);

create table dojo_match (
  payment_id    uuid primary key references payment,
  dojo_txn_id   bigint unique references dojo_txn,
  status        text not null check (status in ('matched', 'checked')),
  note          text,
  by_admin      bigint,
  at            timestamptz not null default now()
);

alter table dojo_txn enable row level security;
alter table dojo_match enable row level security;
create policy admin_all on dojo_txn to epos_app using (app_admin() is not null) with check (app_admin() is not null);
create policy admin_all on dojo_match to epos_app using (app_admin() is not null) with check (app_admin() is not null);
grant select, insert, delete on dojo_txn to epos_app;
grant select, insert, update, delete on dojo_match to epos_app;

-- Manual card payments with how each was matched, for Home Office.
create function manual_card_report(p_site text, p_from date, p_to date)
returns table (payment_id uuid, at timestamptz, site text, bill text, pence int, reference text, last4 text,
               manager text, staff text, status text, dojo_at timestamptz, dojo_ref text, note text, checked_by text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  if p_to - p_from > 93 then raise exception 'choose up to three months' using errcode = 'check_violation'; end if;
  return query
    select p.id, p.taken_at, s.code, s.code || '-' || o.bill_no, p.amount_pence, p.card_ref, p.card_last4,
           ap.display_name, st.display_name,
           coalesce(m.status, case when p.taken_at < now() - interval '2 days' then 'missing' else 'waiting' end),
           t.at, t.reference, m.note, au.display_name
      from payment p join guest_order o on o.id = p.order_id join site s on s.id = p.site_id
      join staff st on st.id = p.taken_by left join staff ap on ap.id = p.approved_by
      left join dojo_match m on m.payment_id = p.id left join dojo_txn t on t.id = m.dojo_txn_id
      left join admin_user au on au.id = m.by_admin
     where p.tender = 'card_manual'
       and (p_site is null or s.code = p_site)
       and p.taken_at >= (p_from::timestamp at time zone 'Europe/London') and p.taken_at < ((p_to + 1)::timestamp at time zone 'Europe/London')
     order by p.taken_at;
end $$;
revoke all on function manual_card_report(text, date, date) from public;
grant execute on function manual_card_report(text, date, date) to epos_app;

-- Matches each unmatched manual card payment to a Dojo sale: same amount, same last 4 digits
-- (when Dojo's list has them), taken up to 3 hours before it was recorded or 15 minutes after;
-- the closest in time wins, and a sale with the same reference wins outright. Returns how many.
create function dojo_match_auto() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p record;
  best bigint;
  n int := 0;
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  for p in select * from payment where tender = 'card_manual' and id not in (select payment_id from dojo_match) order by taken_at loop
    select t.id into best from dojo_txn t
     where t.kind = 'sale' and t.amount_pence = p.amount_pence
       and (t.last4 is null or t.last4 = p.card_last4)
       and t.at between p.taken_at - interval '3 hours' and p.taken_at + interval '15 minutes'
       and t.id not in (select dojo_txn_id from dojo_match where dojo_txn_id is not null)
     order by (upper(coalesce(t.reference, '')) = p.card_ref) desc, (t.last4 is not null) desc,
              abs(extract(epoch from p.taken_at - t.at))
     limit 1;
    if best is not null then
      insert into dojo_match (payment_id, dojo_txn_id, status, by_admin) values (p.id, best, 'matched', app_admin());
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function dojo_match_auto() from public;
grant execute on function dojo_match_auto() to epos_app;

-- Dojo sales in a period that are on no bill: not matched to a manual card payment, and no card
-- machine payment at any site for the same amount (tip included) within 10 minutes.
create function dojo_unaccounted(p_from date, p_to date)
returns table (id bigint, at timestamptz, pence int, last4 text, reference text, terminal text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  return query
    select t.id, t.at, t.amount_pence, t.last4, t.reference, t.terminal from dojo_txn t
     where t.kind = 'sale'
       and t.at >= (p_from::timestamp at time zone 'Europe/London') and t.at < ((p_to + 1)::timestamp at time zone 'Europe/London')
       and not exists (select 1 from dojo_match m where m.dojo_txn_id = t.id)
       and not exists (select 1 from payment p where p.tender = 'card' and p.amount_pence + p.gratuity_pence = t.amount_pence
                          and p.taken_at between t.at - interval '10 minutes' and t.at + interval '10 minutes')
     order by t.at;
end $$;
revoke all on function dojo_unaccounted(date, date) from public;
grant execute on function dojo_unaccounted(date, date) to epos_app;

-- A manager in Home Office who has checked a payment by hand in the Dojo portal says so.
create function dojo_mark_checked(p_payment uuid, p_note text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  if length(trim(coalesce(p_note, ''))) < 5 then raise exception 'say how it was checked' using errcode = 'check_violation'; end if;
  if not exists (select 1 from payment where id = p_payment and tender = 'card_manual') then
    raise exception 'payment not found' using errcode = 'foreign_key_violation';
  end if;
  insert into dojo_match (payment_id, status, note, by_admin) values (p_payment, 'checked', trim(p_note), app_admin())
    on conflict (payment_id) do nothing;
  perform journal_write('dojo.checked_by_hand', (select site_id from payment where id = p_payment),
    jsonb_build_object('payment', p_payment, 'note', trim(p_note), 'admin', app_admin()));
end $$;
revoke all on function dojo_mark_checked(uuid, text) from public;
grant execute on function dojo_mark_checked(uuid, text) to epos_app;
