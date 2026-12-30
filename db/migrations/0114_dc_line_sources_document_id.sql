-- ---------------------------------------------------------------------------
-- 0114 - dc_line_sources reported the inward ITEM's id in the document column
--
-- 0031 created dc_line_sources with a RETURNS TABLE whose fourth column is
-- `source_inward_dc_id uuid`, but the select's fourth expression was `si.id`
-- - the inward ITEM's id. PostgreSQL maps a RETURN QUERY's expressions to the
-- table's columns positionally, so every row came back carrying the item's
-- uuid in the document's column.
--
-- The only consumer is loadDcBundle in src/lib/dc-api.ts, which merges the
-- result into each outward line. The outward challan's detail page then builds
--
--     <Link to={`/dc/inward/${item.source_inward_dc_id}`}>
--
-- i.e. /dc/inward/<inward item uuid>. That uuid exists in dc_items and never
-- in dc_documents, so the page loads and reports "Challan not found" for a
-- challan that plainly exists. The number printed beside the link
-- (source_inward_dc_number, resolved through the same join) was correct all
-- along, which is what made the defect hard to see.
--
-- The fix is the one expression the fourth position needs: `si.dc_id`. The
-- join to sd already resolves that document, so the number beside it was
-- always right; only the id was wrong.
--
-- Because the link is derived on read - dc_items.source_inward_item_id is the
-- only stored fact, and dc_line_sources joins the document id on top of it at
-- every load - applying this migration repairs every existing outward
-- challan's link at once. No row is rewritten.
--
-- Same signature, same return type, same guard and grants: a create or
-- replace of the body. Forward-only, no data changes.
-- ---------------------------------------------------------------------------

begin;

create or replace function public.dc_line_sources(p_org uuid, p_dc_id uuid)
returns table (
  item_id uuid,
  line_no integer,
  source_inward_item_id uuid,
  source_inward_dc_id uuid,
  source_inward_dc_number text,
  source_inward_line_no integer,
  source_inward_customer_dc_number text,
  source_inward_accepted_qty numeric,
  source_available_qty numeric
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  return query
  select
    oi.id,
    oi.line_no,
    oi.source_inward_item_id,
    si.dc_id,
    sd.dc_number,
    si.line_no,
    si.customer_dc_number,
    si.accepted_qty,
    app_private.dc_inward_line_available(p_org, si.id)
  from public.dc_items oi
  join public.dc_documents d
    on d.organization_id = oi.organization_id and d.id = oi.dc_id
  left join public.dc_items si
    on si.organization_id = oi.organization_id and si.id = oi.source_inward_item_id
  left join public.dc_documents sd
    on sd.organization_id = si.organization_id and sd.id = si.dc_id
  where oi.organization_id = p_org
    and oi.dc_id = p_dc_id
    and d.deleted_at is null
    and oi.source_inward_item_id is not null
  order by oi.line_no;
end;
$$;

revoke all on function public.dc_line_sources(uuid, uuid) from public, anonymous;
grant execute on function public.dc_line_sources(uuid, uuid) to authenticated;

commit;
