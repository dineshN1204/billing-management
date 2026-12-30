-- Cap the customer-profile sections so opening one customer's detail page
-- never transfers their entire history (or, for activity, the whole
-- organisation's audit trail) over the network.
--
-- Each function keeps its exact signature and return type; only a `LIMIT` is
-- added to the final `ORDER BY`, so existing callers are unaffected for small
-- histories and large histories are bounded instead of slow.
--
-- NOTE: this migration is NOT applied here. Database changes require explicit
-- authorization. After applying, refresh the PostgREST schema cache on the
-- target branch (pg_notify('pgrst', 'reload schema') or restart the compute)
-- so the Data API sees the new function bodies, then verify with
-- `npm run test:db` against DATABASE_URL_TEST.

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
  limit 500;
$$;

create or replace function public.customer_documents(target_customer_id uuid) returns table (
    bill_number text,
    bill_date text,
    file_name text,
    file_path text,
    mime_type text,
    size_bytes bigint
) language sql stable as $$
    select
        b.bill_number,
        to_char(b.bill_date, 'YYYY-MM-DD') as bill_date,
        a.file_name,
        a.file_path,
        a.mime_type,
        a.size_bytes
    from bills b
    join bill_attachments a on b.id = a.bill_id
    where b.customer_id = target_customer_id
      and b.deleted_at is null
      and a.deleted_at is null
    order by b.bill_date desc, a.created_at desc
    limit 200;
$$;

create or replace function public.customer_activity(target_customer_id uuid) returns table (
    id bigint,
    created_at text,
    actor_id text,
    action text,
    table_name text,
    record_id text,
    old_data jsonb,
    new_data jsonb,
    metadata jsonb
) language sql stable as $$
    select
        a.id,
        to_char(a.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') as created_at,
        a.actor_id,
        a.action,
        a.table_name,
        a.record_id,
        a.old_data,
        a.new_data,
        a.metadata
    from audit_logs a
    where a.organization_id = (
        select c.organization_id
        from customers c
        where c.id = target_customer_id
          and c.deleted_at is null
    )
    order by a.created_at desc
    limit 200;
$$;

revoke all on function public.customer_payment_ledger(uuid, uuid) from public, anonymous;
grant execute on function public.customer_payment_ledger(uuid, uuid) to authenticated;
revoke all on function public.customer_documents(uuid) from public, anonymous;
grant execute on function public.customer_documents(uuid) to authenticated;
revoke all on function public.customer_activity(uuid) from public, anonymous;
grant execute on function public.customer_activity(uuid) to authenticated;
