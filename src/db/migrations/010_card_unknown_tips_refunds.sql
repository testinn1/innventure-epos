-- Card machine edge cases (from Dojo's Pay at Counter guidance) and refunds.
--
--  * "unknown": Dojo lost touch with the machine (session Expired) and the payment itself is not
--    confirmed either way. The bill stays blocked until either Dojo later shows it captured, or a
--    manager checks the machine's screen or slip and confirms it with their PIN, or staff mark it
--    as not paid. A manager's confirmation is journaled with the Dojo payment id.
--  * Gratuity: if the card machine adds a tip, the tip is recorded on the payment separately and
--    does not count towards the bill.
--  * Refunds: only on closed bills, never more than was paid on that payment, always approved by
--    a manager, card refunds go back through Dojo, all journaled and on the X and Z reads.

alter table card_attempt drop constraint card_attempt_status_check;
alter table card_attempt add constraint card_attempt_status_check
  check (status in ('started', 'signature', 'unknown', 'approved', 'declined', 'cancelled', 'failed'));
alter table card_attempt
  add column gratuity_pence int not null default 0 check (gratuity_pence >= 0 and gratuity_pence <= 1000000),
  add column confirmed_by bigint references staff,
  add column last_event text check (last_event is null or last_event ~ '^[A-Za-z]{1,40}$');

drop index card_attempt_one_live;
create unique index card_attempt_one_live on card_attempt (order_id) where status in ('started', 'signature', 'unknown');

create or replace function card_attempt_before() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if app_staff() is null or app_device() is null then
      raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege';
    end if;
    new.staff_id := app_staff();
    new.device_id := app_device();
    new.status := 'started';
    new.gratuity_pence := 0;
    new.confirmed_by := null;
    new.created_at := now();
  else
    if (new.id, new.order_id, new.site_id, new.device_id, new.staff_id, new.amount_pence, new.terminal_id, new.payment_intent_id, new.created_at)
       is distinct from (old.id, old.order_id, old.site_id, old.device_id, old.staff_id, old.amount_pence, old.terminal_id, old.payment_intent_id, old.created_at) then
      raise exception 'card attempts cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status in ('approved', 'declined', 'cancelled', 'failed')
       and (new.status, new.gratuity_pence, new.confirmed_by) is distinct from (old.status, old.gratuity_pence, old.confirmed_by) then
      raise exception 'a finished card attempt cannot change' using errcode = 'insufficient_privilege';
    end if;
    if new.confirmed_by is distinct from old.confirmed_by then
      -- Only a manager at this site can confirm a card payment Dojo could not, and only one in doubt.
      if old.status <> 'unknown' or new.status <> 'approved' or new.confirmed_by is null
         or not staff_is_manager(new.confirmed_by, old.site_id) then
        raise exception 'only a manager can confirm a card payment Dojo could not confirm' using errcode = 'insufficient_privilege';
      end if;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- Tips added on the card machine are kept apart from the bill.
alter table payment add column gratuity_pence int not null default 0 check (gratuity_pence >= 0);
alter table payment add constraint payment_gratuity_card_only check (tender = 'card' or gratuity_pence = 0);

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
          and a.gratuity_pence = new.gratuity_pence) then
    raise exception 'card payments must come from a card machine payment confirmed by Dojo' using errcode = 'insufficient_privilege';
  end if;
  if new.tender <> 'card' and exists (
       select 1 from card_attempt a where a.order_id = new.order_id and a.status in ('started', 'signature', 'unknown')) then
    raise exception 'the card machine is taking a payment on this bill' using errcode = 'check_violation';
  end if;
  new.taken_by := app_staff();
  new.taken_device := app_device();
  new.site_id := o.site_id;
  new.taken_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------- refunds

create table refund (
  id                  uuid primary key default gen_random_uuid(),
  order_id            uuid not null references guest_order,
  payment_id          uuid not null references payment,
  site_id             smallint not null references site,
  tender              text not null check (tender in ('cash', 'card')),
  amount_pence        int not null check (amount_pence > 0),
  reason              text not null check (length(reason) between 3 and 200),
  requested_by        bigint not null references staff,
  approved_by         bigint not null references staff,
  device_id           uuid not null references device,
  status              text not null check (status in ('pending', 'done', 'failed')),
  provider_refund_id  text check (provider_refund_id is null or provider_refund_id ~ '^[A-Za-z0-9_-]{1,120}$'),
  detail              text check (detail is null or length(detail) <= 200),
  created_at          timestamptz not null default now(),
  done_at             timestamptz
);
create index refund_order on refund (order_id);
create index refund_site_done on refund (site_id, done_at);

create function refund_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p payment%rowtype;
  o guest_order%rowtype;
  already int;
begin
  if tg_op = 'INSERT' then
    select * into p from payment where id = new.payment_id for update;
    if not found or p.order_id <> new.order_id then raise exception 'payment not found' using errcode = 'foreign_key_violation'; end if;
    select * into o from guest_order where id = p.order_id;
    if o.site_id <> app_site() then raise exception 'payment not found' using errcode = 'foreign_key_violation'; end if;
    if o.status <> 'closed' then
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
    -- Cash leaves the drawer at once; card refunds wait for Dojo.
    if p.tender = 'cash' then new.status := 'done'; new.done_at := now(); else new.status := 'pending'; new.done_at := null; end if;
  else
    if (new.id, new.order_id, new.payment_id, new.site_id, new.tender, new.amount_pence, new.reason,
        new.requested_by, new.approved_by, new.device_id, new.created_at)
       is distinct from (old.id, old.order_id, old.payment_id, old.site_id, old.tender, old.amount_pence, old.reason,
        old.requested_by, old.approved_by, old.device_id, old.created_at) then
      raise exception 'refunds cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status <> 'pending' and new.status is distinct from old.status then
      raise exception 'a finished refund cannot change' using errcode = 'insufficient_privilege';
    end if;
    if new.status = 'done' and old.status = 'pending' then new.done_at := now(); end if;
  end if;
  return new;
end $$;
create trigger refund_guard before insert or update on refund for each row execute function refund_before();
create trigger refund_no_delete before delete on refund for each row execute function forbid_change();

create function journal_refund() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    perform journal_write('refund.' || case when tg_op = 'INSERT' and new.status = 'pending' then 'requested' else new.status end,
      new.site_id,
      jsonb_build_object('refund', new.id, 'order', new.order_id, 'payment', new.payment_id, 'tender', new.tender,
                         'amount', new.amount_pence, 'reason', new.reason, 'provider_refund_id', new.provider_refund_id,
                         'detail', new.detail),
      new.approved_by);
  end if;
  return null;
end $$;
create trigger refund_journal after insert or update on refund for each row execute function journal_refund();

alter table refund enable row level security;
create policy site_only on refund to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on refund to epos_app using (app_admin() is not null);
grant select, insert on refund to epos_app;
grant update (status, provider_refund_id, detail) on refund to epos_app;

grant update (gratuity_pence, confirmed_by, last_event) on card_attempt to epos_app;

create or replace function journal_app_event(p_event text, p_data jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_event not in ('auth.login', 'auth.logout', 'auth.pin_failed', 'auth.device_locked',
                     'device.enrolled', 'drawer.no_sale', 'approval.refused',
                     'card.started', 'card.declined', 'card.cancelled', 'card.failed', 'card.signature',
                     'card.unknown', 'card.not_paid') then
    raise exception 'event % cannot be written by the API', p_event using errcode = 'insufficient_privilege';
  end if;
  perform journal_write(p_event, app_site(), p_data);
end $$;

-- A manager's confirmation of a card payment Dojo could not confirm goes in the journal.
create function journal_card_confirmed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.confirmed_by is not null and old.confirmed_by is null then
    perform journal_write('card.manager_confirmed', new.site_id,
      jsonb_build_object('attempt', new.id, 'order', new.order_id, 'amount', new.amount_pence,
                         'payment_intent_id', new.payment_intent_id), new.confirmed_by);
  end if;
  return null;
end $$;
create trigger card_attempt_confirmed after update on card_attempt for each row execute function journal_card_confirmed();

-- ---------------------------------------------------------------- X and Z reads include refunds and tips

create or replace function trading_totals(p_site smallint, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (
    select id from guest_order where site_id = p_site and status = 'closed' and closed_at > p_from and closed_at <= p_to
  ), l as (
    select ol.*, coalesce(p.category, 'Other') as category
      from order_line ol join product p on p.id = ol.product_id
     where ol.order_id in (select id from o) and ol.status = 'active'
  ), pay as (
    select * from payment where order_id in (select id from o)
  ), rf as (
    -- Refunds count in the period they were made, whichever day the bill was.
    select * from refund where site_id = p_site and status = 'done' and done_at > p_from and done_at <= p_to
  )
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'bills', (select count(*) from o),
    'items_pence', (select coalesce(sum(line_total_pence), 0) from l),
    'service_pence', (select coalesce(sum(order_service(id)), 0) from o),
    'total_pence', (select coalesce(sum(order_due(id)), 0) from o),
    'by_course', (select coalesce(jsonb_agg(x order by x->>'course'), '[]') from (
        select jsonb_build_object('course', course, 'qty', sum(qty), 'pence', sum(line_total_pence)) as x
          from l group by course) c),
    'by_category', (select coalesce(jsonb_agg(x order by (x->>'pence')::int desc), '[]') from (
        select jsonb_build_object('category', category, 'qty', sum(qty), 'pence', sum(line_total_pence)) as x
          from l group by category) c),
    'vat', (select coalesce(jsonb_agg(x order by (x->>'rate_bp')::int desc), '[]') from (
        select jsonb_build_object('code', vat_code, 'rate_bp', vat_rate_bp, 'gross_pence', g,
               'vat_pence', round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int,
               'net_pence', g - round(g * vat_rate_bp / (10000.0 + vat_rate_bp))::int) as x
          from (select vat_code, vat_rate_bp, sum(line_total_pence) as g from l group by vat_code, vat_rate_bp) v) vv),
    'payments', (select coalesce(jsonb_agg(x order by x->>'tender'), '[]') from (
        select jsonb_build_object('tender', tender, 'count', count(*), 'pence', sum(amount_pence)) as x
          from pay group by tender) p),
    'gratuity_pence', (select coalesce(sum(gratuity_pence), 0) from pay),
    'refunds', (select coalesce(jsonb_agg(x order by x->>'tender'), '[]') from (
        select jsonb_build_object('tender', tender, 'count', count(*), 'pence', sum(amount_pence)) as x
          from rf group by tender) r),
    'refunds_pence', (select coalesce(sum(amount_pence), 0) from rf),
    -- Cash expected in the drawer: cash taken less cash handed back.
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

-- Card payments the server should re-check with Dojo itself, e.g. because the till that
-- started them was closed or lost its connection. Only ids and who started them are returned.
create function card_attempts_to_check(p_idle_seconds int default 15) returns table (id uuid, site_id smallint, staff_id bigint, device_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select id, site_id, staff_id, device_id from card_attempt
   where status in ('started', 'signature', 'unknown') and updated_at <= now() - make_interval(secs => greatest(p_idle_seconds, 0))
     and created_at > now() - interval '7 days'
   order by updated_at limit 50
$$;
revoke all on function card_attempts_to_check(int) from public;
grant execute on function card_attempts_to_check(int) to epos_app;
