-- Fixes from the security review (1 Dec 2026).
--
--  * Refunds and cash movements take a request key, so a double tap or a retried request
--    can never refund twice or record a lift twice (a doubled lift would hide missing cash).
--  * The same bill discount cannot be added twice to one bill.
--  * Allergens keep IndiCater's "does not contain" list, so "free from" on the till only
--    shows items IndiCater confirms are free from that allergen.

alter table refund add column idempotency_key uuid;
create unique index refund_once on refund (order_id, idempotency_key) where idempotency_key is not null;

alter table cash_movement add column idempotency_key uuid;
create unique index cash_movement_once on cash_movement (site_id, idempotency_key) where idempotency_key is not null;
grant insert (idempotency_key) on cash_movement to epos_app;

create function order_discount_once() returns trigger language plpgsql as $$
begin
  if new.line_id is null and exists (
       select 1 from order_discount d where d.order_id = new.order_id and d.rule_id = new.rule_id
          and d.line_id is null and d.removed_at is null) then
    raise exception '% is already on this bill', new.name using errcode = 'check_violation';
  end if;
  return new;
end $$;
-- Runs after order_discount_guard (names fire in order), once the rule's name is filled in.
create trigger order_discount_once before insert on order_discount for each row execute function order_discount_once();

alter table product_allergen add column does_not_contain text[] not null default '{}';

-- Signing out really ends the session: each till holds the one session signed in on it, and
-- a session token is only accepted while it is that one (sign-out or the next sign-in ends it).
alter table device add column staff_session uuid;
grant update (staff_session) on device to epos_app;
