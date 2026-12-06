-- 0103 - product price history RPC
--
-- Returns per-bill-line pricing history for a product, filterable by customer.
-- Prices are frozen on bill_items.rate at billing time; customer_name is the
-- buyer snapshot from the bill header.

begin;

create or replace function public.product_price_history(
  p_org uuid,
  p_product_id uuid,
  p_customer_id uuid default null
)
returns table (
  bill_date date,
  bill_number text,
  customer_name text,
  customer_id uuid,
  rate numeric(14,4),
  quantity numeric(14,3),
  discount numeric(14,2),
  line_total numeric(14,2),
  payment_status text
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    b.bill_date,
    b.bill_number,
    b.customer_name,
    b.customer_id,
    bi.rate,
    bi.quantity,
    bi.discount,
    bi.line_total,
    b.payment_status
  from public.bill_items bi
  join public.bills b
    on b.id = bi.bill_id
   and b.organization_id = bi.organization_id
   and b.deleted_at is null
  where bi.organization_id = p_org
    and bi.product_id = p_product_id
    and (p_customer_id is null or b.customer_id = p_customer_id)
  order by b.bill_date desc, bi.line_no;
$$;

revoke all on function public.product_price_history(uuid, uuid, uuid) from public, anonymous;
grant execute on function public.product_price_history(uuid, uuid, uuid) to authenticated;

commit;