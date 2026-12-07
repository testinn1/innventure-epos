-- The journals sent up by site servers: readable in Home Office, and by nothing else in the
-- cloud (a till or site server could already only see its own site's rows through the code;
-- now the database says so too).
alter table site_journal enable row level security;
create policy site_only on site_journal to epos_app using (site_id = app_site());
create policy admin_read on site_journal to epos_app using (app_admin() is not null);
