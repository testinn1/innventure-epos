-- Cloud only. A site server has no Dojo, Leat or email keys: it asks the cloud to make those
-- calls for it (routes/proxy.ts). The cloud notes every Dojo payment, card machine session and
-- Leat transaction it made for each site, and only lets that same site act on them again.
create table proxy_ref (
  kind        text not null check (kind in ('intent', 'session', 'leat')),
  ref         text not null check (length(ref) between 1 and 120),
  site_id     smallint not null references site,
  created_at  timestamptz not null default now(),
  primary key (kind, ref)
);
alter table proxy_ref enable row level security;
create policy site_only on proxy_ref to epos_app using (site_id = app_site()) with check (site_id = app_site());
grant select, insert on proxy_ref to epos_app;
