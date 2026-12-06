-- Customer payments tab: returns bill payment summary for a customer
create or replace function public.customer_payments(target_customer_id uuid) returns table (
    bill_number text,
    bill_date text,
    payment_status text,
    payment_date text,
    payment_method text,
    paid_amount numeric,
    remaining_amount numeric,
    grand_total numeric
) language sql stable as $$
    select
        b.bill_number,
        to_char(b.bill_date, 'YYYY-MM-DD') as bill_date,
        b.payment_status,
        to_char(b.payment_date, 'YYYY-MM-DD') as payment_date,
        b.payment_method,
        b.paid_amount,
        b.remaining_amount,
        b.grand_total
    from bills b
    where b.customer_id = target_customer_id
      and b.deleted_at is null
    order by b.bill_date desc, b.created_at desc
$$;

-- Customer documents tab: returns bill attachments for a customer's bills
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
$$;

-- Customer activity tab: returns audit log entries related to this customer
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
$$;

-- Grants
revoke all on function public.customer_payments(uuid) from public, anonymous;
revoke all on function public.customer_documents(uuid) from public, anonymous;
revoke all on function public.customer_activity(uuid) from public, anonymous;
grant execute on function public.customer_payments(uuid) to authenticated;
grant execute on function public.customer_documents(uuid) to authenticated;
grant execute on function public.customer_activity(uuid) to authenticated;