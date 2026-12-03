-- Till layouts get a top level: each page belongs to a section (Food, Drink, Accommodation, Retail...).
-- The till shows the sections first; tapping one shows its pages (Small plates, Large plates; Red, White, Soft).
alter table till_layout_page add column section text check (section is null or length(section) between 1 and 20);
grant insert (section) on till_layout_page to epos_app;
