-- ---------------------------------------------------------------------------
-- 0108 - bulk payment allocation across a customer's bills, with an advance
--
-- What this does
-- --------------
-- A customer can pay one amount that covers several of their bills at once.
-- Until now that was done by hand: the operator opened each bill, typed the
-- portion that had come in, and saved it. When a bill was only partly paid
-- the next one was untouched, so money had to be apportioned one bill at a
-- time, and a payment that covered more than every open bill had nowhere to
-- go at all.
--
-- This adds one function, `bulk_pay_customer_bills`, that takes a customer and
-- a received amount and walks their open bills oldest-first, drawing down the
-- amount against each:
--
--   - A bill whose whole balance is covered becomes `paid`.
--   - A bill that gets some but not all of it becomes `partial`, with its
--     `paid_amount` raised by the slice it received.
--   - A bill the amount did not reach is left `unpaid`.
--
-- Whatever is left after the oldest bill is settled, down to the newest, is an
-- **advance**: money the customer has given for a bill that does not exist yet.
-- It is held on the customer (`customers.advance_balance`) and shown on their
-- profile and on any new bill, so the next invoice they raise visibly carries
-- what was already paid against it. It is not deducted automatically - the
-- operator applies it when a bill is raised, or leaves it as a credit.
--
-- The status of every bill is derived from the amount, exactly the rule
-- `upsert_bill` has enforced since 0038:
--
--   unpaid    paid_amount = 0
--   partial   0 < paid_amount < grand_total
--   paid      paid_amount = grand_total
--
-- `remaining_amount` is the generated column `grand_total - paid_amount`, so
-- the bills list, the outstanding report, the customer dashboard and the
-- invoice all read the same balance and cannot disagree. Overdue is derived
-- the same way (a paid bill drops off the overdue list; a partial or unpaid
-- bill past its deadline still shows it), so nothing is stored and nothing
-- needs to be recomputed.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. The advance, held against a customer
-- ---------------------------------------------------------------------------

alter table public.customers
  add column if not exists advance_balance numeric(14, 2) not null default 0;

comment on column public.customers.advance_balance is
  'Money the customer has paid against no bill yet: the surplus of a bulk '
  'payment that covered every open bill. Held as a credit, shown on the '
  'customer profile and on new bills, and applied by the operator when a bill '
  'is raised. Never negative.';

alter table public.customers drop constraint if exists customers_advance_balance_check;
alter table public.customers add constraint customers_advance_balance_check
  check (advance_balance >= 0);

-- ---------------------------------------------------------------------------
-- 2. The allocation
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
  -- The payment_date and payment_method parameters share their names with
  -- columns on public.bills. Inside the UPDATE below a bare reference to
  -- either is therefore ambiguous between the column and the parameter, so
  -- the incoming values are copied into these locals once and used there.
  v_pay_date date;
  v_pay_method text;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_pay_date := payment_date;
  v_pay_method := payment_method;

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
  v_remaining := amount;

  -- Oldest first: the earliest bill is paid before the next one, and within the
  -- same date the bill created earlier comes first, so the order is
  -- deterministic. `for update` locks the rows so two concurrent recordings
  -- cannot draw the same money twice.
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

    -- What this bill takes from the amount being recorded.
    v_alloc := v_alloc || jsonb_build_array(jsonb_build_object(
      'bill_id', v_bill.id,
      'bill_number', v_bill.bill_number,
      'bill_date', to_char(v_bill.bill_date, 'YYYY-MM-DD'),
      'grand_total', v_bill.grand_total,
      'allocated', least(v_pool, v_remaining),
      'new_paid_amount', v_bill.paid_amount + least(v_pool, v_remaining)
    ));

    update public.bills b
    set paid_amount = b.paid_amount + least(v_pool, v_remaining),
        payment_status = case
          when b.paid_amount + least(v_pool, v_remaining) >= b.grand_total then 'paid'
          else 'partial'
        end,
        -- A bill carries one payment date and one method, not a history (that
        -- is KNOWN_ISSUES #31), so the payment being recorded now is the one
        -- shown: the incoming date and method win, falling back to what was
        -- recorded. bills_payment_date_check requires the date to fall on or
        -- after the bill's own date, so an old bill never takes a date earlier
        -- than itself; the later of the two is the honest figure.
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

  -- Whatever did not reach a bill is an advance held against the customer.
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
    v_org,
    v_uid,
    'RPC_BULK_PAY_BILLS',
    'customers',
    target_customer_id,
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
-- 3. The customer profile shows the advance
-- ---------------------------------------------------------------------------
--
-- `customer_summary` gains one key, `advance_balance`, read from the column
-- added above. It is defined after 0108's own column exists, so this create
-- or replace cannot run before the column - which is why it lives here rather
-- than in 0057. The auth and membership guard is unchanged.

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
  v_result jsonb;
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  select c.organization_id, c.advance_balance into v_org, v_advance
  from public.customers c
  join public.organizations o on o.id = c.organization_id
  join public.memberships m on m.organization_id = c.organization_id
  where c.id = target_customer_id
    and c.deleted_at is null
    and o.deleted_at is null
    and m.user_id = auth.uid()
    and m.role in ('admin', 'staff', 'viewer');
  if v_org is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found');
  end if;

  select jsonb_build_object(
    'bill_count', count(*),
    'total_purchase', coalesce(sum(b.grand_total), 0),
    'total_paid', coalesce(sum(b.paid_amount), 0),
    'pending_amount', coalesce(sum(b.remaining_amount), 0),
    'total_gst', coalesce(sum(b.tax_total), 0),
    'average_bill', coalesce(round(avg(b.grand_total), 2), 0),
    'last_bill', max(b.bill_date),
    'advance_balance', coalesce(v_advance, 0)
  ) into v_result
  from public.bills b
  where b.organization_id = v_org
    and b.customer_id = target_customer_id
    and b.deleted_at is null;

  return v_result;
end;
$$;

commit;
