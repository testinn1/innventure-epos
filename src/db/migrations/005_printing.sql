-- Printing through the site hub.
--
--  * Each site has a register of printers. A printer address must be on the pub's own
--    network (or the hub machine itself) and on a printer port, so a hub can never be used
--    to send data anywhere else.
--  * The server renders tickets to printer bytes and queues them; the hub at the site
--    collects its own site's jobs, sends them, and reports back. Jobs are retried and a
--    failure is visible on the tills.
--  * A hub is its own kind of device: nobody signs in on it, and it can only collect and
--    report print jobs for its site.

alter table device drop constraint device_kind_check;
alter table device add constraint device_kind_check check (kind in ('till', 'kitchen', 'hub'));

-- When the hub last asked for work, so tills can warn if it has stopped.
alter table device add column last_seen_at timestamptz;
grant update (last_seen_at) on device to epos_app;

create table printer (
  id        uuid primary key default gen_random_uuid(),
  site_id   smallint not null references site,
  name      text not null check (length(name) between 1 and 40),
  station   text not null check (station in ('kitchen', 'bar', 'receipt')),
  host      inet not null check (
              host << '10.0.0.0/8'::inet or host << '172.16.0.0/12'::inet or
              host << '192.168.0.0/16'::inet or host << '127.0.0.0/8'::inet),
  port      int  not null default 9100 check (port between 9100 and 9109),
  language  text not null default 'escpos' check (language in ('escpos', 'escpos-impact')),
  columns   int  not null default 48 check (columns between 24 and 64),
  model     text check (model is null or length(model) <= 60),
  active    boolean not null default true,
  unique (site_id, name)
);

create table print_job (
  id             bigint generated always as identity primary key,
  site_id        smallint not null references site,
  printer_id     uuid not null references printer,
  kind           text not null check (kind in ('send', 'away', 'void', 'test')),
  order_id       uuid references guest_order,
  body           bytea not null check (length(body) between 1 and 65536),
  status         text not null default 'queued' check (status in ('queued', 'claimed', 'done', 'failed')),
  attempts       int  not null default 0,
  claimed_until  timestamptz,
  created_at     timestamptz not null default now(),
  done_at        timestamptz,
  error          text check (error is null or length(error) <= 200)
);
create index print_job_waiting on print_job (site_id, status, id) where status in ('queued', 'claimed');

alter table printer   enable row level security;
alter table print_job enable row level security;
create policy site_only on printer   to epos_app using (site_id = app_site());
create policy site_only on print_job to epos_app using (site_id = app_site()) with check (site_id = app_site());

create trigger print_job_no_delete before delete on print_job for each row execute function forbid_change();

grant select on printer to epos_app;
grant select, insert on print_job to epos_app;
grant update (status, attempts, claimed_until, done_at, error) on print_job to epos_app;
