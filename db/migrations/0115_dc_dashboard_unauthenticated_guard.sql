-- 0115 - restore the unauthenticated guard on dc_dashboard_summary
--
-- The hole
-- ========
-- Migrations 0106 and 0107 redefined dc_dashboard_summary from 0017's body
-- instead of 0021's, silently dropping the `auth.uid() is null` guard that
-- 0021 added. A request whose token had just lapsed was therefore answered
-- "FORBIDDEN: you are not a member of this workspace" - a lie, because the
-- caller is a member and only the token was missing/expired. The client's
-- isSessionRejected() does not treat that wording as a session failure, so
-- the request was never retried after refreshing the token.
--
-- The fix
-- =======
-- Redeclare dc_dashboard_summary with 0107's exact body plus the same
-- UNAUTHENTICATED guard the other DC functions carry. No other logic moves:
-- the membership check stays immediately after, so a caller with a valid
-- token who genuinely is not a member still gets PT403.
--
-- Forward-only: create or replace the function body. No table is touched and
-- no row is read or written by this migration. Safe to re-run.

begin;

create or replace function public.dc_dashboard_summary(p_org uuid)
returns jsonb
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
