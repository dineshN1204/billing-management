-- 0078: inward challan accepts declared quantity on save
--
-- Creating an inward DC is final: the quantity typed on the Material details
-- form is treated as the accepted quantity, so no separate receipt or
-- inspection step is needed before an outward DC can be created against it.
--
-- app_private.dc_save_document inserts declared_qty but leaves accepted_qty at
-- its default (0), which made dc_inward_line_available report zero and kept the
-- "Create outward DC" button disabled. A before-insert trigger on dc_items
-- mirrors declared_qty into accepted_qty for inward documents only.

begin;

create or replace function app_private.dc_inward_accept_declared_on_save()
returns trigger
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_dc_type text;
begin
  select d.dc_type into v_dc_type
  from public.dc_documents d
  where d.id = new.dc_id
    and d.organization_id = new.organization_id;

  if v_dc_type = 'inward' then
    new.accepted_qty := new.declared_qty;
  end if;

  return new;
end;
$$;

create trigger dc_inward_accept_declared_on_save
  before insert on public.dc_items
  for each row
  execute function app_private.dc_inward_accept_declared_on_save();

commit;
