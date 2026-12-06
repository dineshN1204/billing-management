-- 0107 - customer deliveries open covers only this month
--
-- The hole
-- ========
--
-- dc_dashboard_summary's outward_customer_open counts every outward_customer
-- challan that is issued / dispatched / partially_delivered, regardless of
-- when it was raised. That makes it an all-time figure while the cards beside
-- it (Inward this month and Rejection Report) are scoped to the current month,
-- so the three cards disagree about which period they describe.
--
-- The fix
-- =======
--
-- Add a month predicate to outward_customer_open so it only counts outward
-- customer challans raised in the current month that are still open, matching
-- the other two dashboard cards. Everything else in dc_dashboard_summary is
-- unchanged.
--
-- Forward-only: create or replace the function body. No table is touched and
-- no row is read or written by this migration.

begin;

create or replace function public.dc_dashboard_summary(p_org uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  return jsonb_build_object(
    'inward_this_month', (
      select count(*) from public.dc_documents d
      where d.organization_id = p_org and d.dc_type = 'inward'
        and d.status <> 'cancelled' and d.deleted_at is null
        and d.dc_date >= date_trunc('month', current_date)::date),
    'outward_customer_open', (
      select count(*) from public.dc_documents d
      where d.organization_id = p_org and d.dc_type = 'outward_customer'
        and d.status in ('issued', 'dispatched', 'partially_delivered') and d.deleted_at is null
        and d.dc_date >= date_trunc('month', current_date)::date),
    'drafts', (
      select count(*) from public.dc_documents d
      where d.organization_id = p_org and d.status = 'draft' and d.deleted_at is null),
    'cancelled', (
      select count(*) from public.dc_documents d
      where d.organization_id = p_org and d.status = 'cancelled' and d.deleted_at is null),
    'pending_inspection_lines', (
      select count(*) from public.dc_items i
      join public.dc_documents d on d.organization_id = i.organization_id and d.id = i.dc_id
      where i.organization_id = p_org and d.dc_type = 'inward'
        and d.status not in ('draft', 'cancelled') and d.deleted_at is null
        and i.inspection_required and i.pending_inspection_qty > 0),
    'pending_inspection_quantity', (
      select coalesce(sum(i.pending_inspection_qty), 0) from public.dc_items i
      join public.dc_documents d on d.organization_id = i.organization_id and d.id = i.dc_id
      where i.organization_id = p_org and d.dc_type = 'inward'
        and d.status not in ('draft', 'cancelled') and d.deleted_at is null
        and i.inspection_required),
    'open_material_rejections', (
      select count(*) from public.dc_rejections r
      where r.organization_id = p_org and r.status in ('open', 'partially_returned')),
    'pending_return_quantity', (
      select coalesce(sum(r.quantity_rejected - r.quantity_returned - r.quantity_scrapped), 0)
      from public.dc_rejections r
      where r.organization_id = p_org and r.status in ('open', 'partially_returned')),
    'rejections_this_month', (
      select coalesce((
        select sum(r.machining_rejection_quantity) from public.dc_machining_results r
        where r.organization_id = p_org
          and r.operation_date >= date_trunc('month', current_date)::date
      ), 0) + coalesce((
        select sum(r.quantity_rejected) from public.dc_rejections r
        where r.organization_id = p_org
          and r.rejection_date >= date_trunc('month', current_date)::date
      ), 0) + coalesce((
        select sum(i.rejected_qty) from public.dc_items i
        join public.dc_documents d
          on d.organization_id = i.organization_id and d.id = i.dc_id
        where i.organization_id = p_org
          and d.dc_type = 'outward_customer'
          and d.deleted_at is null
          and d.dc_date >= date_trunc('month', current_date)::date
      ), 0)),
    'machining_results_recorded', (
      select count(*) from public.dc_machining_results r where r.organization_id = p_org)
  );
end;
$$;

revoke all on function public.dc_dashboard_summary(uuid) from public, anonymous;
grant execute on function public.dc_dashboard_summary(uuid) to authenticated;

commit;
