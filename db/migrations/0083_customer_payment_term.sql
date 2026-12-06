-- ---------------------------------------------------------------------------
-- 0064 - per-customer payment collection term
--
-- The organization has a default payment term (organizations.payment_term_days,
-- default 45). Different customers pay on different schedules, so each customer
-- may now carry its own term. A customer with a NULL term uses the organization
-- default.
--
-- What this changes:
--   1. customers.payment_term_days (nullable integer, 1..365). NULL means "use
--      the organization default".
--   2. overdue_bills / overdue_summary now compute each bill's deadline from its
--      customer's term, falling back to the organization default.
--   3. The backend's /overdue/notify query uses the same per-customer rule.
-- ---------------------------------------------------------------------------

begin;

alter table public.customers add column if not exists payment_term_days integer;

alter table public.customers drop constraint if exists customers_payment_term_days_check;
alter table public.customers add constraint customers_payment_term_days_check
  check (payment_term_days is null or (payment_term_days between 1 and 365));

comment on column public.customers.payment_term_days is
  'How many days this customer has to pay after a bill is billed. NULL means the organization default (organizations.payment_term_days) applies.';

-- The customers_update policy already restricts writes to staff/admin
-- (can_write); this grant adds the column to the set they may update.
grant update (payment_term_days) on public.customers to authenticated;

create or replace function public.overdue_bills(org_id uuid, p_limit integer default 200)
returns table (
  bill_id uuid,
  bill_number text,
  customer_id uuid,
  customer_name text,
  customer_gstin text,
  bill_date date,
  payment_status text,
  grand_total numeric,
  remaining_amount numeric,
  deadline date,
  days_overdue integer
)
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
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

  return query
    select
      b.id,
      b.bill_number,
      b.customer_id,
      b.customer_name,
      b.customer_gstin,
      b.bill_date,
      b.payment_status,
      b.grand_total,
      b.remaining_amount,
      (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days))::date,
      (current_date - (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days))::date)::integer
    from public.bills b
    join public.organizations o on o.id = b.organization_id
    left join public.customers c on c.id = b.customer_id
    where b.organization_id = org_id
      and b.deleted_at is null
      and b.payment_status <> 'paid'
      and b.remaining_amount > 0
      and (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days)) < current_date
    order by (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days)) asc, b.bill_date asc
    limit p_limit;
end;
$$;

comment on function public.overdue_bills(uuid, integer) is
  'Unpaid/partial bills whose payment deadline has passed, oldest deadline first. Each bill uses its customer''s term when one is set, else the organization default.';

create or replace function public.overdue_summary(org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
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

  return (
    select jsonb_build_object(
      'count', count(*),
      'amount', coalesce(sum(b.remaining_amount), 0)
    )
    from public.bills b
    join public.organizations o on o.id = b.organization_id
    left join public.customers c on c.id = b.customer_id
    where b.organization_id = org_id
      and b.deleted_at is null
      and b.payment_status <> 'paid'
      and b.remaining_amount > 0
      and (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days)) < current_date
  );
end;
$$;

comment on function public.overdue_summary(uuid) is
  'How many bills have crossed their payment deadline, and how much is still owed on them. Each bill uses its customer''s term when one is set, else the organization default.';

revoke all on function public.overdue_bills(uuid, integer) from public, anonymous;
revoke all on function public.overdue_summary(uuid) from public, anonymous;
grant execute on function public.overdue_bills(uuid, integer) to authenticated;
grant execute on function public.overdue_summary(uuid) to authenticated;

commit;
