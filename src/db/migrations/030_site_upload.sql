-- Site servers, phase 2: everything a site trades goes up to the cloud.
--
-- On a site server, every change to a trading row (bills, lines, payments, refunds, cash,
-- Z reads...) is noted in sync_out, and the site server sends those rows, with its journal,
-- to the cloud. In the cloud, sync_apply() checks and stores them:
--  * every row must belong to the sending site;
--  * every journal entry must join on to the last one held for that site, and its hash must
--    be right, so history cannot be rewritten on a site PC without it showing;
--  * IndiCater and Leat jobs are queued exactly as if the bill had been taken in the cloud;
--  * a closed bill whose payments do not match what it cost is flagged for Home Office.

-- ---- Site server side --------------------------------------------------------------

create table sync_out (
  seq bigint generated always as identity primary key,
  tbl text not null,
  pk  jsonb not null,
  op  text not null check (op in ('upsert', 'delete'))
);
revoke all on sync_out from public;
revoke all on sync_out from epos_app;

-- Notes a changed trading row. Does nothing unless this database is a site server's.
create function sync_track() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  k text;
  pk jsonb := '{}';
begin
  if not exists (select 1 from site_key where name = 'mode' and value = 'site') then return null; end if;
  foreach k in array tg_argv loop pk := pk || jsonb_build_object(k, r -> k); end loop;
  insert into sync_out (tbl, pk, op) values (tg_table_name, pk, case when tg_op = 'DELETE' then 'delete' else 'upsert' end);
  return null;
end $$;

do $$
declare t text;
begin
  foreach t in array array['guest_order', 'order_line', 'order_discount', 'order_reopen', 'payment', 'card_attempt',
    'card_hold', 'card_hold_capture', 'refund', 'room_charge', 'cash_movement', 'z_report', 'refusal', 'clock_event',
    'email_receipt', 'leat_claim', 'leat_payment'] loop
    execute format('create trigger zz_sync_out after insert or update on %I for each row execute function sync_track(%L)', t, 'id');
  end loop;
end $$;
create trigger zz_sync_out after insert or update or delete on item_limit
  for each row execute function sync_track('site_id', 'product_id');

-- ---- Cloud side --------------------------------------------------------------------

-- Each site server's journal, exactly as it made it, chain checked on arrival.
create table site_journal (
  site_id            smallint not null references site (id),
  seq                bigint   not null,
  at                 timestamptz not null,
  device_id          uuid,
  actor_staff_id     bigint,
  approver_staff_id  bigint,
  event              text  not null,
  data               jsonb not null,
  prev_hash          bytea not null,
  hash               bytea not null,
  received_at        timestamptz not null default now(),
  primary key (site_id, seq)
);
revoke all on site_journal from public;
grant select on site_journal to epos_app;
create trigger site_journal_no_change before update or delete on site_journal
  for each row execute function forbid_change();

-- Things Home Office should look at, found while storing a site's uploads.
create table sync_flag (
  id        bigint generated always as identity primary key,
  site_id   smallint not null references site (id),
  order_id  uuid,
  problem   text not null,
  at        timestamptz not null default now(),
  cleared_at timestamptz
);
revoke all on sync_flag from public;
grant select on sync_flag to epos_app;

create function sync_hex(t text) returns bytea language sql immutable as $$
  select case when t is null then null else decode(substr(t, 3), 'hex') end
$$;

create function sync_apply(p_site smallint, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  allowed text[] := array['guest_order', 'order_line', 'order_discount', 'order_reopen', 'payment', 'card_attempt',
    'card_hold', 'card_hold_capture', 'refund', 'room_charge', 'cash_movement', 'z_report', 'refusal', 'clock_event',
    'email_receipt', 'leat_claim', 'leat_payment', 'item_limit'];
  t text;
  rows jsonb;
  pk text[];
  cols text;
  upd text;
  e jsonb;
  last_hash bytea;
  have bytea;
  h bytea;
  stored int := 0;
  journaled int := 0;
  o record;
begin
  perform pg_advisory_xact_lock(7310, p_site);

  -- Everything must be this site's, in a table a site may send.
  for t in select jsonb_object_keys(coalesce(p -> 'tables', '{}')) loop
    if not t = any(allowed) then raise exception 'a site cannot send %', t using errcode = 'insufficient_privilege'; end if;
    if exists (select 1 from jsonb_array_elements(p -> 'tables' -> t) r where (r ->> 'site_id')::smallint is distinct from p_site) then
      raise exception 'a % row belongs to another site', t using errcode = 'insufficient_privilege';
    end if;
  end loop;

  -- The journal must join on to what we already hold for this site.
  select j.hash into last_hash from site_journal j where j.site_id = p_site order by j.seq desc limit 1;
  for e in select value from jsonb_array_elements(coalesce(p -> 'journal', '[]')) order by (value ->> 'seq')::bigint loop
    -- The entry's hash must match what it says, whether or not we have seen it before.
    h := digest(sync_hex(e ->> 'prev_hash') || convert_to(concat_ws('|',
          (e ->> 'seq')::bigint, to_char((e ->> 'at')::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
          (e ->> 'site_id')::smallint, (e ->> 'device_id')::uuid, (e ->> 'actor_staff_id')::bigint, (e ->> 'approver_staff_id')::bigint,
          e ->> 'event', (e -> 'data')::text), 'UTF8'), 'sha256');
    if h <> sync_hex(e ->> 'hash') then
      raise exception 'journal entry % is not genuine', e ->> 'seq' using errcode = 'data_exception';
    end if;
    select j.hash into have from site_journal j where j.site_id = p_site and j.seq = (e ->> 'seq')::bigint;
    if found then
      if have <> h then raise exception 'journal entry % has changed since it was sent', e ->> 'seq' using errcode = 'data_exception'; end if;
      continue;
    end if;
    if (e ->> 'site_id') is not null and (e ->> 'site_id')::smallint <> p_site then
      raise exception 'journal entry % belongs to another site', e ->> 'seq' using errcode = 'insufficient_privilege';
    end if;
    if sync_hex(e ->> 'prev_hash') <> coalesce(last_hash, digest('innventure-epos-genesis', 'sha256')) then
      raise exception 'journal entry % does not join on to the last one held', e ->> 'seq' using errcode = 'data_exception';
    end if;
    insert into site_journal (site_id, seq, at, device_id, actor_staff_id, approver_staff_id, event, data, prev_hash, hash)
    values (p_site, (e ->> 'seq')::bigint, (e ->> 'at')::timestamptz, (e ->> 'device_id')::uuid, (e ->> 'actor_staff_id')::bigint,
            (e ->> 'approver_staff_id')::bigint, e ->> 'event', e -> 'data', sync_hex(e ->> 'prev_hash'), h);
    last_hash := h;
    journaled := journaled + 1;
  end loop;

  -- How things stood before, to know what has just happened.
  create temp table sync_prev_order on commit drop as
    select g.id, g.status from guest_order g
     where g.id in (select (r ->> 'id')::uuid from jsonb_array_elements(coalesce(p -> 'tables' -> 'guest_order', '[]')) r);
  create temp table sync_prev_refund on commit drop as
    select f.id, f.status from refund f
     where f.id in (select (r ->> 'id')::uuid from jsonb_array_elements(coalesce(p -> 'tables' -> 'refund', '[]')) r);
  create temp table sync_prev_discount on commit drop as
    select d.id, d.removed_at from order_discount d
     where d.id in (select (r ->> 'id')::uuid from jsonb_array_elements(coalesce(p -> 'tables' -> 'order_discount', '[]')) r);

  -- Store the rows as the site has them. Its own rules already ran on the site server.
  set local session_replication_role = replica;
  for t in select x from unnest(allowed) x loop
    rows := p -> 'tables' -> t;
    if rows is null or jsonb_array_length(rows) = 0 then continue; end if;
    select array_agg(a.attname::text order by array_position(i.indkey, a.attnum)) into pk
      from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = t::regclass and i.indisprimary;
    select string_agg(format('%I', a.attname), ', ' order by a.attnum),
           string_agg(format('%I = excluded.%I', a.attname, a.attname), ', ' order by a.attnum) filter (where not a.attname = any(pk))
      into cols, upd
      from pg_attribute a where a.attrelid = t::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = '';
    execute format('insert into %I (%s) overriding system value select %s from jsonb_populate_recordset(null::%I, $1)
                    on conflict (%s) do update set %s', t, cols, cols, t,
                   (select string_agg(format('%I', c), ', ') from unnest(pk) c), upd) using rows;
    stored := stored + jsonb_array_length(rows);
  end loop;
  delete from item_limit l using jsonb_array_elements(coalesce(p -> 'deletes' -> 'item_limit', '[]')) d
   where l.site_id = p_site and l.site_id = (d ->> 'site_id')::smallint and l.product_id = (d ->> 'product_id')::bigint;
  set local session_replication_role = origin;

  -- What the cloud does when a bill closes, reopens or is refunded: the same as for a bill taken here.
  for o in select g.*, pr.status as was from guest_order g join jsonb_array_elements(coalesce(p -> 'tables' -> 'guest_order', '[]')) r
             on g.id = (r ->> 'id')::uuid left join sync_prev_order pr on pr.id = g.id loop
    if o.status = 'closed' and o.was is distinct from 'closed' and not o.training then
      insert into indicater_outbox (order_id, site_id) values (o.id, o.site_id)
      on conflict (order_id) do update set
        status = 'pending', resync = (indicater_outbox.cash_sale_id is not null or indicater_outbox.card_sale_id is not null),
        cash_lines_done = false, card_lines_done = false, attempts = 0, next_at = now(), last_error = null,
        version = indicater_outbox.version + 1;
      if o.leat_contact_uuid is not null then
        insert into leat_job (order_id, site_id, kind) values (o.id, o.site_id,
          case when exists (select 1 from leat_job where order_id = o.id and kind = 'credit') then 'credit_adjust' else 'credit' end);
      end if;
      insert into leat_job (order_id, site_id, kind, claim_id)
      select o.id, o.site_id, 'voucher_redeem', c.id from leat_claim c
       where c.order_id = o.id and c.kind = 'voucher' and c.status = 'held'
         and not exists (select 1 from leat_job j where j.claim_id = c.id and j.kind = 'voucher_redeem');
      if order_paid(o.id) <> order_due(o.id) then
        insert into sync_flag (site_id, order_id, problem)
        values (p_site, o.id, format('closed with %s paid against %s due', order_paid(o.id), order_due(o.id)));
      end if;
    elsif o.status = 'open' and o.was = 'closed' then
      update indicater_outbox set status = 'held' where order_id = o.id and status <> 'held';
    end if;
  end loop;
  for o in select f.*, pr.status as was from refund f join jsonb_array_elements(coalesce(p -> 'tables' -> 'refund', '[]')) r
             on f.id = (r ->> 'id')::uuid left join sync_prev_refund pr on pr.id = f.id loop
    if o.status = 'done' and o.was is distinct from 'done' then
      update indicater_outbox set
        status = case when status = 'held' then 'held' else 'pending' end,
        resync = (cash_sale_id is not null or card_sale_id is not null),
        cash_lines_done = false, card_lines_done = false, attempts = 0, next_at = now(), last_error = null,
        version = version + 1
       where order_id = o.order_id;
      if not o.on_open and exists (select 1 from leat_job where order_id = o.order_id and kind = 'credit') then
        insert into leat_job (order_id, site_id, kind) values (o.order_id, o.site_id, 'credit_adjust');
      end if;
    end if;
  end loop;
  for o in select d.*, pr.removed_at as was from order_discount d join jsonb_array_elements(coalesce(p -> 'tables' -> 'order_discount', '[]')) r
             on d.id = (r ->> 'id')::uuid left join sync_prev_discount pr on pr.id = d.id loop
    if o.removed_at is not null and o.was is null and o.leat_claim_id is not null then
      insert into leat_job (order_id, site_id, kind, claim_id)
      select c.order_id, c.site_id, case c.kind when 'voucher' then 'voucher_release' else 'reward_reverse' end, c.id
        from leat_claim c where c.id = o.leat_claim_id;
    end if;
  end loop;

  return jsonb_build_object('stored', stored, 'journaled', journaled);
end $$;
revoke all on function sync_apply(smallint, jsonb) from public;
grant execute on function sync_apply(smallint, jsonb) to epos_app;
