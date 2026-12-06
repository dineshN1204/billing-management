-- 0101 - fix dc_outward_delivery_rejections: source inward number came from dc_items
--
-- The hole
-- =========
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
-- which made the Delivery Challan Reports -> Rejection Report error out before
-- any row could render.
--
-- The fix
-- =======
--
-- The outward challan header is already joined as `d` (public.dc_documents), so
-- the outward row's own number is `d.dc_number`. The source inward challan the
-- rejected material came from is one hop further away: the source line lives on
-- dc_items (si) and its challan number lives on that line's dc_documents row
-- (sid). Both joins that can legitimately miss (no source inward for an
-- unlinked outward line) must stay LEFT JOINs.
--
-- Forward-only: one new function. No table is touched and no row is rewritten.
-- The new RPC is granted to authenticated only, matching the other report RPCs.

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
