-- 0102 - fix dc_outward_delivery_rejections: converged, correct source inward number
--
-- Migration 0100 created public.dc_outward_delivery_rejections and selected
--
--   si.dc_id,
--   si.dc_number
--
-- where `si` was the alias for public.dc_items joined on source_inward_item_id.
-- The dc_items table has no dc_number column - the delivery challan number
-- lives on public.dc_documents.dc_number - so the whole read-only report RPC
-- failed with:
--
--   column "si.dc_number" does not exist
--
-- Migration 0101 rewrote the function to reach the source inward number through
-- the challan header (sid.dc_number). Neither 0100 nor 0101 is applied to
-- production (production has no dc_outward_delivery_rejections at all), and
-- db-test still carries the buggy 0100 body, so this migration re-creates the
-- corrected definition unconditionally: it is forward-only, idempotent (OR
-- REPLACE on an identical RETURNS TABLE), and converges both branches on the
-- working body regardless of apply order.
--
-- No table is touched and no row is rewritten. Grants, the security-definer
-- guard (auth.uid() + app_private.is_org_member) and search_path are preserved
-- exactly as 0100/0101.

begin;

-- Outward delivery rejections: one row per outward line that recorded a rejection.
create or replace function public.dc_outward_delivery_rejections(p_org uuid, p_from date default null, p_to date default null)
returns table (
  dc_id uuid,
  dc_number text,
  dc_type text,
  dc_date date,
  party_id uuid,
  party_name text,
  line_id uuid,
  line_no integer,
  part_number text,
  declared_qty numeric,
  rejected_qty numeric,
  rejection_reason text,
  source_inward_dc_id uuid,
  source_inward_dc_number text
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
    d.id,
    d.dc_number,
    d.dc_type,
    d.dc_date,
    d.party_id,
    d.party_name,
    i.id,
    i.line_no,
    i.part_number,
    i.declared_qty,
    i.rejected_qty,
    i.rejection_reason,
    si.dc_id,
    sid.dc_number
  from public.dc_items i
  join public.dc_documents d
    on d.organization_id = i.organization_id and d.id = i.dc_id
  left join public.dc_items si
    on si.organization_id = i.organization_id and si.id = i.source_inward_item_id
  left join public.dc_documents sid
    on sid.organization_id = i.organization_id and sid.id = si.dc_id
  where i.organization_id = p_org
    and d.dc_type = 'outward_customer'
    and d.deleted_at is null
    and i.rejected_qty > 0
    and (p_from is null or d.dc_date >= p_from)
    and (p_to is null or d.dc_date <= p_to)
  order by d.dc_date desc, d.dc_number desc, i.line_no;
end;
$$;

revoke all on function public.dc_outward_delivery_rejections(uuid, date, date) from public, anonymous;
grant execute on function public.dc_outward_delivery_rejections(uuid, date, date) to authenticated;

commit;
