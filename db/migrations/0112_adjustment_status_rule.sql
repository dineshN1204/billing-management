-- ---------------------------------------------------------------------------
-- 0112 - payment status follows cash; only Paid follows the settled amount
--
-- 0111 defined the status check on the settled amount (cash + debit - credit)
-- alone. That makes a bill with a debit but no cash payment "partial", which
-- is not what the status has ever meant: unpaid / partial describe whether
-- cash has been received. A debit reduces what is owed without being a
-- payment, so an unpaid bill carrying a debit stays unpaid with a lower
-- remaining amount.
--
-- The rule is now:
--   unpaid   no cash received (paid_amount = 0), whatever the adjustment
--   paid     settled (cash + debit - credit) reaches the grand total
--   partial  some cash received, but settled has not reached the grand total
--
-- upsert_bill already refuses to save an unpaid bill whose debit covers the
-- whole total, and record/bulk payments only ever add cash, so their status
-- derivation is unchanged. Only void_bill_payment recomputes a status after
-- lowering the cash, and it is replaced here.
-- ---------------------------------------------------------------------------

begin;

alter table public.bills drop constraint if exists bills_payment_amount_check;
alter table public.bills add constraint bills_payment_amount_check check (
  (payment_status = 'unpaid' and paid_amount = 0)
  or (payment_status = 'paid'
     and paid_amount + (case when adjustment_type = 'debit' then adjustment_amount else 0 end)
         - (case when adjustment_type = 'credit' then adjustment_amount else 0 end) >= grand_total)
  or (payment_status = 'partial'
     and paid_amount > 0
     and paid_amount + (case when adjustment_type = 'debit' then adjustment_amount else 0 end)
         - (case when adjustment_type = 'credit' then adjustment_amount else 0 end) < grand_total)
);

CREATE OR REPLACE FUNCTION public.void_bill_payment(p_org uuid, p_receipt_id uuid, p_bill_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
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
    when v_new_paid + (case when v_bill.adjustment_type = 'debit' then v_bill.adjustment_amount else 0 end) - (case when v_bill.adjustment_type = 'credit' then v_bill.adjustment_amount else 0 end) >= v_bill.grand_total then 'paid'
    when v_new_paid > 0 then 'partial'
    else 'unpaid'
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
$function$;

revoke all on function public.void_bill_payment(uuid, uuid, uuid, text) from public, anonymous;
grant execute on function public.void_bill_payment(uuid, uuid, uuid, text) to authenticated;

commit;
