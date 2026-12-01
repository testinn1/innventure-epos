-- Bill numbers, and re-checking card payments staff marked "not charged".
--
--  * Every bill gets a number, counting up per site and never reused (e.g. RUSTY-1042). It is
--    printed on bills and receipts and can be searched for on the till.
--  * When staff mark an in-doubt card payment "not charged", the server keeps asking Dojo for
--    24 hours. If Dojo later shows it was taken, the money goes straight back to the card and
--    the journal records it, so a guest is never charged for a bill marked unpaid.

create table site_bill_counter (
  site_id   smallint primary key references site,
  last_no   int not null default 0
);

alter table guest_order add column bill_no int;

-- Number existing bills in the order they were opened. Closed bills are otherwise locked,
-- so the lock is lifted for this one change only, inside this migration's transaction.
insert into site_bill_counter (site_id, last_no) select id, 0 from site on conflict do nothing;
alter table guest_order disable trigger guest_order_guard;
with n as (select id, row_number() over (partition by site_id order by opened_at, id) as no from guest_order)
update guest_order o set bill_no = n.no from n where n.id = o.id;
alter table guest_order enable trigger guest_order_guard;
update site_bill_counter c set last_no = coalesce((select max(bill_no) from guest_order o where o.site_id = c.site_id), 0);

alter table guest_order alter column bill_no set not null;
create unique index guest_order_bill_no on guest_order (site_id, bill_no);

create function guest_order_number() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into site_bill_counter (site_id, last_no) values (new.site_id, 1)
  on conflict (site_id) do update set last_no = site_bill_counter.last_no + 1
  returning last_no into new.bill_no;
  return new;
end $$;
-- Runs after guest_order_open (which sets the site), as triggers fire in name order.
create trigger guest_order_zz_number before insert on guest_order for each row execute function guest_order_number();

create or replace function guest_order_bill_no_fixed() returns trigger language plpgsql as $$
begin
  if new.bill_no is distinct from old.bill_no then
    raise exception 'bill numbers cannot change' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger guest_order_bill_no before update on guest_order for each row execute function guest_order_bill_no_fixed();

-- ---------------------------------------------------------------- card "not charged" re-checks

alter table card_attempt add column recheck_until timestamptz, add column last_checked_at timestamptz;
grant update (recheck_until, last_checked_at) on card_attempt to epos_app;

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

-- "Not charged" attempts still being watched, at most every five minutes each.
create function card_not_paid_to_check() returns table (id uuid, site_id smallint, staff_id bigint, device_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select id, site_id, staff_id, device_id from card_attempt
   where status = 'cancelled' and recheck_until > now()
     and (last_checked_at is null or last_checked_at < now() - interval '5 minutes')
   order by last_checked_at nulls first limit 50
$$;
revoke all on function card_not_paid_to_check() from public;
grant execute on function card_not_paid_to_check() to epos_app;
