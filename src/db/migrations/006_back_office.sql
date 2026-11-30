-- Back office: Home Office managers who look after products, prices, staff, tills and printers.
--
-- The database is the gatekeeper, not the API:
--  * Passwords (bcrypt) and authenticator-app codes (TOTP, RFC 6238) are checked here, in
--    functions the API can call but whose secrets it can never read.
--  * Only those functions can create a session. The API holds the session token for the
--    browser; the database stores only its hash.
--  * Products, site prices, staff, staff roles, tills/screens/hubs and printers can only be
--    changed by the API while it presents a live manager session token. So even a
--    compromised API cannot change a price or add a member of staff on its own.
--  * Every change is journaled with the manager who made it.

-- ---------------------------------------------------------------- products: fields from Tevalis

alter table product
  add column category text check (category is null or length(category) <= 60),
  add column measure text check (measure is null or length(measure) <= 30),
  add column sold_by_weight boolean not null default false,
  add column tevalis_product_id int;

-- ---------------------------------------------------------------- managers and sessions

create table admin_user (
  id                    bigint generated always as identity primary key,
  email                 text not null unique check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  display_name          text not null check (length(display_name) between 1 and 60),
  role                  text not null check (role in ('admin', 'editor')),
  password_hash         text not null,
  totp_key              bytea,
  totp_enabled          boolean not null default false,
  totp_last_step        bigint not null default 0,
  failed_logins         int not null default 0,
  locked_until          timestamptz,
  must_change_password  boolean not null default false,
  active                boolean not null default true,
  created_at            timestamptz not null default now(),
  created_by            bigint references admin_user,
  last_login_at         timestamptz
);

create table admin_session (
  id          uuid primary key default gen_random_uuid(),
  admin_id    bigint not null references admin_user,
  token_hash  bytea not null unique,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  idle_until  timestamptz not null,
  revoked_at  timestamptz,
  ip          text,
  user_agent  text
);

-- ---------------------------------------------------------------- base32 and TOTP

create function base32_encode(p bytea) returns text language plpgsql immutable as $$
declare
  alphabet constant text := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  bits bigint := 0; nbits int := 0; out text := ''; i int;
begin
  for i in 0 .. length(p) - 1 loop
    bits := (bits << 8) | get_byte(p, i); nbits := nbits + 8;
    while nbits >= 5 loop
      out := out || substr(alphabet, ((bits >> (nbits - 5)) & 31)::int + 1, 1);
      nbits := nbits - 5;
    end loop;
    bits := bits & ((1::bigint << nbits) - 1);
  end loop;
  if nbits > 0 then out := out || substr(alphabet, ((bits << (5 - nbits)) & 31)::int + 1, 1); end if;
  return out;
end $$;

-- Six-digit code for one 30-second step (RFC 6238, HMAC-SHA1, as used by authenticator apps).
create function totp_code(p_key bytea, p_step bigint) returns int language plpgsql immutable as $$
declare h bytea; o int;
begin
  h := hmac(int8send(p_step), p_key, 'sha1');
  o := get_byte(h, 19) & 15;
  return ((((get_byte(h, o) & 127)::bigint << 24) | (get_byte(h, o + 1)::bigint << 16)
          | (get_byte(h, o + 2)::bigint << 8) | get_byte(h, o + 3)) % 1000000)::int;
end $$;

-- ---------------------------------------------------------------- who is signed in

create function app_admin() returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select s.admin_id from admin_session s join admin_user u on u.id = s.admin_id
   where nullif(current_setting('app.admin_token', true), '') is not null
     and s.token_hash = digest(current_setting('app.admin_token', true), 'sha256')
     and s.revoked_at is null and s.expires_at > now() and s.idle_until > now() and u.active
$$;

create function app_admin_role() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select role from admin_user where id = app_admin()
$$;

-- Journal entries made while a manager is signed in record who it was.
create or replace function journal_write(p_event text, p_site smallint, p_data jsonb, p_approver bigint default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare who bigint := app_admin();
begin
  insert into journal (site_id, device_id, actor_staff_id, approver_staff_id, event, data, prev_hash, hash)
  values (p_site,
          nullif(current_setting('app.device_id', true), '')::uuid,
          nullif(current_setting('app.staff_id', true), '')::bigint,
          p_approver, p_event,
          case when who is null then p_data else p_data || jsonb_build_object('admin', who) end,
          '\x'::bytea, '\x'::bytea);
end $$;

-- ---------------------------------------------------------------- sign-in

create function admin_password_ok(p text) returns boolean language sql immutable as $$
  select length(p) between 12 and 72
$$;

-- The very first manager. Works only while there are none.
create function admin_setup(p_email text, p_name text, p_password text) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare new_id bigint;
begin
  perform pg_advisory_xact_lock(7302);
  if exists (select 1 from admin_user) then
    raise exception 'set-up has already been done' using errcode = 'insufficient_privilege';
  end if;
  if not admin_password_ok(p_password) then
    raise exception 'password must be 12 to 72 characters' using errcode = 'check_violation';
  end if;
  insert into admin_user (email, display_name, role, password_hash)
  values (lower(trim(p_email)), trim(p_name), 'admin', crypt(p_password, gen_salt('bf', 12)))
  returning id into new_id;
  perform journal_write('admin.setup', null, jsonb_build_object('admin_user', new_id, 'email', lower(trim(p_email))));
  return new_id;
end $$;

-- Returns {status: ok|bad|locked|enrol|need_code, ...}. Never raises on a bad attempt, so
-- the failure count and lockout are always saved.
create function admin_login(p_email text, p_password text, p_code text, p_ip text, p_ua text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  u admin_user%rowtype;
  step bigint := floor(extract(epoch from clock_timestamp()) / 30);
  matched bigint;
  s bigint;
  token text;
begin
  select * into u from admin_user where email = lower(trim(p_email)) for update;
  if not found or not u.active then
    perform crypt(coalesce(p_password, ''), gen_salt('bf', 12)); -- same time as a real check
    return jsonb_build_object('status', 'bad');
  end if;
  if u.locked_until > now() then return jsonb_build_object('status', 'locked'); end if;

  if u.password_hash <> crypt(coalesce(p_password, ''), u.password_hash) then
    update admin_user set failed_logins = failed_logins + 1,
           locked_until = case when failed_logins + 1 >= 10 then now() + interval '15 minutes' end
     where id = u.id;
    perform journal_write('admin.login_failed', null, jsonb_build_object('admin_user', u.id, 'ip', p_ip));
    return jsonb_build_object('status', 'bad');
  end if;

  -- First sign-in: set up the authenticator app before anything else.
  if not u.totp_enabled and (u.totp_key is null or p_code is null or p_code = '') then
    if u.totp_key is null then
      update admin_user set totp_key = gen_random_bytes(20) where id = u.id returning * into u;
    end if;
    return jsonb_build_object('status', 'enrol', 'secret', base32_encode(u.totp_key),
      'otpauth', format('otpauth://totp/Innventure%%20EPOS:%s?secret=%s&issuer=Innventure%%20EPOS&digits=6&period=30',
                        replace(u.email, '@', '%40'), base32_encode(u.totp_key)));
  end if;

  if p_code is null or p_code !~ '^\d{6}$' then return jsonb_build_object('status', 'need_code'); end if;

  for s in step - 1 .. step + 1 loop
    if s > u.totp_last_step and totp_code(u.totp_key, s) = p_code::int then matched := s; exit; end if;
  end loop;
  if matched is null then
    update admin_user set failed_logins = failed_logins + 1,
           locked_until = case when failed_logins + 1 >= 10 then now() + interval '15 minutes' end
     where id = u.id;
    perform journal_write('admin.login_failed', null, jsonb_build_object('admin_user', u.id, 'ip', p_ip, 'reason', 'code'));
    return jsonb_build_object('status', 'bad');
  end if;

  update admin_user set totp_enabled = true, totp_last_step = matched, failed_logins = 0, locked_until = null,
         last_login_at = now() where id = u.id;
  token := encode(gen_random_bytes(32), 'hex');
  insert into admin_session (admin_id, token_hash, expires_at, idle_until, ip, user_agent)
  values (u.id, digest(token, 'sha256'), now() + interval '12 hours', now() + interval '30 minutes',
          left(p_ip, 60), left(p_ua, 200));
  perform journal_write('admin.login', null, jsonb_build_object('admin_user', u.id, 'ip', p_ip));
  return jsonb_build_object('status', 'ok', 'token', token, 'must_change_password', u.must_change_password);
end $$;

-- Keeps a session alive while it is in use; signs it out after 30 idle minutes.
create function admin_touch() returns void
language sql security definer set search_path = public, pg_temp as $$
  update admin_session set idle_until = now() + interval '30 minutes'
   where token_hash = digest(current_setting('app.admin_token', true), 'sha256')
     and revoked_at is null and expires_at > now() and idle_until > now()
$$;

create function admin_logout() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('admin.logout', null, jsonb_build_object('admin_user', app_admin()));
  update admin_session set revoked_at = now()
   where token_hash = digest(current_setting('app.admin_token', true), 'sha256') and revoked_at is null;
end $$;

create function admin_change_password(p_old text, p_new text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me bigint := app_admin(); u admin_user%rowtype;
begin
  if me is null then raise exception 'sign in first' using errcode = 'insufficient_privilege'; end if;
  select * into u from admin_user where id = me;
  if u.password_hash <> crypt(p_old, u.password_hash) then
    raise exception 'current password is wrong' using errcode = 'check_violation';
  end if;
  if not admin_password_ok(p_new) then raise exception 'password must be 12 to 72 characters' using errcode = 'check_violation'; end if;
  update admin_user set password_hash = crypt(p_new, gen_salt('bf', 12)), must_change_password = false where id = me;
  -- Sign out everywhere else.
  update admin_session set revoked_at = now() where admin_id = me and revoked_at is null
     and token_hash <> digest(current_setting('app.admin_token', true), 'sha256');
  perform journal_write('admin.password_changed', null, jsonb_build_object('admin_user', me));
end $$;

-- Admins add other managers. The new manager must change the password and set up their
-- authenticator app at first sign-in.
create function admin_create_user(p_email text, p_name text, p_role text, p_password text) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare new_id bigint;
begin
  if app_admin_role() is distinct from 'admin' then
    raise exception 'only an admin can add managers' using errcode = 'insufficient_privilege';
  end if;
  if not admin_password_ok(p_password) then raise exception 'password must be 12 to 72 characters' using errcode = 'check_violation'; end if;
  insert into admin_user (email, display_name, role, password_hash, must_change_password, created_by)
  values (lower(trim(p_email)), trim(p_name), p_role, crypt(p_password, gen_salt('bf', 12)), true, app_admin())
  returning id into new_id;
  perform journal_write('admin.user_added', null, jsonb_build_object('admin_user', new_id, 'email', lower(trim(p_email)), 'role', p_role));
  return new_id;
end $$;

-- Admins switch managers off (signing them out at once) or on, or reset their authenticator.
create function admin_update_user(p_id bigint, p_active boolean, p_reset_2fa boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_admin_role() is distinct from 'admin' then
    raise exception 'only an admin can change managers' using errcode = 'insufficient_privilege';
  end if;
  if p_id = app_admin() and p_active = false then
    raise exception 'you cannot switch yourself off' using errcode = 'check_violation';
  end if;
  update admin_user set active = p_active,
         totp_enabled = case when p_reset_2fa then false else totp_enabled end,
         totp_key = case when p_reset_2fa then null else totp_key end,
         failed_logins = 0, locked_until = null
   where id = p_id;
  if not p_active or p_reset_2fa then
    update admin_session set revoked_at = now() where admin_id = p_id and revoked_at is null;
  end if;
  perform journal_write('admin.user_changed', null, jsonb_build_object('admin_user', p_id, 'active', p_active, 'reset_2fa', p_reset_2fa));
end $$;

-- ---------------------------------------------------------------- only managers change the back office

create function require_admin() returns trigger language plpgsql as $$
begin
  -- Owner-run tasks (migrations, seeding) are not affected; the API role needs a manager.
  if current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create trigger product_admin      before insert or update on product      for each row execute function require_admin();
create trigger site_product_admin before insert or update on site_product for each row execute function require_admin();
create trigger staff_admin        before insert or update on staff        for each row execute function require_admin();
create trigger staff_site_admin   before insert or update or delete on staff_site for each row execute function require_admin();
create trigger printer_admin      before insert or update on printer      for each row execute function require_admin();
create trigger device_admin_insert before insert on device for each row execute function require_admin();

-- Device updates from enrolment, PIN lockout and hub check-ins need no manager; renaming,
-- moving or revoking a device does.
create function device_admin_update() returns trigger language plpgsql as $$
begin
  if (new.name, new.site_id, new.kind, new.station, new.revoked_at)
     is distinct from (old.name, old.site_id, old.kind, old.station, old.revoked_at)
     and current_user = 'epos_app' and app_admin() is null then
    raise exception 'only a signed-in manager can change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger device_admin_update before update on device for each row execute function device_admin_update();

-- Staff changes are journaled (who was added, removed, re-PINned, given which role).
create function journal_staff() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'staff' then
    perform journal_write(case when tg_op = 'INSERT' then 'staff.added' else 'staff.changed' end, null,
      jsonb_build_object('staff', new.id, 'name', new.display_name, 'active', new.active,
                         'pin_changed', tg_op = 'UPDATE' and new.pin_lookup <> old.pin_lookup));
  else
    perform journal_write('staff.role', coalesce(new.site_id, old.site_id), jsonb_build_object(
      'staff', coalesce(new.staff_id, old.staff_id), 'role', case when tg_op = 'DELETE' then null else new.role end));
  end if;
  return null;
end $$;
create trigger journal_staff      after insert or update on staff for each row execute function journal_staff();
create trigger journal_staff_site after insert or update or delete on staff_site for each row execute function journal_staff();

create function journal_device() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform journal_write('device.created', new.site_id, jsonb_build_object('device', new.id, 'name', new.name, 'kind', new.kind));
  elsif new.revoked_at is not null and old.revoked_at is null then
    perform journal_write('device.revoked', new.site_id, jsonb_build_object('device', new.id, 'name', new.name));
  end if;
  return null;
end $$;
create trigger journal_device after insert or update on device for each row execute function journal_device();

create function journal_printer() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write(case when tg_op = 'INSERT' then 'printer.added' else 'printer.changed' end, new.site_id,
    jsonb_build_object('printer', new.id, 'name', new.name, 'station', new.station, 'host', host(new.host),
                       'port', new.port, 'active', new.active));
  return null;
end $$;
create trigger journal_printer after insert or update on printer for each row execute function journal_printer();

-- Managers see and set up printers and print tests at every site.
create policy admin_all on printer   to epos_app using (app_admin() is not null) with check (app_admin() is not null);
create policy admin_all on print_job to epos_app using (app_admin() is not null) with check (app_admin() is not null);
create policy admin_read on journal  to epos_app using (app_admin() is not null);

-- ---------------------------------------------------------------- grants

grant select (id, email, display_name, role, active, totp_enabled, failed_logins, locked_until,
              must_change_password, created_at, last_login_at) on admin_user to epos_app;
grant insert, update (name, vat_code_id, default_course, master_price_pence, service_charge_exempt, active,
                      station, category, measure, sold_by_weight, tevalis_product_id) on product to epos_app;
grant insert, update (name_override, price_pence, available) on site_product to epos_app;
grant insert, update (display_name, pin_lookup, active) on staff to epos_app;
grant insert, update (role), delete on staff_site to epos_app;
grant insert, update (name, station, host, port, language, columns, model, active) on printer to epos_app;
grant insert on device to epos_app;
grant update (name, revoked_at) on device to epos_app;

revoke all on function admin_setup(text, text, text), admin_login(text, text, text, text, text), admin_touch(),
  admin_logout(), admin_change_password(text, text), admin_create_user(text, text, text, text),
  admin_update_user(bigint, boolean, boolean), app_admin(), app_admin_role() from public;
grant execute on function admin_setup(text, text, text), admin_login(text, text, text, text, text), admin_touch(),
  admin_logout(), admin_change_password(text, text), admin_create_user(text, text, text, text),
  admin_update_user(bigint, boolean, boolean), app_admin(), app_admin_role() to epos_app;
