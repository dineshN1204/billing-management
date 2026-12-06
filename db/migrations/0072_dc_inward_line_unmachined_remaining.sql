-- ---------------------------------------------------------------------------
-- 0072 - dc_inward_line_unmachined must respect remaining_quantity
--
-- What this fixes
-- ---------------
-- `dc_inward_line_unmachined` computes the unmachined quantity as
-- `accepted_qty - qty_delivered - accounted`, where `accounted` is finished +
-- rejection + rework + scrap + loss across all machining results for an inward
-- line. Previously, delivered quantities were not subtracted, so material
-- already delivered to the customer could incorrectly be shown as available
-- for further machining.
--
-- If a machining result was recorded with an input larger than the inward
-- item's accepted_qty (for example, input=700 when accepted_qty=600), then
-- `accounted` can equal `accepted_qty` and the function returns 0, even
-- though the machining result's own `remaining_quantity` says material is
-- still left to machine. The machining panel then shows "Nothing left to
-- record" while the machining results table shows a positive remaining.
--
-- What this changes
-- -----------------
-- `dc_inward_line_unmachined` returns the greatest of:
--   1. `accepted_qty - qty_delivered - accounted` (the updated calculation
--      that subtracts delivered quantity), and
--   2. The `remaining_quantity` of the most recent machining result for
--      this inward line, when that record says material is still left.
--
-- Rule 2 fixes the original defect: if a machining result was recorded with
-- an input larger than the inward item's accepted_qty (for example,
-- input=700 when accepted_qty=600), then `accounted` can equal
-- `accepted_qty` and the calculation alone returns 0 even though the
-- operator's own record says 100 is still left to machine. The panel then
-- showed "Nothing left to record" while the machining results table showed a
-- positive remaining.
--
-- The remaining is read from the MOST RECENT record only. An earlier
-- batch's stale positive remaining must not resurrect a line that a later
-- completing continuation (remaining 0) has finished, and a line with no
-- machining result yet defaults to the calculation (everything accepted is
-- still unmachined).
-- ---------------------------------------------------------------------------

begin;

create or replace function app_private.dc_inward_line_unmachined(p_org uuid, p_inward_item uuid)
returns numeric
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with src as (
    select i.accepted_qty, i.qty_delivered
    from public.dc_items i
    join public.dc_documents d
      on d.organization_id = i.organization_id and d.id = i.dc_id
    where i.organization_id = p_org
      and i.id = p_inward_item
      and d.dc_type = 'inward'
      and d.deleted_at is null
      and d.status <> 'cancelled'
  ),
  machined as (
    select
      count(*) filter (where m.unit_conversion) as conversions,
      coalesce(sum(
        m.accepted_output_quantity
        + m.machining_rejection_quantity
        + m.rework_quantity
        + m.scrap_quantity
        + m.process_loss_quantity
      ) filter (where not m.unit_conversion and m.output_unit = i.unit), 0) as accounted,
      -- The remaining_quantity of the most recent machining result for this
      -- inward line - but only when it says material is still left. A record
      -- that says 100 remains means 100 is still left to machine; a record
      -- that says 0 (or no record at all) contributes nothing, so an earlier
      -- batch's stale positive remaining cannot resurrect a finished line.
      coalesce(nullif((
        select m.remaining_quantity
        from public.dc_machining_results m
        join public.dc_items oi
          on oi.organization_id = m.organization_id and oi.id = m.source_dc_item_id
        where m.organization_id = p_org
          and oi.source_inward_item_id = p_inward_item
        order by m.operation_date desc nulls last, m.created_at desc nulls last, m.id desc
        limit 1
      ), 0), 0) as latest_remaining
    from public.dc_machining_results m
    join public.dc_items oi
      on oi.organization_id = m.organization_id and oi.id = m.source_dc_item_id
    join public.dc_items i
      on i.organization_id = oi.organization_id and i.id = oi.source_inward_item_id
    where m.organization_id = p_org and i.id = p_inward_item
  )
  select greatest(
    case
      when (select conversions from machined) > 0
        then greatest(coalesce((select accepted_qty from src), 0), (select latest_remaining from machined))
      else greatest(
        coalesce((select accepted_qty from src), 0) - coalesce((select qty_delivered from src), 0) - (select accounted from machined),
        (select latest_remaining from machined)
      )
    end,
    0
  );
$$;

revoke all on function app_private.dc_inward_line_unmachined(uuid, uuid) from public, anonymous, authenticated;

create or replace function public.dc_inward_line_unmachined(p_org uuid, p_inward_item_id uuid)
returns numeric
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

  return app_private.dc_inward_line_unmachined(p_org, p_inward_item_id);
end;
$$;

revoke all on function public.dc_inward_line_unmachined(uuid, uuid) from public, anonymous;
grant execute on function public.dc_inward_line_unmachined(uuid, uuid) to authenticated;

commit;