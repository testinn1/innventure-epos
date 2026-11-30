-- A logo at the top of each site's receipts, stored as a 1-bit bitmap ready for the printer:
-- one bit per dot, rows padded to whole bytes, black = 1. The back office makes it from the
-- uploaded picture in the browser, so the server never has to open image files.
alter table site
  add column logo_bitmap bytea,
  add column logo_width int,
  add column logo_height int,
  add constraint logo_shape check (
    (logo_bitmap is null and logo_width is null and logo_height is null) or
    (logo_width between 8 and 576 and logo_width % 8 = 0 and logo_height between 1 and 400
     and length(logo_bitmap) = logo_width / 8 * logo_height));

grant update (logo_bitmap, logo_width, logo_height) on site to epos_app;

create or replace function journal_site() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform journal_write('site.changed', new.id, jsonb_build_object(
    'legal_name', new.legal_name, 'address', new.address, 'vat_number', new.vat_number,
    'service_charge_bp', new.service_charge_bp, 'old_service_charge_bp', old.service_charge_bp,
    'logo_changed', new.logo_bitmap is distinct from old.logo_bitmap,
    'logo', case when new.logo_bitmap is null then null else new.logo_width || 'x' || new.logo_height end));
  return null;
end $$;
