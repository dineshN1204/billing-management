-- Extend customer_products to also return product_id and product_code so the
-- customer profile's "Products purchased" tab can link each row to its product
-- detail page (/products/:id).
--
-- The return type changes, and CREATE OR REPLACE FUNCTION cannot change an
-- existing function's return type (see KNOWN_ISSUES issue 26), so this drops
-- and recreates the function with the same body, guard and grants.

drop function if exists public.customer_products(target_customer_id uuid);

create function public.customer_products(target_customer_id uuid)
returns table (
  product_id uuid,
  product_name text,
  product_code text,
  quantity numeric,
  total_amount numeric,
  last_purchased date
)
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_org uuid;
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  select c.organization_id into v_org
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

  return query
  select
    i.product_id as product_id,
    i.product_name as product_name,
    coalesce(max(nullif(p.product_code, '')), max(nullif(i.product_code, '')), '') as product_code,
    sum(i.quantity) as quantity,
    sum(i.line_total) as total_amount,
    max(b.bill_date) as last_purchased
  from public.bills b
  join public.bill_items i on i.organization_id = b.organization_id and i.bill_id = b.id
  left join public.products p on p.id = i.product_id and p.organization_id = i.organization_id
  where b.organization_id = v_org
    and b.customer_id = target_customer_id
    and b.deleted_at is null
  group by i.product_id, i.product_name
  order by sum(i.line_total) desc, i.product_name
  limit 100;
end;
$$;

revoke all on function public.customer_products(uuid) from public, anonymous;
grant execute on function public.customer_products(uuid) to authenticated;