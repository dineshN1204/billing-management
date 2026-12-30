-- ---------------------------------------------------------------------------
-- 0110 - payment ledger fixes found by the db tests against 0109
--
-- Two defects in 0109 as first applied:
--
--   1. record_bill_payment checked can_write(p_org) before looking the bill
--      up, so a caller from another organization was told FORBIDDEN instead
--      of NOT_FOUND, and a viewer probing a foreign bill learned the
--      difference. The bill is now looked up (scoped to the organization)
--      first, matching bulk_pay_customer_bills.
--   2. The sync trigger used coalesce(updated_by, created_by) for the ledger
--      rows it writes, but both are nullable on bills (imports, fixtures), so
--      a direct paid_amount write on such a bill failed the NOT NULL check on
--      payment_receipts.created_by. auth.uid() is the fallback; inside
--      upsert_bill a user is always authenticated.
--
-- 0109 is corrected in place for fresh installs; this re-applies the two
-- fixed functions to branches that already ran it.
-- ---------------------------------------------------------------------------

begin;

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

commit;
