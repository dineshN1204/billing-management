-- 0069: return the product name / description in dc_inward_lines
--
-- The outward DC picker ("Against inward challans") lists the inward lines a
-- delivery can be built from. It showed the part number, drawing and
-- quantities, but not the product name, so an operator could not tell what a
-- line was without opening the inward challan. And when a line was picked,
-- the new outward line's description fell back to the part number
-- (addFromSource set `description: line.part_number`), so the outward DC's
-- PDF printed a blank or part-number DESCRIPTION column and the bill inherited
-- it.
--
-- This adds a `description` column to dc_inward_lines, resolved as:
--   1. the inward item's own description (what was typed / picked on the
--      inward challan),
--   2. else the product's name (from the catalog, by product_id),
--   3. else the part number.
--
-- It is also added to the free-text filter, so the picker search can find a
-- line by product name.
--
-- The function must be dropped and recreated: adding a column to a RETURNS
-- TABLE changes the return type, which CREATE OR REPLACE cannot do (the same
-- precedent as 0032).

begin;

drop function if exists public.dc_inward_lines(uuid, uuid, text);

create function public.dc_inward_lines(
  p_org uuid,
  p_party uuid,
  p_query text default null
)
returns table (
  inward_dc_id uuid,
  inward_dc_number text,
  inward_dc_date date,
  inward_status text,
  item_id uuid,
  line_no integer,
  part_number text,
  customer_part_number text,
  customer_dc_number text,
  drawing_number text,
  drawing_revision text,
  batch_lot_no text,
  unit text,
  description text,
  received_qty numeric,
  accepted_qty numeric,
  rejected_qty numeric,
  pending_inspection_qty numeric,
  inspection_status text,
  fully_inspected boolean,
  machining_rejection_qty numeric,
  dispatched_qty numeric,
  available_qty numeric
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

  if p_party is null then
    perform app_private.raise_validation('party_id', 'is required');
  end if;

  return query
  with src as (
    select
      i.id as item_id,
      i.line_no,
      i.part_number,
      i.customer_part_number,
      i.customer_dc_number,
      i.drawing_number,
      i.drawing_revision,
      i.batch_lot_no,
      i.unit,
      coalesce(nullif(btrim(i.description), ''), p.name, i.part_number) as description,
      i.received_qty,
      i.accepted_qty,
      i.rejected_qty,
      i.pending_inspection_qty,
      i.inspection_status,
      d.id as dc_id,
      d.dc_number,
      d.dc_date,
      d.status,
      d.external_dc_number
    from public.dc_items i
    left join public.products p
      on p.organization_id = i.organization_id and p.id = i.product_id
    join public.dc_documents d
      on d.organization_id = i.organization_id and d.id = i.dc_id
    where i.organization_id = p_org
      and d.party_id = p_party
      and d.dc_type = 'inward'
      and d.deleted_at is null
      and d.status not in ('draft', 'cancelled')
  ),
  filtered as (
    select s.*
    from src s
    where p_query is null or btrim(p_query) = '' or (
      s.part_number ilike '%' || p_query || '%'
      or coalesce(s.customer_dc_number, '') ilike '%' || p_query || '%'
      or coalesce(s.external_dc_number, '') ilike '%' || p_query || '%'
      or s.dc_number ilike '%' || p_query || '%'
      or coalesce(s.drawing_number, '') ilike '%' || p_query || '%'
      or coalesce(s.description, '') ilike '%' || p_query || '%'
    )
  )
  select
    f.dc_id,
    f.dc_number,
    f.dc_date,
    f.status,
    f.item_id,
    f.line_no,
    f.part_number,
    f.customer_part_number,
    f.customer_dc_number,
    f.drawing_number,
    f.drawing_revision,
    f.batch_lot_no,
    f.unit,
    f.description,
    f.received_qty,
    f.accepted_qty,
    f.rejected_qty,
    f.pending_inspection_qty,
    f.inspection_status,
    (f.pending_inspection_qty <= 0 and f.inspection_status <> 'not_required')
      or f.inspection_status = 'not_required',
    coalesce((
      select sum(m.machining_rejection_quantity)
      from public.dc_machining_results m
      join public.dc_items oi
        on oi.organization_id = m.organization_id and oi.id = m.source_dc_item_id
      where m.organization_id = p_org and oi.source_inward_item_id = f.item_id
    ), 0),
    coalesce((
      select sum(oi.qty_dispatched)
      from public.dc_items oi
      join public.dc_documents od
        on od.organization_id = oi.organization_id and od.id = oi.dc_id
      where oi.organization_id = p_org
        and oi.source_inward_item_id = f.item_id
        and od.dc_type = 'outward_customer'
        and od.status not in ('draft', 'cancelled')
        and od.deleted_at is null
    ), 0),
    app_private.dc_inward_line_available(p_org, f.item_id)
  from filtered f
  where app_private.dc_inward_line_available(p_org, f.item_id) > 0
  order by (f.pending_inspection_qty <= 0) desc, f.dc_date desc, f.dc_number desc, f.line_no;
end;
$$;

revoke all on function public.dc_inward_lines(uuid, uuid, text) from public, anonymous;
grant execute on function public.dc_inward_lines(uuid, uuid, text) to authenticated;

commit;
