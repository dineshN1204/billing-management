-- Forward fix for report_summary 'pending': sum what is actually owed.
--
-- Migration 0009 originally computed 'pending' as sum(grand_total) over
-- unpaid/partial bills, which overstates the receivable by everything
-- already received against those bills. The working tree carried an
-- in-place edit to 0009 correcting this to remaining_amount, but 0009 is
-- already recorded as applied on every branch, so an edited-in-place file
-- would never reach the databases. This migration replaces the function
-- forward instead; 0009 itself is restored to its original text.

create or replace function public.report_summary(org_id uuid, start_date date, end_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_result jsonb;
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not exists (
    select 1
    from public.memberships m
    join public.organizations o on o.id = m.organization_id
    where m.organization_id = org_id
      and m.user_id = auth.uid()
      and m.role in ('admin', 'staff', 'viewer')
      and o.deleted_at is null
  ) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'organization not found');
  end if;
  if start_date is null or end_date is null or start_date > end_date then
    perform app_private.raise_validation('date_range', 'requires a start_date on or before end_date');
  end if;

  select jsonb_build_object(
    'taxable', coalesce(sum(b.taxable_amount), 0),
    'cgst', coalesce(sum(b.cgst_amount), 0),
    'sgst', coalesce(sum(b.sgst_amount), 0),
    'igst', coalesce(sum(b.igst_amount), 0),
    'total_gst', coalesce(sum(b.tax_total), 0),
    'cess', coalesce(sum(b.cess_amount), 0),
    'sales', coalesce(sum(b.grand_total), 0),
    'bills', count(*),
    'pending', coalesce(sum(b.remaining_amount) filter (where b.payment_status in ('unpaid', 'partial')), 0)
  ) into v_result
  from public.bills b
  where b.organization_id = org_id
    and b.bill_date >= start_date
    and b.bill_date <= end_date
    and b.deleted_at is null;

  return v_result;
end;
$$;

revoke all on function public.report_summary(uuid, date, date) from public, anonymous;
grant execute on function public.report_summary(uuid, date, date) to authenticated;

notify pgrst, 'reload schema';
