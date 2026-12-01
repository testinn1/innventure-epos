-- Clocking in and out on the till, sent to Workforce.com.
--
--  * Staff clock in, start and end breaks, and clock out with their PIN at any till of their
--    site. The database keeps the order sensible (no break without being clocked in, and so on)
--    and the time is the server's, never the till's.
--  * Each clock event is queued and sent to Workforce as a clock-in of type start, break_start,
--    break_finish or finish for the linked Workforce user. Staff are linked to their Workforce
--    user by a manager in the back office.
--  * Events cannot be edited or deleted, and each is journaled.

alter table staff add column workforce_user_id int check (workforce_user_id is null or workforce_user_id > 0);
create unique index staff_workforce_user on staff (workforce_user_id) where workforce_user_id is not null;
grant update (workforce_user_id) on staff to epos_app;

alter table site add column workforce_team_id int check (workforce_team_id is null or workforce_team_id > 0);
grant update (workforce_team_id) on site to epos_app;

create table clock_event (
  id               uuid primary key default gen_random_uuid(),
  site_id          smallint not null references site,
  staff_id         bigint not null references staff,
  device_id        uuid not null references device,
  kind             text not null check (kind in ('start', 'break_start', 'break_finish', 'finish')),
  at               timestamptz not null default now(),
  idempotency_key  uuid not null unique,
  status           text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempts         int not null default 0,
  next_at          timestamptz not null default now(),
  last_error       text check (last_error is null or length(last_error) <= 300),
  workforce_id     bigint
);
create index clock_event_staff on clock_event (staff_id, at desc);
create index clock_event_due on clock_event (next_at) where status = 'pending';

-- A shift longer than this is treated as forgotten: the next clock is a new start.
create function clock_max_shift() returns interval language sql immutable as $$ select interval '16 hours' $$;

-- Where someone is: 'out', 'in' or 'break', and since when.
create function clock_state(p_staff bigint) returns table (state text, since timestamptz, shift_start timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  with last as (select kind, at from clock_event where staff_id = p_staff order by at desc, id desc limit 1),
       st as (select max(at) as at from clock_event where staff_id = p_staff and kind = 'start')
  select case when last.kind is null or last.kind = 'finish' or st.at is null or st.at < now() - clock_max_shift() then 'out'
              when last.kind = 'break_start' then 'break' else 'in' end,
         last.at,
         case when st.at >= now() - clock_max_shift() then st.at end
    from (select 1) one left join last on true left join st on true
$$;

create function clock_event_before() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  cur text;
begin
  if tg_op <> 'INSERT' then
    -- Only the sending state moves on; what happened, who and when never change.
    if (new.id, new.site_id, new.staff_id, new.device_id, new.kind, new.at, new.idempotency_key)
       is distinct from (old.id, old.site_id, old.staff_id, old.device_id, old.kind, old.at, old.idempotency_key) then
      raise exception 'clock records cannot be edited' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;
  if app_site() is null or app_device() is null then
    raise exception 'clocking needs an enrolled till' using errcode = 'insufficient_privilege';
  end if;
  if not exists (select 1 from staff_site ss join staff s on s.id = ss.staff_id where ss.staff_id = new.staff_id and ss.site_id = app_site() and s.active) then
    raise exception 'not set up to work at this site' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(7305, new.staff_id::int);
  select state into cur from clock_state(new.staff_id);
  if new.kind = 'start' and cur <> 'out' then raise exception 'already clocked in' using errcode = 'check_violation'; end if;
  if new.kind = 'break_start' and cur <> 'in' then raise exception 'you need to be clocked in to start a break' using errcode = 'check_violation'; end if;
  if new.kind = 'break_finish' and cur <> 'break' then raise exception 'you are not on a break' using errcode = 'check_violation'; end if;
  if new.kind = 'finish' and cur = 'out' then raise exception 'you are not clocked in' using errcode = 'check_violation'; end if;
  new.site_id := app_site();
  new.device_id := app_device();
  new.at := now();
  new.status := 'pending'; new.attempts := 0; new.next_at := now(); new.last_error := null; new.workforce_id := null;
  return new;
end $$;
create trigger clock_event_guard before insert or update on clock_event for each row execute function clock_event_before();
create trigger clock_event_no_delete before delete on clock_event for each row execute function forbid_change();

create function journal_clock_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('clock.' || new.kind, new.site_id, jsonb_build_object('clock', new.id, 'staff', new.staff_id));
  return null;
end $$;
create trigger clock_event_journal after insert on clock_event for each row execute function journal_clock_event();

alter table clock_event enable row level security;
create policy site_only on clock_event to epos_app using (site_id = app_site()) with check (site_id = app_site());
create policy admin_read on clock_event to epos_app using (app_admin() is not null);
-- The sender (no site context) works through these two functions instead.
grant select, insert on clock_event to epos_app;

create function clock_events_due(p_limit int) returns table (id uuid, staff_id bigint, kind text, at timestamptz, attempts int,
  workforce_user_id int, team_id int)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.id, e.staff_id, e.kind, e.at, e.attempts, s.workforce_user_id, si.workforce_team_id
    from clock_event e join staff s on s.id = e.staff_id join site si on si.id = e.site_id
   where e.status = 'pending' and e.next_at <= now() order by e.at limit p_limit
$$;

create function clock_event_result(p_id uuid, p_ok boolean, p_workforce_id bigint, p_error text, p_retry_minutes int)
returns void language sql security definer set search_path = public, pg_temp as $$
  update clock_event set
    status = case when p_ok then 'sent' when attempts + 1 >= 30 then 'failed' else 'pending' end,
    workforce_id = coalesce(p_workforce_id, workforce_id),
    attempts = case when p_ok then attempts else attempts + 1 end,
    last_error = case when p_ok then null else left(p_error, 300) end,
    next_at = now() + make_interval(mins => p_retry_minutes)
   where id = p_id
$$;

-- Waiting for a manager to link someone is not a failed attempt: just look again later.
create function clock_event_wait(p_id uuid, p_reason text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update clock_event set last_error = left(p_reason, 300), next_at = now() + interval '10 minutes' where id = p_id
$$;

revoke all on function clock_events_due(int), clock_event_result(uuid, boolean, bigint, text, int), clock_event_wait(uuid, text) from public;
grant execute on function clock_events_due(int), clock_event_result(uuid, boolean, bigint, text, int), clock_event_wait(uuid, text), clock_state(bigint) to epos_app;
grant update (status, attempts, next_at) on clock_event to epos_app;
