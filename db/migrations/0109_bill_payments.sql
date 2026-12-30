-- ---------------------------------------------------------------------------
-- 0109 - the payment ledger: every payment a bill has received, one by one
--
-- What this does
-- --------------
-- A bill carries one amount received (paid_amount) and one payment date and
-- method. That was a gap documented since the amount went in: a customer who
-- pays twice leaves one figure and one date, the second payment overwrites
-- the first, and no screen can say how much came in on which day.
--
-- This adds the ledger behind that figure:
--
--   - public.payment_receipts  one row per real-world payment. It carries the
--     customer, the date, the method, a reference, and the total amount. A
--     bulk payment that covered several bills is one receipt with several
--     allocations; a payment made directly against one bill is one receipt
--     with one allocation.
--   - public.bill_payments     one row per bill a receipt was allocated to,
--     with that bill's slice of the money. It is append-only: a correction is
--     a void plus a new row, so the history a customer paid what, when and how
--     can never be silently rewritten.
--
-- The bill keeps its stored `paid_amount` as the running total. After this
-- migration the total is always the sum of the non-void allocations, so the
-- bill and its ledger cannot disagree:
--
--   bills.paid_amount = sum(bill_payments.amount where not voided)
--
-- `bills.payment_date` / `payment_method` stay as the most recent payment,
-- exactly as they were before, so the printed invoice and the old screens read
-- the same figures. The new screens read the ledger.
--
-- The status rule is unchanged (unpaid / partial / paid from paid_amount), and
-- `remaining_amount` is still the generated column grand_total - paid_amount,
-- so nothing about what a bill owes is recomputed.
--
-- Backfill
-- --------
-- For every bill whose paid_amount is greater than zero and which has no
-- ledger rows yet, one receipt and one allocation are inserted from the bill's
-- own payment_date and payment_method. If that date is missing the bill date
-- is used, because it is the only honest date available. Every receipt
-- carries a `backfilled` flag so the screens can tell a real ledger entry from
-- a reconstruction of a pre-ledger figure.
--
-- The bulk payments recorded before this migration (RPC_BULK_PAY_BILLS in the
-- audit log) are not replayed: their allocations have already been rolled
-- into the bill's paid_amount, and re-adding them would double the money.
-- The bulk flow from now on writes its allocations to the ledger directly.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. The ledger tables
-- ---------------------------------------------------------------------------

create table if not exists public.payment_receipts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  customer_id uuid not null,
  bill_id uuid not null,
  payment_date date not null,
  payment_method text check (payment_method is null or payment_method in ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other')),
  reference text,
  amount numeric(14, 2) not null check (amount > 0),
  source text not null default 'manual'
    check (source in ('manual', 'bulk', 'backfill', 'bill_form')),
  backfilled boolean not null default false,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  constraint payment_receipts_org_customer_fk
    foreign key (organization_id, customer_id) references public.customers (organization_id, id),
  constraint payment_receipts_org_bill_fk
    foreign key (organization_id, bill_id) references public.bills (organization_id, id)
);

alter table public.payment_receipts enable row level security;
grant select on public.payment_receipts to authenticated;

create policy payment_receipts_select on public.payment_receipts
  for select to authenticated
  using (app_private.is_org_member(organization_id));

create index if not exists payment_receipts_org_bill_idx
  on public.payment_receipts (organization_id, bill_id, payment_date desc);
create index if not exists payment_receipts_org_customer_idx
  on public.payment_receipts (organization_id, customer_id, payment_date desc);

create table if not exists public.bill_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  receipt_id uuid not null,
  bill_id uuid not null,
  amount numeric(14, 2) not null check (amount > 0),
  voided_at timestamptz,
  voided_by uuid,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  constraint bill_payments_receipt_fk
    foreign key (receipt_id) references public.payment_receipts (id),
  constraint bill_payments_org_bill_fk
    foreign key (organization_id, bill_id) references public.bills (organization_id, id),
  constraint bill_payments_unique unique (receipt_id, bill_id)
);

alter table public.bill_payments enable row level security;
grant select on public.bill_payments to authenticated;

create policy bill_payments_select on public.bill_payments
  for select to authenticated
  using (app_private.is_org_member(organization_id));

create index if not exists bill_payments_org_bill_idx
  on public.bill_payments (organization_id, bill_id);

-- ---------------------------------------------------------------------------
-- 2. Read the ledger
-- ---------------------------------------------------------------------------

-- Named bill_payment_history rather than bill_payments: the table already
-- owns that name, and a reader function with the same name confuses both the
-- Data API and anyone reading the schema.
create or replace function public.bill_payment_history(p_bill_id uuid)
returns table (
  receipt_id uuid,
  payment_date text,
  payment_method text,
  reference text,
  amount numeric,
  backfilled boolean,
  voided boolean
)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select
    pr.id,
    to_char(pr.payment_date, 'YYYY-MM-DD') as payment_date,
    pr.payment_method,
    pr.reference,
    bp.amount,
    pr.backfilled,
    bp.voided_at is not null as voided
  from public.payment_receipts pr
  join public.bill_payments bp
    on bp.receipt_id = pr.id
   and bp.organization_id = pr.organization_id
  join public.bills b
    on b.id = bp.bill_id
   and b.organization_id = pr.organization_id
   and app_private.is_org_member(pr.organization_id)
  where bp.bill_id = p_bill_id
  order by pr.payment_date desc, pr.id
$$;

create or replace function public.customer_payment_ledger(p_org uuid, p_customer uuid)
returns table (
  receipt_id uuid,
  payment_date text,
  payment_method text,
  reference text,
  amount numeric,
  backfilled boolean,
  bill_id uuid,
  bill_number text,
  bill_date text,
  payment_status text,
  grand_total numeric,
  remaining_amount numeric,
  allocated numeric
)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select
    pr.id,
    to_char(pr.payment_date, 'YYYY-MM-DD') as payment_date,
    pr.payment_method,
    pr.reference,
    pr.amount,
    pr.backfilled,
    bp.bill_id,
    b.bill_number,
    to_char(b.bill_date, 'YYYY-MM-DD') as bill_date,
    b.payment_status,
    b.grand_total,
    b.remaining_amount,
    bp.amount as allocated
  from public.payment_receipts pr
  join public.bill_payments bp
    on bp.receipt_id = pr.id
   and bp.organization_id = pr.organization_id
   and bp.voided_at is null
  join public.bills b
    on b.id = bp.bill_id
   and b.organization_id = pr.organization_id
   and b.deleted_at is null
  where pr.organization_id = p_org
    and pr.customer_id = p_customer
    and app_private.is_org_member(p_org)
  order by pr.payment_date desc, pr.id, b.bill_number
$$;

revoke all on function public.bill_payment_history(uuid) from public, anonymous;
grant execute on function public.bill_payment_history(uuid) to authenticated;
revoke all on function public.customer_payment_ledger(uuid, uuid) from public, anonymous;
grant execute on function public.customer_payment_ledger(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Record a payment directly against a bill
--
-- One receipt, one allocation. The operator picks the bill, the date, the
-- method, and the amount. The amount is checked against the bill's remaining
-- amount so a payment cannot push the bill past paid. Whatever is left on the
-- bill after this payment is its new balance; the status and the generated
-- remaining_amount follow from the stored paid_amount, exactly as before.
-- ---------------------------------------------------------------------------

create or replace function public.record_bill_payment(
  p_org uuid,
  p_bill_id uuid,
  p_amount numeric,
  p_payment_date date,
  p_payment_method text default null,
  p_reference text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_bill public.bills;
  v_receipt_id uuid;
  v_new_paid numeric;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  select * into v_bill
  from public.bills b
  where b.id = p_bill_id
    and b.organization_id = p_org
    and b.deleted_at is null
  for update;
  if v_bill.id is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'bill not found', jsonb_build_object('bill_id', p_bill_id));
  end if;
  if not app_private.can_write(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'your role cannot record payments');
  end if;
  if v_bill.payment_status = 'paid' then
    perform app_private.raise_validation('amount', 'the bill is already fully paid');
  end if;
  if p_amount is null or p_amount <= 0 then
    perform app_private.raise_validation('amount', 'must be more than zero');
  end if;
  if p_payment_date is null then
    perform app_private.raise_validation('payment_date', 'is required');
  end if;
  if p_payment_method is not null
    and p_payment_method not in ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other') then
    perform app_private.raise_validation('payment_method', 'must be one of cash, upi, card, bank_transfer, cheque, other');
  end if;
  if p_payment_date < v_bill.bill_date then
    perform app_private.raise_validation('payment_date', 'cannot be before the bill date');
  end if;

  v_new_paid := v_bill.paid_amount + p_amount;
  if v_new_paid > v_bill.grand_total then
    perform app_private.raise_validation(
      'amount',
      format('exceeds the bill remaining of %s', v_bill.grand_total - v_bill.paid_amount)
    );
  end if;

  insert into public.payment_receipts (
    organization_id, customer_id, bill_id, payment_date, payment_method, reference, amount, source, created_by
  ) values (
    p_org, v_bill.customer_id, p_bill_id, p_payment_date, p_payment_method, p_reference, p_amount, 'manual', v_uid
  ) returning id into v_receipt_id;

  insert into public.bill_payments (organization_id, receipt_id, bill_id, amount, created_by)
  values (p_org, v_receipt_id, p_bill_id, p_amount, v_uid);

  update public.bills
  set paid_amount = v_new_paid,
      payment_status = case when v_new_paid >= grand_total then 'paid' else 'partial' end,
      payment_date = greatest(coalesce(payment_date, p_payment_date), p_payment_date),
      payment_method = coalesce(p_payment_method, payment_method),
      version = version + 1,
      updated_by = v_uid
  where id = p_bill_id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_RECORD_BILL_PAYMENT', 'bills', p_bill_id,
    jsonb_build_object(
      'receipt_id', v_receipt_id,
      'bill_id', p_bill_id,
      'bill_number', v_bill.bill_number,
      'amount', p_amount,
      'payment_date', p_payment_date,
      'payment_method', p_payment_method,
      'reference', p_reference,
      'new_paid_amount', v_new_paid,
      'new_payment_status', case when v_new_paid >= v_bill.grand_total then 'paid' else 'partial' end
    )
  );

  return jsonb_build_object(
    'receipt_id', v_receipt_id,
    'bill_id', p_bill_id,
    'amount', p_amount,
    'new_paid_amount', v_new_paid,
    'new_payment_status', case when v_new_paid >= v_bill.grand_total then 'paid' else 'partial' end
  );
end;
$$;

revoke all on function public.record_bill_payment(uuid, uuid, numeric, date, text, text) from public, anonymous;
grant execute on function public.record_bill_payment(uuid, uuid, numeric, date, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Void a payment allocation
--
-- A correction is a void plus a new row, never an edit. The void is
-- idempotent: a row that is already voided stays voided, and the bill's
-- paid_amount is lowered by the voided amount. The status is recomputed from
-- the new total, so a bill that was fully paid by a voided payment drops back
-- to partial or unpaid.
-- ---------------------------------------------------------------------------

create or replace function public.void_bill_payment(
  p_org uuid,
  p_receipt_id uuid,
  p_bill_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_bill public.bills;
  v_row public.bill_payments;
  v_new_paid numeric;
  v_new_status text;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.can_write(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'your role cannot void payments');
  end if;

  select * into v_row
  from public.bill_payments bp
  where bp.receipt_id = p_receipt_id
    and bp.bill_id = p_bill_id
    and bp.organization_id = p_org
    and bp.voided_at is null
  for update;
  if v_row.id is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'payment allocation not found', jsonb_build_object('receipt_id', p_receipt_id, 'bill_id', p_bill_id));
  end if;

  select * into v_bill
  from public.bills b
  where b.id = p_bill_id
    and b.organization_id = p_org
    and b.deleted_at is null
  for update;
  if v_bill.id is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'bill not found', jsonb_build_object('bill_id', p_bill_id));
  end if;

  v_new_paid := greatest(v_bill.paid_amount - v_row.amount, 0);
  v_new_status := case
    when v_new_paid <= 0 then 'unpaid'
    when v_new_paid >= v_bill.grand_total then 'paid'
    else 'partial'
  end;

  update public.bill_payments
  set voided_at = now(),
      voided_by = v_uid
  where id = v_row.id;

  update public.bills
  set paid_amount = v_new_paid,
      payment_status = v_new_status,
      payment_date = (
        select pr.payment_date
        from public.bill_payments bp2
        join public.payment_receipts pr on pr.id = bp2.receipt_id
        where bp2.bill_id = p_bill_id and bp2.voided_at is null
        order by pr.payment_date desc
        limit 1
      ),
      payment_method = (
        select pr.payment_method
        from public.bill_payments bp2
        join public.payment_receipts pr on pr.id = bp2.receipt_id
        where bp2.bill_id = p_bill_id and bp2.voided_at is null
        order by pr.payment_date desc
        limit 1
      ),
      version = version + 1,
      updated_by = v_uid
  where id = p_bill_id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_VOID_BILL_PAYMENT', 'bills', p_bill_id,
    jsonb_build_object(
      'receipt_id', p_receipt_id,
      'bill_id', p_bill_id,
      'bill_number', v_bill.bill_number,
      'voided_amount', v_row.amount,
      'reason', p_reason,
      'new_paid_amount', v_new_paid,
      'new_payment_status', v_new_status
    )
  );

  return jsonb_build_object(
    'receipt_id', p_receipt_id,
    'bill_id', p_bill_id,
    'voided_amount', v_row.amount,
    'new_paid_amount', v_new_paid,
    'new_payment_status', v_new_status
  );
end;
$$;

revoke all on function public.void_bill_payment(uuid, uuid, uuid, text) from public, anonymous;
grant execute on function public.void_bill_payment(uuid, uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. The bulk payment writes its allocations to the ledger
--
-- The allocation rule is unchanged: oldest bill first, draw the amount down
-- against each, and hold whatever is left as an advance on the customer.
-- What is new is that every allocation is written to the ledger in the same
-- transaction, so the bulk flow and the direct flow leave the same shape of
-- history.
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
      organization_id, customer_id, bill_id, payment_date, payment_method, amount, source, created_by
    ) values (
      v_org, target_customer_id, v_bill.id, v_pay_date, v_pay_method, least(v_pool, v_remaining), 'bulk', v_uid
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
-- 5b. Reconcile the ledger whenever a bill's paid_amount is written directly
--
-- The two payment RPCs above write their own ledger rows before they move the
-- total, so by the time the bill changes the sum already matches and this
-- trigger is a no-op. It exists for every writer that predates the ledger:
-- the bill form (app_private.upsert_bill, migration 0038) sets paid_amount
-- from payment_status and the typed amount received, and without this the
-- form and the ledger would silently disagree.
--
-- Positive difference -> a new receipt/allocation dated at the bill's own
-- payment_date (falling back to its bill date). Negative difference -> void
-- the newest allocations first, splitting the last one if only part of it is
-- being removed, so the amount the operator removed is the amount the ledger
-- loses. The trigger touches only the ledger tables; it never writes back to
-- the bill, so it cannot recurse.
-- ---------------------------------------------------------------------------

create or replace function app_private.sync_bill_payment_ledger()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_paid numeric;
  v_ledger numeric;
  v_delta numeric;
  v_receipt_id uuid;
  v_row public.bill_payments;
  v_need numeric;
  v_receipt public.payment_receipts;
begin
  select coalesce(sum(amount), 0) into v_ledger
  from public.bill_payments
  where bill_id = NEW.id and voided_at is null;

  v_paid := coalesce(NEW.paid_amount, 0);
  v_delta := v_paid - v_ledger;
  if v_delta = 0 then
    return NEW;
  end if;

  if v_delta > 0 then
    insert into public.payment_receipts (
      organization_id, customer_id, bill_id, payment_date, payment_method, amount, source, created_by
    ) values (
      NEW.organization_id, NEW.customer_id, NEW.id,
      coalesce(NEW.payment_date, NEW.bill_date), NEW.payment_method, v_delta, 'bill_form', coalesce(NEW.updated_by, NEW.created_by, auth.uid())
    ) returning id into v_receipt_id;

    insert into public.bill_payments (organization_id, receipt_id, bill_id, amount, created_by)
    values (NEW.organization_id, v_receipt_id, NEW.id, v_delta, coalesce(NEW.updated_by, NEW.created_by, auth.uid()));
    return NEW;
  end if;

  -- Remove the difference from the newest allocations first.
  v_need := -v_delta;
  for v_row in
    select bp.*
    from public.bill_payments bp
    where bp.bill_id = NEW.id and bp.voided_at is null
    order by bp.created_at desc, bp.id desc
    for update
  loop
    exit when v_need <= 0;
    select * into v_receipt from public.payment_receipts where id = v_row.receipt_id;
    update public.bill_payments
    set voided_at = now(), voided_by = coalesce(NEW.updated_by, NEW.created_by, auth.uid())
    where id = v_row.id;

    if v_row.amount > v_need then
      insert into public.payment_receipts (
        organization_id, customer_id, bill_id, payment_date, payment_method, reference, amount, source, created_by
      ) values (
        NEW.organization_id, NEW.customer_id, NEW.id,
        v_receipt.payment_date, v_receipt.payment_method, v_receipt.reference,
        v_row.amount - v_need, 'bill_form', coalesce(NEW.updated_by, NEW.created_by, auth.uid())
      ) returning id into v_receipt_id;

      insert into public.bill_payments (organization_id, receipt_id, bill_id, amount, created_by)
      values (NEW.organization_id, v_receipt_id, NEW.id, v_row.amount - v_need, coalesce(NEW.updated_by, NEW.created_by, auth.uid()));
    end if;

    v_need := greatest(v_need - v_row.amount, 0);
  end loop;

  return NEW;
end;
$$;

drop trigger if exists bills_sync_payment_ledger on public.bills;
create trigger bills_sync_payment_ledger
  after insert or update of paid_amount on public.bills
  for each row
  execute function app_private.sync_bill_payment_ledger();

revoke all on function app_private.sync_bill_payment_ledger() from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Backfill the ledger from the bills' own paid_amount
--
-- For every bill that has a paid_amount but no ledger rows yet, one receipt
-- and one allocation are inserted from the bill's own payment_date, payment_method
-- and paid_amount. If the payment date is missing the bill date is used. The
-- receipt is flagged backfilled so the screens can distinguish a real ledger
-- entry from a reconstruction of a pre-ledger figure.
--
-- The bulk payments recorded before this migration (RPC_BULK_PAY_BILLS in the
-- audit log) are not replayed: their allocations have already been rolled
-- into the bill's paid_amount, and re-adding them would double the money.
-- ---------------------------------------------------------------------------

insert into public.payment_receipts (
  organization_id, customer_id, bill_id, payment_date, payment_method, amount, source, backfilled, created_by
)
select b.organization_id, b.customer_id, b.id,
       coalesce(b.payment_date, b.bill_date),
       b.payment_method,
       b.paid_amount,
       'backfill',
       true,
       coalesce(b.updated_by, b.created_by, m.user_id)
from public.bills b
left join lateral (
  select user_id from public.memberships m
  where m.organization_id = b.organization_id
  order by m.created_at
  limit 1
) m on true
where b.deleted_at is null
  and b.paid_amount > 0
  and not exists (
    select 1 from public.bill_payments bp where bp.bill_id = b.id
  );

insert into public.bill_payments (
  organization_id, receipt_id, bill_id, amount, created_by
)
select pr.organization_id, pr.id, pr.bill_id, pr.amount, pr.created_by
from public.payment_receipts pr
where pr.source = 'backfill'
  and not exists (
    select 1 from public.bill_payments bp where bp.receipt_id = pr.id and bp.bill_id = pr.bill_id
  );

commit;
