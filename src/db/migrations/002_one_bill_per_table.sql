-- A table can have only one open bill at a time, so rounds cannot be split across
-- duplicate bills and one of them quietly left unpaid.
create unique index guest_order_one_open_per_table
  on guest_order (site_id, lower(table_label))
  where status = 'open' and order_type = 'table';
