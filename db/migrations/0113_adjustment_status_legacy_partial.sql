-- ---------------------------------------------------------------------------
-- 0113 - let a legacy partly-paid bill with no amount stay partly paid
--
-- 0112 tightened the status check so "partial" requires cash received. That
-- broke the legacy shape 0038 deliberately allows: a bill marked partly paid
-- before paid_amount existed carries paid_amount = 0, and the next save asks
-- for the figure instead of the row being illegal. It also forbade the
-- direct fixture update that reproduces such a row.
--
-- The overlap is intentional here: with settled (cash + debit - credit)
-- below the grand total, either unpaid (no cash) or partial (legacy, or a
-- debit-only settlement in progress) is an honest status already recorded by
-- somebody. What the check still guarantees is the load-bearing rule: a bill
-- is "paid" exactly when the settled amount reaches its grand total.
-- ---------------------------------------------------------------------------

begin;

alter table public.bills drop constraint if exists bills_payment_amount_check;
alter table public.bills add constraint bills_payment_amount_check check (
  (payment_status = 'paid'
     and paid_amount + (case when adjustment_type = 'debit' then adjustment_amount else 0 end)
         - (case when adjustment_type = 'credit' then adjustment_amount else 0 end) >= grand_total)
  or (payment_status = 'unpaid'
     and paid_amount = 0
     and paid_amount + (case when adjustment_type = 'debit' then adjustment_amount else 0 end)
         - (case when adjustment_type = 'credit' then adjustment_amount else 0 end) < grand_total)
  or (payment_status = 'partial'
     and paid_amount + (case when adjustment_type = 'debit' then adjustment_amount else 0 end)
         - (case when adjustment_type = 'credit' then adjustment_amount else 0 end) < grand_total)
);

commit;
