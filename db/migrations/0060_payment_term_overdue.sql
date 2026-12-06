-- ---------------------------------------------------------------------------
-- 0060 - payment collection term and overdue bills
--
-- What this changes
-- -----------------
-- 1. Every organization gets a payment collection period (`payment_term_days`,
--    default 45). A bill's payment deadline is `bill_date + payment_term_days`.
--
-- 2. Two read-only RPCs expose the overdue picture:
--      overdue_bills(org_id)   - the unpaid/partial bills whose deadline has
--                                passed, oldest first
--      overdue_summary(org_id) - count and total remaining amount for the
--                                dashboard banner
--
-- 3. app_private.due_email_log records which bills have already had their
--    deadline-crossed email sent, so the backend sends exactly one email per
--    bill. The table is server-only: no grants to authenticated or anonymous -
--    the Neon Function's database connection is the only thing that touches it.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. The payment collection term
-- ---------------------------------------------------------------------------

alter table public.organizations add column if not exists payment_term_days integer not null default 45;

alter table public.organizations drop constraint if exists organizations_payment_term_days_check;
alter table public.organizations add constraint organizations_payment_term_days_check
  check (payment_term_days between 1 and 365);

comment on column public.organizations.payment_term_days is
  'How many days after a bill is billed the customer has to pay. A bill whose deadline has passed and still has an amount outstanding is overdue.';

-- The update RLS policy already restricts writes to admins; this grant adds the
-- new column to the set authenticated users may update.
grant update (payment_term_days) on public.organizations to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Bills that have already been emailed about their crossed deadline
-- ---------------------------------------------------------------------------

create table if not exists app_private.due_email_log (
  organization_id uuid not null references public.organizations (id) on delete cascade,
  bill_id uuid not null,
  sent_at timestamptz not null default now(),
  primary key (organization_id, bill_id)
);

comment on table app_private.due_email_log is
  'Bills whose deadline-crossed email has already been sent. Server-only: the browser never reads or writes it.';

revoke all on table app_private.due_email_log from public, anonymous;

-- ---------------------------------------------------------------------------
-- 3. The overdue questions
-- ---------------------------------------------------------------------------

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
declare
  v_term integer;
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

  select payment_term_days into v_term from public.organizations where id = org_id;
  if v_term is null then
    v_term := 45;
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
      (b.bill_date + v_term)::date,
      (current_date - (b.bill_date + v_term)::date)::integer
    from public.bills b
    where b.organization_id = org_id
      and b.deleted_at is null
      and b.payment_status <> 'paid'
      and b.remaining_amount > 0
      and (b.bill_date + v_term) < current_date
    order by (b.bill_date + v_term) asc, b.bill_date asc
    limit p_limit;
end;
$$;

comment on function public.overdue_bills(uuid, integer) is
  'Unpaid/partial bills whose payment deadline has passed, oldest deadline first. A bill is overdue when bill_date + the organization''s payment_term_days is before today and something is still owed on it.';

create or replace function public.overdue_summary(org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_term integer;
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

  select payment_term_days into v_term from public.organizations where id = org_id;
  if v_term is null then
    v_term := 45;
  end if;

  select jsonb_build_object(
    'count', count(*),
    'amount', coalesce(sum(b.remaining_amount), 0)
  ) into v_result
  from public.bills b
  where b.organization_id = org_id
    and b.deleted_at is null
    and b.payment_status <> 'paid'
    and b.remaining_amount > 0
    and (b.bill_date + v_term) < current_date;

  return v_result;
end;
$$;

comment on function public.overdue_summary(uuid) is
  'How many bills have crossed their payment deadline, and how much is still owed on them.';

revoke all on function public.overdue_bills(uuid, integer) from public, anonymous;
revoke all on function public.overdue_summary(uuid) from public, anonymous;
grant execute on function public.overdue_bills(uuid, integer) to authenticated;
grant execute on function public.overdue_summary(uuid) to authenticated;

commit;
