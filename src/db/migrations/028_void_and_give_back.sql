-- Voiding an item the customer has already paid for, on a bill that is still open.
--
--  * A manager voids the item and gives back what the bill no longer needs, in one step: to cash,
--    or back to the card (through Dojo), gift card or prepaid it was paid with. Never to a
--    "paid elsewhere" booking or a room charge.
--  * The give-back is a refund marked on_open. It can never be more than the bill is overpaid
--    by at that moment, needs a manager, and is journaled like any refund.
--  * Money kept on a bill (order_paid) is payments less these give-backs, so the bill still has
--    to be paid exactly before it closes. If a card give-back fails, the bill stays overpaid and
--    cannot change or close until the money is given back another way.
--  * Sales, IndiCater and Leat already lose the voided item, so these give-backs are not taken
--    off them a second time; they do reduce the cash and card taken.

alter table refund add column on_open boolean not null default false;

create or replace function order_paid(p_order uuid) returns int language sql stable as $$
  select (coalesce((select sum(amount_pence) from payment where order_id = p_order), 0)
        - coalesce((select sum(amount_pence) from refund where order_id = p_order and on_open and status <> 'failed'), 0))::int
$$;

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
    -- Cash leaves the drawer at once; card, gift card and prepaid wait for the provider.
    if p.tender = 'cash' then new.status := 'done'; new.done_at := now(); else new.status := 'pending'; new.done_at := null; end if;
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

-- IndiCater: give-backs on an open bill reduce the cash and card taken, but the items are already
-- right (the voided item is gone), so only refunds on closed bills scale the lines down.
create or replace function indicater_sale(p_order uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (select * from guest_order where id = p_order),
  back as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) as card
      from refund where order_id = p_order and on_open and status <> 'failed'
  ),
  pay as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) - back.cash as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) - back.card as card,
           coalesce(sum(amount_pence), 0) - back.cash - back.card as paid
      from payment, back where order_id = p_order group by back.cash, back.card
  ),
  rf as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) as card,
           coalesce(sum(amount_pence), 0) as total
      from refund where order_id = p_order and status = 'done' and not on_open
  ),
  k as (select case when coalesce(pay.paid, 0) > 0 then greatest(pay.paid - rf.total, 0)::numeric / pay.paid else 1 end as keep
          from rf left join pay on true),
  lines as (
    select ol.id, ol.plu, ol.name, ol.qty, ol.vat_rate_bp, round(a.net * k.keep)::int as gross
      from order_line ol join order_line_amounts(p_order) a on a.line_id = ol.id, k
  )
  select jsonb_build_object(
    'order', o.id, 'site', o.site_id, 'outlet', s.indicater_outlet_id, 'closed_at', o.closed_at,
    'cash_pence', greatest(coalesce(pay.cash, 0) - rf.cash, 0), 'card_pence', greatest(coalesce(pay.card, 0) - rf.card, 0),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'plu', plu, 'name', name, 'qty', qty,
                         'vat_rate_bp', vat_rate_bp, 'gross_pence', gross) order by id) from lines), '[]'))
    from o join site s on s.id = o.site_id cross join rf left join pay on true
$$;

-- Leat points: give-backs on an open bill are already out of the items (the item was voided).
create or replace function leat_spend_pence(p_order uuid) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(0, order_lines_total(p_order) - order_discount_total(p_order)
                     - coalesce((select sum(amount_pence) from refund where order_id = p_order and status = 'done' and not on_open), 0))::int
$$;

create or replace function queue_leat_refund() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not new.on_open and new.status = 'done' and (tg_op = 'INSERT' or old.status <> 'done')
     and exists (select 1 from leat_job where order_id = new.order_id and kind = 'credit') then
    insert into leat_job (order_id, site_id, kind) values (new.order_id, new.site_id, 'credit_adjust');
  end if;
  return null;
end $$;
