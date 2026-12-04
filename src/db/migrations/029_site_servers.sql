-- Site servers (offline mode, phase 1).
--
-- Each site runs a copy of the EPOS on one till PC. It checks PINs and device tokens with
-- keys of its own, derived from the cloud's, so a site PC never holds the company-wide ones.
-- The cloud keeps each site's lookups next to the company-wide ones:
--  * device.site_token_hash: the device token hashed with its site's key, made at enrolment
--    and whenever the device talks to the cloud;
--  * staff_site_pin: the PIN hashed with each site's key, made whenever the PIN is set or used
--    in the cloud. Only store_site_pins() writes it, and only for someone whose PIN the caller
--    has just proved it knows.
alter table device add column site_token_hash bytea unique check (site_token_hash is null or length(site_token_hash) = 32);
grant update (site_token_hash) on device to epos_app;

create table staff_site_pin (
  staff_id bigint   not null,
  site_id  smallint not null,
  lookup   bytea    not null check (length(lookup) = 32),
  primary key (staff_id, site_id),
  foreign key (staff_id, site_id) references staff_site (staff_id, site_id) on delete cascade
);
revoke all on staff_site_pin from public;
grant select on staff_site_pin to epos_app;

-- p_company_lookup is the PIN under the company-wide key: it must match the person's own,
-- so this can only record a PIN that really is theirs.
create function store_site_pins(p_staff bigint, p_company_lookup bytea, p_sites smallint[], p_lookups bytea[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from staff where id = p_staff and pin_lookup = p_company_lookup) then
    raise exception 'that is not this person''s PIN' using errcode = 'insufficient_privilege';
  end if;
  insert into staff_site_pin (staff_id, site_id, lookup)
  select p_staff, s, l from unnest(p_sites, p_lookups) as u(s, l)
   where exists (select 1 from staff_site where staff_id = p_staff and site_id = s)
  on conflict (staff_id, site_id) do update set lookup = excluded.lookup;
end $$;
revoke all on function store_site_pins(bigint, bytea, smallint[], bytea[]) from public;
grant execute on function store_site_pins(bigint, bytea, smallint[], bytea[]) to epos_app;

-- On a site server: its keys and sync progress. Owner only; the API role cannot read it.
create table site_key (
  name  text primary key,
  value text not null
);
revoke all on site_key from public;
revoke all on site_key from epos_app;
