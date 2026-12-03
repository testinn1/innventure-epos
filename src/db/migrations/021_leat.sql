-- Leat (formerly Piggy): loyalty points, rewards, vouchers, gift cards and prepaid balance.
--
-- Rules the database enforces:
--  * A Leat customer is attached to a bill by the server after it has looked them up in Leat.
--  * Rewards and vouchers become discounts only through a Leat claim: the server has already
--    taken the reward from the customer's points, or locked the voucher, before the discount
--    can be added. Their discount rules are marked "Leat only" and cannot be given by hand.
--  * Gift card and prepaid payments are recorded only once Leat has confirmed the money was
--    taken from the card or balance, for exactly that amount, on that bill.
--  * Points, voucher redemptions and reversals go to Leat through a queue (leat_job), written
--    by the database when the bill closes, a refund completes or a Leat discount comes off.
--  * Training bills never touch Leat.

-- ---------------------------------------------------------------- sites and rules

alter table site add column leat_shop_uuid uuid;
grant update (leat_shop_uuid) on site to epos_app;

alter table discount_rule add column leat_only boolean not null default false;
alter table discount_rule add constraint leat_rules_need_no_pin check (not leat_only or (min_role = 'team' and not needs_note));
-- A Leat discount is a fixed value: staff never type how much (amount rules use max_pence as the amount).
alter table discount_rule add constraint leat_rules_fixed check (not leat_only or kind <> 'percent' or not open);
-- A Leat free-item reward has a top price, so a free pint cannot be put on a steak.
alter table discount_rule add constraint leat_comp_capped check (not leat_only or kind <> 'comp' or max_pence is not null);
grant insert (leat_only), update (leat_only) on discount_rule to epos_app;

-- Which Leat reward or promotion (vouchers) gives which discount rule.
create table leat_link (
  kind       text not null check (kind in ('reward', 'promotion')),
  leat_uuid  uuid not null,
  name       text not null check (length(name) between 1 and 120),
  rule_id    smallint not null references discount_rule,
  primary key (kind, leat_uuid)
);
create trigger leat_link_admin before insert or update or delete on leat_link for each row execute function require_admin();
create function journal_leat_link() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('leat.link', null, jsonb_build_object('admin', app_admin(), 'op', tg_op,
    'kind', coalesce(new.kind, old.kind), 'leat', coalesce(new.leat_uuid, old.leat_uuid), 'name', coalesce(new.name, old.name),
    'rule', new.rule_id, 'old_rule', case when tg_op <> 'INSERT' then old.rule_id end));
  return null;
end $$;
create trigger leat_link_journal after insert or update or delete on leat_link for each row execute function journal_leat_link();
grant select, insert, update, delete on leat_link to epos_app;

-- ---------------------------------------------------------------- the customer on the bill

alter table guest_order
  add column leat_contact_uuid uuid,
  add column leat_contact_label text check (leat_contact_label is null or length(leat_contact_label) <= 120);
grant update (leat_contact_uuid, leat_contact_label) on guest_order to epos_app;

create function guest_order_leat() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.leat_contact_uuid := null; new.leat_contact_label := null;
  elsif (new.leat_contact_uuid, new.leat_contact_label) is distinct from (old.leat_contact_uuid, old.leat_contact_label) then
    if old.status <> 'open' or app_staff() is null then
      raise exception 'only an open bill can change its Leat customer' using errcode = 'check_violation';
    end if;
    if old.leat_contact_uuid is not null and exists (select 1 from leat_claim where order_id = old.id and status in ('held', 'done')) then
      raise exception 'take the Leat rewards and vouchers off first' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
create trigger guest_order_zz_leat before insert or update on guest_order for each row execute function guest_order_leat();

-- ---------------------------------------------------------------- rewards and vouchers

create table leat_claim (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references guest_order,
  site_id         smallint not null references site,
  kind            text not null check (kind in ('reward', 'voucher')),
  leat_uuid       uuid not null,             -- the reward, or the voucher
  link_uuid       uuid not null,             -- the reward, or the voucher's promotion
  name            text not null check (length(name) between 1 and 120),
  code            text check (code is null or code ~ '^[A-Za-z0-9_-]{1,64}$'),
  release_key     text check (release_key is null or length(release_key) <= 200),
  reception_uuid  uuid,                      -- a reward's reception (points taken)
  status          text not null default 'held' check (status in ('held', 'done', 'released', 'failed')),
  detail          text check (detail is null or length(detail) <= 300),
  created_by      bigint not null references staff,
  created_at      timestamptz not null default now(),
  done_at         timestamptz,
  check (kind <> 'voucher' or code is not null),
  check (kind <> 'reward' or reception_uuid is not null)
);
create index leat_claim_order on leat_claim (order_id);
-- A voucher can only be on one open bill at a time.
create unique index leat_claim_voucher_once on leat_claim (leat_uuid) where kind = 'voucher' and status = 'held';

create function leat_claim_before() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if app_staff() is null then raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege'; end if;
    if (select status from guest_order where id = new.order_id) is distinct from 'open' then
      raise exception 'order is closed' using errcode = 'check_violation';
    end if;
    if (select training from guest_order where id = new.order_id) then
      raise exception 'training bills cannot use Leat' using errcode = 'check_violation';
    end if;
    new.created_by := app_staff(); new.created_at := now(); new.done_at := null;
    new.status := case when new.kind = 'reward' then 'done' else 'held' end;
  else
    if (new.id, new.order_id, new.site_id, new.kind, new.leat_uuid, new.link_uuid, new.name, new.code, new.release_key,
        new.reception_uuid, new.created_by, new.created_at)
       is distinct from (old.id, old.order_id, old.site_id, old.kind, old.leat_uuid, old.link_uuid, old.name, old.code, old.release_key,
        old.reception_uuid, old.created_by, old.created_at) then
      raise exception 'Leat claims cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status in ('released', 'failed') and new.status is distinct from old.status then
      raise exception 'a finished Leat claim cannot change' using errcode = 'insufficient_privilege';
    end if;
    if new.status is distinct from old.status then new.done_at := now(); end if;
  end if;
  return new;
end $$;
create trigger leat_claim_guard before insert or update on leat_claim for each row execute function leat_claim_before();
create trigger leat_claim_no_delete before delete on leat_claim for each row execute function forbid_change();
alter table leat_claim enable row level security;
create policy site_only on leat_claim to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert on leat_claim to epos_app;
grant update (status, detail) on leat_claim to epos_app;

create function journal_leat_claim() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    perform journal_write('leat.' || new.kind || '.' || new.status, new.site_id, jsonb_build_object(
      'claim', new.id, 'order', new.order_id, 'leat', new.leat_uuid, 'name', new.name, 'code', new.code, 'detail', new.detail));
  end if;
  return null;
end $$;
create trigger leat_claim_journal after insert or update on leat_claim for each row execute function journal_leat_claim();

-- A Leat-only rule needs a claim on the same bill; any other rule must not have one.
alter table order_discount add column leat_claim_id uuid references leat_claim;
create unique index order_discount_claim_once on order_discount (leat_claim_id) where leat_claim_id is not null;
grant insert (leat_claim_id) on order_discount to epos_app;

create function order_discount_leat() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  leat_rule boolean;
begin
  select leat_only into leat_rule from discount_rule where id = new.rule_id;
  if leat_rule then
    -- Leat decides the value, not the till.
    new.percent_bp := null;
    new.amount_pence := (select max_pence from discount_rule where id = new.rule_id and kind = 'amount');
    new.note := null;
    -- A free-item reward covers an item worth up to the limit set on the rule (one pint, not a steak).
    if exists (select 1 from discount_rule r join order_line l on l.id = new.line_id
                where r.id = new.rule_id and r.kind = 'comp' and r.max_pence is not null and l.line_total_pence > r.max_pence) then
      raise exception 'That reward is for one item up to £%', (select to_char(max_pence / 100.0, 'FM999990.00') from discount_rule where id = new.rule_id)
        using errcode = 'check_violation';
    end if;
    if new.leat_claim_id is null or not exists (
         select 1 from leat_claim c join leat_link l on l.leat_uuid = c.link_uuid and l.kind = case c.kind when 'reward' then 'reward' else 'promotion' end
          where c.id = new.leat_claim_id and c.order_id = new.order_id and c.status in ('held', 'done') and l.rule_id = new.rule_id) then
      raise exception 'that discount comes only from a Leat reward or voucher' using errcode = 'insufficient_privilege';
    end if;
  elsif new.leat_claim_id is not null then
    raise exception 'that discount is not a Leat discount' using errcode = 'check_violation';
  end if;
  return new;
end $$;
-- Runs before order_discount_guard (triggers fire in name order).
create trigger order_discount_a_leat before insert on order_discount for each row execute function order_discount_leat();

-- ---------------------------------------------------------------- gift card and prepaid payments

create table leat_payment (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid not null references guest_order,
  site_id           smallint not null references site,
  idempotency_key   uuid not null,
  kind              text not null check (kind in ('giftcard', 'prepaid')),
  giftcard_uuid     uuid,
  contact_uuid      uuid,
  card_label        text check (card_label is null or length(card_label) <= 40),
  amount_pence      int not null check (amount_pence between 1 and 1000000),
  status            text not null default 'started' check (status in ('started', 'approved', 'failed', 'unknown')),
  transaction_uuid  uuid,
  detail            text check (detail is null or length(detail) <= 300),
  staff_id          bigint not null references staff,
  device_id         uuid not null references device,
  created_at        timestamptz not null default now(),
  done_at           timestamptz,
  unique (order_id, idempotency_key),
  check (kind <> 'giftcard' or giftcard_uuid is not null),
  check (kind <> 'prepaid' or contact_uuid is not null),
  check (status <> 'approved' or transaction_uuid is not null)
);

create function leat_payment_before() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if app_staff() is null or app_device() is null then raise exception 'no signed-in staff member' using errcode = 'insufficient_privilege'; end if;
    if (select status from guest_order where id = new.order_id) is distinct from 'open' then
      raise exception 'order is closed' using errcode = 'check_violation';
    end if;
    if (select training from guest_order where id = new.order_id) then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    end if;
    if new.amount_pence > order_due(new.order_id) - order_paid(new.order_id) then
      raise exception 'payment is more than the amount due' using errcode = 'check_violation';
    end if;
    new.staff_id := app_staff(); new.device_id := app_device(); new.created_at := now();
    new.status := 'started'; new.transaction_uuid := null; new.done_at := null;
  else
    if (new.id, new.order_id, new.site_id, new.idempotency_key, new.kind, new.giftcard_uuid, new.contact_uuid, new.card_label,
        new.amount_pence, new.staff_id, new.device_id, new.created_at)
       is distinct from (old.id, old.order_id, old.site_id, old.idempotency_key, old.kind, old.giftcard_uuid, old.contact_uuid, old.card_label,
        old.amount_pence, old.staff_id, old.device_id, old.created_at) then
      raise exception 'Leat payments cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    if old.status not in ('started', 'unknown') and new.status is distinct from old.status then
      raise exception 'a finished Leat payment cannot change' using errcode = 'insufficient_privilege';
    end if;
    if old.transaction_uuid is not null and new.transaction_uuid is distinct from old.transaction_uuid then
      raise exception 'Leat payments cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    -- Once Leat's answer is unknown, only a manager who has checked in Leat can settle it.
    if old.status = 'unknown' and new.status is distinct from old.status and current_setting('app.leat_resolve', true) is distinct from 'on' then
      raise exception 'a manager must check this payment in Leat' using errcode = 'insufficient_privilege';
    end if;
    if new.status is distinct from old.status then new.done_at := now(); end if;
  end if;
  return new;
end $$;
create trigger leat_payment_guard before insert or update on leat_payment for each row execute function leat_payment_before();
create trigger leat_payment_no_delete before delete on leat_payment for each row execute function forbid_change();
alter table leat_payment enable row level security;
create policy site_only on leat_payment to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert on leat_payment to epos_app;
grant update (status, transaction_uuid, detail) on leat_payment to epos_app;

create function journal_leat_payment() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    perform journal_write('leat.' || new.kind || '.' || new.status, new.site_id, jsonb_build_object(
      'attempt', new.id, 'order', new.order_id, 'amount', new.amount_pence, 'card', new.card_label,
      'transaction', new.transaction_uuid, 'detail', new.detail));
  end if;
  return null;
end $$;
create trigger leat_payment_journal after insert or update on leat_payment for each row execute function journal_leat_payment();

alter table payment drop constraint payment_tender_check;
alter table payment add constraint payment_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid'));

-- A gift card or prepaid payment must match a payment Leat confirmed, once.
create function payment_leat_check() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.tender in ('giftcard', 'prepaid') and not exists (
       select 1 from leat_payment lp
        where lp.order_id = new.order_id and lp.kind = new.tender and lp.status = 'approved'
          and lp.transaction_uuid::text = new.provider_ref and lp.amount_pence = new.amount_pence) then
    raise exception 'gift card and prepaid payments must be confirmed by Leat' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger payment_leat before insert on payment for each row execute function payment_leat_check();

alter table refund drop constraint refund_tender_check;
alter table refund add constraint refund_tender_check check (tender in ('cash', 'card', 'giftcard', 'prepaid'));

-- Training bills: no Leat payments either (cash only).
create or replace function training_blocks() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'cash_movement' then
    if (select training from device where id = app_device()) and current_setting('app.z_carry', true) is distinct from new.carried_from_z::text then
      raise exception 'this till is in training mode: no cash movements' using errcode = 'check_violation';
    end if;
  elsif (select training from guest_order where id = new.order_id) then
    if tg_table_name = 'payment' and new.tender <> 'cash' then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    elsif tg_table_name = 'card_attempt' then
      raise exception 'training bills take cash only' using errcode = 'check_violation';
    elsif tg_table_name = 'refund' then
      raise exception 'training bills cannot be refunded' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;

-- IndiCater: gift card and prepaid payments count as cashless sales.
create or replace function indicater_sale(p_order uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with o as (select * from guest_order where id = p_order),
  pay as (
    select coalesce(sum(amount_pence) filter (where tender = 'cash'), 0) as cash,
           coalesce(sum(amount_pence) filter (where tender <> 'cash'), 0) as card
      from payment where order_id = p_order
  ),
  lines as (
    select ol.id, ol.plu, ol.name, ol.qty, ol.vat_rate_bp, a.net as gross
      from order_line ol join order_line_amounts(p_order) a on a.line_id = ol.id
  )
  select jsonb_build_object(
    'order', o.id, 'site', o.site_id, 'outlet', s.indicater_outlet_id, 'closed_at', o.closed_at,
    'cash_pence', pay.cash, 'card_pence', pay.card,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'plu', plu, 'name', name, 'qty', qty,
                         'vat_rate_bp', vat_rate_bp, 'gross_pence', gross) order by id) from lines), '[]'))
    from o join site s on s.id = o.site_id, pay
$$;

-- ---------------------------------------------------------------- the queue to Leat

create table leat_job (
  id           bigint generated always as identity primary key,
  order_id     uuid not null references guest_order,
  site_id      smallint not null references site,
  kind         text not null check (kind in ('credit', 'credit_adjust', 'voucher_redeem', 'voucher_release', 'reward_reverse')),
  claim_id     uuid references leat_claim,
  status       text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
  attempts     int not null default 0,
  next_at      timestamptz not null default now(),
  last_error   text check (last_error is null or length(last_error) <= 300),
  result       jsonb,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz
);
create index leat_job_due on leat_job (next_at) where status = 'pending';
-- One points award per bill; later changes are adjustments.
create unique index leat_job_credit_once on leat_job (order_id) where kind = 'credit';

-- What points are currently awarded for each bill (the latest credit reception in Leat).
create table leat_reception (
  order_id        uuid primary key references guest_order,
  reception_uuid  uuid,
  unit_value      numeric(10, 2) not null,
  credits         int,
  updated_at      timestamptz not null default now()
);

-- What the bill is worth in Leat points: items after discounts, less refunds; no service or tips.
create function leat_spend_pence(p_order uuid) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(0, order_lines_total(p_order) - order_discount_total(p_order)
                     - coalesce((select sum(amount_pence) from refund where order_id = p_order and status = 'done'), 0))::int
$$;

create function queue_leat_order() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'closed' and old.status = 'open' and not new.training then
    if new.leat_contact_uuid is not null then
      if exists (select 1 from leat_job where order_id = new.id and kind = 'credit') then
        insert into leat_job (order_id, site_id, kind) values (new.id, new.site_id, 'credit_adjust');
      else
        insert into leat_job (order_id, site_id, kind) values (new.id, new.site_id, 'credit');
      end if;
    end if;
    insert into leat_job (order_id, site_id, kind, claim_id)
    select new.id, new.site_id, 'voucher_redeem', c.id from leat_claim c
     where c.order_id = new.id and c.kind = 'voucher' and c.status = 'held'
       and not exists (select 1 from leat_job j where j.claim_id = c.id and j.kind = 'voucher_redeem');
  end if;
  return null;
end $$;
create trigger guest_order_leat_queue after update on guest_order for each row execute function queue_leat_order();

create function queue_leat_refund() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status = 'done' and (tg_op = 'INSERT' or old.status <> 'done')
     and exists (select 1 from leat_job where order_id = new.order_id and kind = 'credit') then
    insert into leat_job (order_id, site_id, kind) values (new.order_id, new.site_id, 'credit_adjust');
  end if;
  return null;
end $$;
create trigger refund_leat_queue after insert or update on refund for each row execute function queue_leat_refund();

-- A Leat discount taken off: the voucher is released, or the reward's points go back.
create function queue_leat_discount() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c leat_claim%rowtype;
begin
  if new.removed_at is not null and old.removed_at is null and new.leat_claim_id is not null then
    select * into c from leat_claim where id = new.leat_claim_id;
    insert into leat_job (order_id, site_id, kind, claim_id)
    values (c.order_id, c.site_id, case c.kind when 'voucher' then 'voucher_release' else 'reward_reverse' end, c.id);
  end if;
  return null;
end $$;
create trigger order_discount_leat_queue after update on order_discount for each row execute function queue_leat_discount();

-- The server's Leat worker (owner role) reads and updates these; tills only see their bills' state.
grant select on leat_job, leat_reception to epos_app;
grant execute on function leat_spend_pence(uuid) to epos_app;

-- Admins (back office) can read claims and payments across sites; tills only their own.
drop policy site_only on leat_claim;
create policy site_only on leat_claim to epos_app using (site_id = app_site() or app_admin() is not null) with check (site_id = app_site());
drop policy site_only on leat_payment;
create policy site_only on leat_payment to epos_app using (site_id = app_site() or app_admin() is not null) with check (site_id = app_site());

create function journal_order_leat() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.leat_contact_uuid is distinct from old.leat_contact_uuid then
    perform journal_write('leat.customer', new.site_id, jsonb_build_object('order', new.id, 'contact', new.leat_contact_uuid, 'label', new.leat_contact_label));
  end if;
  return null;
end $$;
create trigger guest_order_leat_journal after update on guest_order for each row execute function journal_order_leat();

-- ---------------------------------------------------------------- the worker's view of the queue

-- Jobs ready to send, oldest first. A bill's later jobs wait while an earlier one is unsent,
-- so Leat always sees them in order (points before an adjustment, a lock before its release).
create function leat_jobs_due(p_limit int) returns table (
  id bigint, kind text, attempts int, order_id uuid, shop_uuid uuid, contact_uuid uuid, spend_pence int,
  claim_kind text, leat_uuid uuid, code text, release_key text, reception_uuid uuid,
  current_reception uuid, current_value numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  select j.id, j.kind, j.attempts, j.order_id, s.leat_shop_uuid, o.leat_contact_uuid, leat_spend_pence(o.id),
         c.kind, c.leat_uuid, c.code, c.release_key, c.reception_uuid, r.reception_uuid, r.unit_value
    from leat_job j
    join guest_order o on o.id = j.order_id
    join site s on s.id = j.site_id
    left join leat_claim c on c.id = j.claim_id
    left join leat_reception r on r.order_id = j.order_id
   where j.status = 'pending' and j.next_at <= now()
     and not exists (select 1 from leat_job e where e.order_id = j.order_id and e.id < j.id and e.status in ('pending', 'failed'))
   order by j.id limit p_limit
$$;

create function leat_job_result(p_id bigint, p_ok boolean, p_error text, p_result jsonb, p_retry_minutes int)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j leat_job%rowtype;
begin
  select * into j from leat_job where id = p_id for update;
  if not found or j.status <> 'pending' then return; end if;
  if not p_ok then
    update leat_job set attempts = attempts + 1, last_error = left(p_error, 300),
           status = case when attempts + 1 >= 20 then 'failed' else 'pending' end,
           next_at = now() + make_interval(mins => greatest(1, p_retry_minutes))
     where id = p_id;
    return;
  end if;
  update leat_job set status = 'sent', sent_at = now(), last_error = null, result = p_result, attempts = attempts + 1 where id = p_id;
  if j.kind in ('credit', 'credit_adjust') then
    insert into leat_reception (order_id, reception_uuid, unit_value, credits, updated_at)
    values (j.order_id, nullif(p_result->>'reception_uuid', '')::uuid, (p_result->>'unit_value')::numeric, (p_result->>'credits')::int, now())
    on conflict (order_id) do update set reception_uuid = excluded.reception_uuid, unit_value = excluded.unit_value,
                                         credits = excluded.credits, updated_at = now();
    perform journal_write('leat.points', j.site_id, jsonb_build_object('order', j.order_id, 'job', j.kind, 'value', p_result->'unit_value', 'credits', p_result->'credits'));
  elsif j.kind = 'voucher_redeem' then
    update leat_claim set status = 'done' where id = j.claim_id and status = 'held';
  elsif j.kind in ('voucher_release', 'reward_reverse') then
    update leat_claim set status = 'released' where id = j.claim_id and status in ('held', 'done');
  end if;
end $$;

-- Waits without counting as a failure (for example, the site is not linked to a Leat shop yet).
create function leat_job_wait(p_id bigint, p_reason text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update leat_job set last_error = left(p_reason, 300), next_at = now() + interval '10 minutes' where id = p_id and status = 'pending'
$$;

create function leat_job_retry() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  update leat_job set status = 'pending', next_at = now(), attempts = 0 where status = 'failed';
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function leat_jobs_due(int), leat_job_result(bigint, boolean, text, jsonb, int), leat_job_wait(bigint, text), leat_job_retry() from public;
grant execute on function leat_jobs_due(int), leat_job_result(bigint, boolean, text, jsonb, int), leat_job_wait(bigint, text), leat_job_retry() to epos_app;

-- The worker calls this as soon as Leat has taken back a bill's points, so a retry never
-- tries to take them back twice.
create function leat_reception_reversed(p_order uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update leat_reception set reception_uuid = null, credits = 0, unit_value = 0, updated_at = now() where order_id = p_order
$$;
revoke all on function leat_reception_reversed(uuid) from public;
grant execute on function leat_reception_reversed(uuid) to epos_app;

-- A manager has checked an unknown gift card or prepaid payment in Leat and confirms the money
-- was not taken (or has put it back there). The bill can then be paid another way.
create function leat_payment_resolve(p_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_admin() is null then raise exception 'only a signed-in manager can do this' using errcode = 'insufficient_privilege'; end if;
  if p_note is null or length(trim(p_note)) < 3 then raise exception 'say what Leat showed' using errcode = 'check_violation'; end if;
  perform set_config('app.leat_resolve', 'on', true);
  update leat_payment set status = 'failed', detail = left('Checked in Leat: ' || trim(p_note), 300) where id = p_id and status = 'unknown';
  if not found then raise exception 'that payment is not waiting to be checked' using errcode = 'check_violation'; end if;
  perform set_config('app.leat_resolve', 'off', true);
end $$;
revoke all on function leat_payment_resolve(uuid, text) from public;
grant execute on function leat_payment_resolve(uuid, text) to epos_app;

