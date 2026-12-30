-- ---------------------------------------------------------------------------
-- 0118 - debit notes as a customer-level offset; the bill stops netting debit
--
-- What this does
-- --------------
-- The credit/debit adjustment (migrations 0111-0113) lived *on the bill*: a
-- debit lowered that bill's payable total and printed as "Less: Debit / Net
-- payable" on the invoice. That was the wrong shape: it reduced one bill,
-- not the customer's receivable, and the operator had to thread it through the
-- bill form.
--
-- This re-homes the concept as a **debit note** - a record the customer
-- files against a bill (or without one) that claims a deduction. It is a
-- standing, customer-level set-off:
--
--   net payable (customer) = open-bill receivable - advance - active debits
--
-- It lowers what the customer owes *in total* (shown on the customer profile
-- and the workspace overview) without touching any bill's totals or invoice.
-- A bulk payment and a debit note never fight each other: the payment pays
-- bills (drawing the open receivable down, surplus to the advance), the debit
-- is a separate claim on top. Both read as distinct lines.
--
-- Concretely:
--   - public.debit_notes      one row per debit record (customer, optional
--     bill, its own date, amount, reason; voidable, append-only while live).
--   - create / list / void RPCs for the new record.
--   - bills.remaining_amount is redefined to grand_total - paid_amount, so a
--     bill no longer owes less because of a debit. Every existing bill-level
--     debit is moved into a debit note first, so the customer's claim is not
--     lost, and the bill's adjustment is reset to none.
--   - customer_summary and dashboard_summary carry the debit total and the
--     net figure that follows.
--   - bulk_pay_customer_bills writes the operator's note onto the receipts it
--     creates, so a received payment's note shows on the payment screen.
--
-- The bills.adjustment_* columns are kept, not dropped: everything is reset
-- to 'none' and the application no longer offers them, so they are dormant.
-- Keeping them is the reversible half of this change.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. The debit note
-- ---------------------------------------------------------------------------

create table if not exists public.debit_notes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  customer_id uuid not null,
  bill_id uuid,
  debit_date date not null,
  amount numeric(14, 2) not null check (amount > 0),
  reason text not null,
  voided_at timestamptz,
  voided_by uuid,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  constraint debit_notes_org_customer_fk
    foreign key (organization_id, customer_id) references public.customers (organization_id, id),
  constraint debit_notes_org_bill_fk
    foreign key (organization_id, bill_id) references public.bills (organization_id, id),
  constraint debit_notes_reason_length check (char_length(reason) <= 2000)
);

comment on table public.debit_notes is
  'A debit record the customer files: a standing set-off against what the customer owes in total, not against one bill. Voidable; append-only while live.';

alter table public.debit_notes enable row level security;
grant select on public.debit_notes to authenticated;

create policy debit_notes_select on public.debit_notes
  for select to authenticated
  using (app_private.is_org_member(organization_id));

create index if not exists debit_notes_org_customer_idx
  on public.debit_notes (organization_id, customer_id, debit_date desc);
create index if not exists debit_notes_org_bill_idx
  on public.debit_notes (organization_id, bill_id);

-- ---------------------------------------------------------------------------
-- 2. Record a debit note
-- ---------------------------------------------------------------------------

create or replace function public.create_debit_note(
  p_org uuid,
  p_customer uuid,
  p_bill_id uuid,
  p_debit_date date,
  p_amount numeric,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found', jsonb_build_object('customer_id', p_customer));
  end if;
  if not app_private.can_write(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'your role cannot record debit notes');
  end if;
  if not exists (
    select 1 from public.customers c
    where c.id = p_customer and c.organization_id = p_org and c.deleted_at is null
  ) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found', jsonb_build_object('customer_id', p_customer));
  end if;
  if p_amount is null or p_amount <= 0 then
    perform app_private.raise_validation('amount', 'must be more than zero');
  end if;
  if p_debit_date is null then
    perform app_private.raise_validation('debit_date', 'is required');
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    perform app_private.raise_validation('reason', 'is required');
  end if;
  if char_length(p_reason) > 2000 then
    perform app_private.raise_validation('reason', 'is too long');
  end if;
  if p_bill_id is not null then
    if not exists (
      select 1 from public.bills b
      where b.id = p_bill_id and b.organization_id = p_org and b.deleted_at is null
    ) then
      perform app_private.raise_validation('bill_id', 'does not exist in this organization');
    end if;
  end if;

  insert into public.debit_notes (organization_id, customer_id, bill_id, debit_date, amount, reason, created_by)
  values (p_org, p_customer, p_bill_id, p_debit_date, p_amount, p_reason, v_uid)
  returning id into v_id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_CREATE_DEBIT_NOTE', 'debit_notes', v_id,
    jsonb_build_object(
      'customer_id', p_customer,
      'bill_id', p_bill_id,
      'debit_date', p_debit_date,
      'amount', p_amount,
      'reason', p_reason
    )
  );

  return jsonb_build_object(
    'id', v_id,
    'customer_id', p_customer,
    'bill_id', p_bill_id,
    'debit_date', p_debit_date,
    'amount', p_amount,
    'reason', p_reason
  );
end;
$$;

revoke all on function public.create_debit_note(uuid, uuid, uuid, date, numeric, text) from public, anonymous;
grant execute on function public.create_debit_note(uuid, uuid, uuid, date, numeric, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Void a debit note (a correction is a void, never an edit)
-- ---------------------------------------------------------------------------

create or replace function public.void_debit_note(
  p_org uuid,
  p_debit_note_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.debit_notes;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.can_write(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'your role cannot void debit notes');
  end if;

  select * into v_row
  from public.debit_notes
  where id = p_debit_note_id and organization_id = p_org
  for update;
  if v_row.id is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'debit note not found', jsonb_build_object('debit_note_id', p_debit_note_id));
  end if;
  if v_row.voided_at is not null then
    return jsonb_build_object('id', v_row.id, 'already_voided', true);
  end if;

  update public.debit_notes
  set voided_at = now(), voided_by = v_uid
  where id = v_row.id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_VOID_DEBIT_NOTE', 'debit_notes', v_row.id,
    jsonb_build_object('amount', v_row.amount, 'reason', p_reason)
  );

  return jsonb_build_object('id', v_row.id, 'voided_amount', v_row.amount, 'already_voided', false);
end;
$$;

revoke all on function public.void_debit_note(uuid, uuid, text) from public, anonymous;
grant execute on function public.void_debit_note(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Read the debit notes, org-wide or for one customer
-- ---------------------------------------------------------------------------

create or replace function public.list_debit_notes(p_org uuid, p_customer uuid default null)
returns table (
  id uuid,
  customer_id uuid,
  customer_name text,
  bill_id uuid,
  bill_number text,
  debit_date text,
  amount numeric,
  reason text,
  voided boolean
)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select
    dn.id,
    dn.customer_id,
    c.name,
    dn.bill_id,
    b.bill_number,
    to_char(dn.debit_date, 'YYYY-MM-DD'),
    dn.amount,
    dn.reason,
    dn.voided_at is not null
  from public.debit_notes dn
  join public.customers c on c.id = dn.customer_id and c.organization_id = dn.organization_id
  left join public.bills b on b.id = dn.bill_id and b.organization_id = dn.organization_id
  where dn.organization_id = p_org
    and (p_customer is null or dn.customer_id = p_customer)
    and app_private.is_org_member(p_org)
  order by dn.debit_date desc, dn.id desc
$$;

revoke all on function public.list_debit_notes(uuid, uuid) from public, anonymous;
grant execute on function public.list_debit_notes(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Move any existing bill-level debit into a debit note, then clear the bill
--
-- Idempotent: the marker reason means a re-run finds the note already there.
-- A credit adjustment is simply dropped (it raised the payable, which we are
-- no longer doing at the bill level).
-- ---------------------------------------------------------------------------

insert into public.debit_notes (organization_id, customer_id, bill_id, debit_date, amount, reason, created_by)
select
  b.organization_id, b.customer_id, b.id,
  coalesce(b.payment_date, b.bill_date),
  b.adjustment_amount,
  coalesce(nullif(btrim(b.adjustment_reason), ''), 'Migrated from bill adjustment'),
  coalesce(b.created_by, b.updated_by, m.user_id)
from public.bills b
left join lateral (
  select user_id from public.memberships m
  where m.organization_id = b.organization_id
  order by m.created_at
  limit 1
) m on true
where b.adjustment_type = 'debit'
  and b.adjustment_amount > 0
  and not exists (
    select 1 from public.debit_notes dn
    where dn.organization_id = b.organization_id
      and dn.bill_id = b.id
      and dn.amount = b.adjustment_amount
      and dn.voided_at is null
  );

update public.bills
set adjustment_type = 'none',
    adjustment_amount = 0,
    adjustment_reason = null
where adjustment_type in ('debit', 'credit')
  and (adjustment_amount > 0 or adjustment_type = 'credit');

-- ---------------------------------------------------------------------------
-- 6. A bill owes exactly its total less what has been received in cash
-- ---------------------------------------------------------------------------

alter table public.bills drop column if exists remaining_amount;
alter table public.bills add column remaining_amount numeric(14, 2)
  generated always as (greatest(grand_total - paid_amount, 0)) stored;

comment on column public.bills.remaining_amount is
  'What is still owed on this bill: the total less what has been received. Debit notes are a customer-level offset and are not netted here.';

-- ---------------------------------------------------------------------------
-- 7. Customer summary carries the debit total and the net payable
-- ---------------------------------------------------------------------------

create or replace function public.customer_summary(target_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_org uuid;
  v_advance numeric;
  v_debits numeric;
  v_result jsonb;
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  select c.organization_id, c.advance_balance into v_org, v_advance
  from public.customers c
  where c.id = target_customer_id
    and c.deleted_at is null
    and app_private.is_org_member(c.organization_id);
  if v_org is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found');
  end if;

  select coalesce(sum(amount), 0) into v_debits
  from public.debit_notes
  where organization_id = v_org
    and customer_id = target_customer_id
    and voided_at is null;

  select jsonb_build_object(
    'bill_count', count(*),
    'total_purchase', coalesce(sum(b.grand_total), 0),
    'total_paid', coalesce(sum(b.paid_amount), 0),
    'pending_amount', coalesce(sum(b.remaining_amount), 0),
    'total_gst', coalesce(sum(b.tax_total), 0),
    'average_bill', coalesce(round(avg(b.grand_total), 2), 0),
    'last_bill', max(b.bill_date),
    'advance_balance', coalesce(v_advance, 0),
    'total_debits', coalesce(v_debits, 0),
    'net_payable', greatest(
      coalesce(sum(b.remaining_amount), 0)
      - coalesce(v_advance, 0)
      - coalesce(v_debits, 0),
      0
    )
  ) into v_result
  from public.bills b
  where b.organization_id = v_org
    and b.customer_id = target_customer_id
    and b.deleted_at is null;

  return v_result;
end;
$$;

revoke all on function public.customer_summary(uuid) from public, anonymous;
grant execute on function public.customer_summary(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 8. The workspace overview carries the organization's active debit total
-- ---------------------------------------------------------------------------

create or replace function public.dashboard_summary(org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_fy_start date := make_date(
    extract(year from current_date)::integer - case when extract(month from current_date) < 4 then 1 else 0 end,
    4,
    1
  );
  v_month_start date := date_trunc('month', current_date)::date;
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

  select jsonb_build_object(
    'total_customers', (
      select count(*)
      from public.customers c
      where c.organization_id = org_id and c.deleted_at is null
    ),
    'total_bills', count(*),
    'total_sales', coalesce(sum(b.grand_total), 0),
    'current_fy_sales', coalesce(sum(b.grand_total) filter (
      where b.bill_date >= v_fy_start and b.bill_date < (v_fy_start + interval '1 year')::date
    ), 0),
    'pending_amount', coalesce(sum(b.remaining_amount), 0),
    'total_debits', coalesce((
      select sum(amount) from public.debit_notes
      where organization_id = org_id and voided_at is null
    ), 0),
    'bills_this_month', count(*) filter (
      where b.bill_date >= v_month_start and b.bill_date < (v_month_start + interval '1 month')::date
    )
  ) into v_result
  from public.bills b
  where b.organization_id = org_id and b.deleted_at is null;

  return v_result;
end;
$$;

revoke all on function public.dashboard_summary(uuid) from public, anonymous;
grant execute on function public.dashboard_summary(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 9. The bulk payment writes its note onto the receipts it creates
--
-- The allocation rule is unchanged (oldest bill first, surplus to the
-- advance). What is new: the operator's note is stored on each receipt
-- slice, so a received payment shows its note on the payment screen rather
-- than only in the audit log. A bill's outstanding is its cash remaining,
-- so the netting on the adjustment is dropped.
-- ---------------------------------------------------------------------------

create or replace function public.bulk_pay_customer_bills(
  target_customer_id uuid,
  amount numeric,
  payment_date date,
  payment_method text default null,
  notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_remaining numeric;
  v_pool numeric;
  v_bill public.bills;
  v_alloc jsonb := '[]'::jsonb;
  v_affected integer := 0;
  v_fully_paid integer := 0;
  v_partially_paid integer := 0;
  v_advance numeric := 0;
  v_new_advance numeric;
  v_receipt_id uuid;
  v_group_id uuid;
  v_pay_date date;
  v_pay_method text;
  v_reference text;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_pay_date := payment_date;
  v_pay_method := payment_method;
  v_reference := nullif(btrim(coalesce(notes, '')), '');

  select c.organization_id, c.advance_balance
  into v_org, v_new_advance
  from public.customers c
  where c.id = target_customer_id
  for update;
  if v_org is null or not app_private.is_org_member(v_org) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found', jsonb_build_object('customer_id', target_customer_id));
  end if;
  if not app_private.can_write(v_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'your role cannot record payments');
  end if;

  if amount is null or amount <= 0 then
    perform app_private.raise_validation('amount', 'must be more than zero');
  end if;
  if v_pay_date is null then
    perform app_private.raise_validation('payment_date', 'is required');
  end if;
  if v_pay_method is not null
    and v_pay_method not in ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other') then
    perform app_private.raise_validation('payment_method', 'must be one of cash, upi, card, bank_transfer, cheque, other');
  end if;

  v_pool := amount;
  v_group_id := gen_random_uuid();

  for v_bill in
    select b.*
    from public.bills b
    where b.customer_id = target_customer_id
      and b.organization_id = v_org
      and b.deleted_at is null
      and b.payment_status in ('unpaid', 'partial')
    order by b.bill_date asc, b.created_at asc
    for update
  loop
    if v_pool <= 0 then
      exit;
    end if;

    v_remaining := v_bill.grand_total - v_bill.paid_amount;
    if v_remaining <= 0 then
      continue;
    end if;

    v_alloc := v_alloc || jsonb_build_array(jsonb_build_object(
      'bill_id', v_bill.id,
      'bill_number', v_bill.bill_number,
      'bill_date', to_char(v_bill.bill_date, 'YYYY-MM-DD'),
      'grand_total', v_bill.grand_total,
      'allocated', least(v_pool, v_remaining),
      'new_paid_amount', v_bill.paid_amount + least(v_pool, v_remaining)
    ));

    insert into public.payment_receipts (
      organization_id, customer_id, bill_id, group_id, payment_date, payment_method, reference, amount, source, created_by
    ) values (
      v_org, target_customer_id, v_bill.id, v_group_id, v_pay_date, v_pay_method, v_reference, least(v_pool, v_remaining), 'bulk', v_uid
    ) returning id into v_receipt_id;

    insert into public.bill_payments (organization_id, receipt_id, bill_id, amount, created_by)
    values (v_org, v_receipt_id, v_bill.id, least(v_pool, v_remaining), v_uid);

    update public.bills b
    set paid_amount = b.paid_amount + least(v_pool, v_remaining),
        payment_status = case
          when b.paid_amount + least(v_pool, v_remaining) >= b.grand_total then 'paid'
          else 'partial'
        end,
        payment_date = greatest(v_pay_date, b.bill_date),
        payment_method = coalesce(v_pay_method, b.payment_method),
        version = b.version + 1,
        updated_by = v_uid
    where b.id = v_bill.id;

    if v_bill.paid_amount + least(v_pool, v_remaining) >= v_bill.grand_total then
      v_fully_paid := v_fully_paid + 1;
    else
      v_partially_paid := v_partially_paid + 1;
    end if;

    v_pool := v_pool - least(v_pool, v_remaining);
    v_affected := v_affected + 1;
  end loop;

  if v_pool > 0 then
    v_advance := v_pool;
    update public.customers
    set advance_balance = advance_balance + v_advance,
        updated_at = now()
    where id = target_customer_id;
    v_new_advance := v_new_advance + v_advance;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    v_org, v_uid, 'RPC_BULK_PAY_BILLS', 'customers', target_customer_id,
    jsonb_build_object(
      'amount', amount,
      'payment_date', payment_date,
      'payment_method', payment_method,
      'notes', notes,
      'bills_affected', v_affected,
      'fully_paid', v_fully_paid,
      'partially_paid', v_partially_paid,
      'advance', v_advance,
      'allocation', v_alloc
    )
  );

  return jsonb_build_object(
    'amount', amount,
    'bills_affected', v_affected,
    'fully_paid', v_fully_paid,
    'partially_paid', v_partially_paid,
    'advance', v_advance,
    'advance_balance', v_new_advance,
    'payment_date', payment_date,
    'payment_method', payment_method,
    'notes', notes,
    'allocation', v_alloc
  );
end;
$$;

revoke all on function public.bulk_pay_customer_bills(uuid, numeric, date, text, text) from public, anonymous;
grant execute on function public.bulk_pay_customer_bills(uuid, numeric, date, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 10. The bill-level adjustment is retired in the database, not only in the UI
--
-- The 0111 writers still read adjustment_type from a payload. Rather than
-- rewriting those large functions again, a trigger forces every bill to
-- 'none' on the way in, and the status/cash constraints go back to the
-- cash-only rule (0038). A legacy caller that still sends a debit therefore
-- cannot net a bill; the frontend no longer sends one at all.
-- ---------------------------------------------------------------------------

create or replace function app_private.force_no_bill_adjustment()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  NEW.adjustment_type := 'none';
  NEW.adjustment_amount := 0;
  NEW.adjustment_reason := null;
  return NEW;
end;
$$;

drop trigger if exists bills_force_no_adjustment on public.bills;
create trigger bills_force_no_adjustment
  before insert or update on public.bills
  for each row
  execute function app_private.force_no_bill_adjustment();

revoke all on function app_private.force_no_bill_adjustment() from public, anonymous, authenticated;

alter table public.bills drop constraint if exists bills_payment_amount_check;
alter table public.bills add constraint bills_payment_amount_check check (
  (payment_status = 'unpaid' and paid_amount = 0)
  or (payment_status = 'paid' and paid_amount >= grand_total)
  or (payment_status = 'partial' and paid_amount >= 0 and paid_amount < grand_total)
);

alter table public.bills drop constraint if exists bills_cash_within_net_check;

commit;
