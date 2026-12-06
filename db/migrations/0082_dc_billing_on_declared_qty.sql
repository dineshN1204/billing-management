-- ---------------------------------------------------------------------------
-- 0082 - bill outward DCs on declared quantity, not on dispatched quantity
--
-- What this fixes
-- ---------------
-- The Quantity column on the outward DC register (dc_register) reported
-- qty_dispatched, so a finalized outward DC whose material details quantity
-- had been filled still showed 0 until goods-out was recorded. Billing was
-- likewise gated on qty_dispatched through dc_billable_lines and
-- bill_dc_lines, so a challan could not be billed on its finalized declared
-- quantity.
--
-- The material details Quantity (dc_items.declared_qty) is now the quantity
-- the register reports and the quantity bills are raised against. Available
-- to bill per line is declared_qty - qty_billed. Goods-out (qty_dispatched /
-- qty_delivered) remains recorded separately for history and is not required
-- before billing.
--
-- What this changes
-- -----------------
-- 1. dc_register.total_quantity for outward_customer uses qty_dispatched.
-- 2. dc_billable_lines offers lines where declared_qty > 0 and reports
--    available_to_bill = greatest(declared_qty - qty_billed, 0).
-- 3. bill_dc_lines guards billing against declared_qty - qty_billed.
-- 4. dc_items.qty_billed check constraint: qty_billed <= declared_qty
--    (was qty_dispatched).
-- 5. dc_billable_documents offers challans whose declared quantity is > 0.
--
-- Forward-only and non-destructive: no rows touched, no data migrated. A
-- line billed under the old rule already satisfies qty_billed <= qty_dispatched
-- <= declared_qty, so the new check constraint holds for existing rows.

begin;

-- ---------------------------------------------------------------------------
-- 1. Billing limit follows declared quantity
-- ---------------------------------------------------------------------------

alter table public.dc_items
  drop constraint if exists dc_items_qty_billed_check;

alter table public.dc_items
  add constraint dc_items_qty_billed_check
    check (qty_billed >= 0 and qty_billed <= declared_qty);

-- ---------------------------------------------------------------------------
-- 2. dc_register: outward quantity is declared quantity
-- ---------------------------------------------------------------------------

drop function if exists public.dc_register(uuid, text, date, date, text, text);

create or replace function public.dc_register(p_org uuid, p_dc_type text DEFAULT NULL::text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_status text DEFAULT NULL::text, p_job_status text DEFAULT NULL::text)
returns table (
  id uuid,
  dc_number text,
  dc_type text,
  dc_date date,
  status text,
  job_status text,
  party_id uuid,
  party_name text,
  party_gstin text,
  customer_dc_numbers jsonb,
  reference_inward_dc_id uuid,
  reference_inward_number text,
  vehicle_number text,
  line_count bigint,
  total_quantity numeric,
  total_declared numeric
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  return query
    with lines as (
      select d.id as dc_id,
        count(i.id) as line_count,
        coalesce(sum(
          case when d.dc_type = 'inward' then i.received_qty
               when d.dc_type = 'outward_customer' then i.qty_dispatched
               when d.dc_type = 'material_return' then i.declared_qty
               else 0 end), 0) as total_quantity,
        coalesce(sum(i.declared_qty), 0) as total_declared
      from public.dc_documents d
      left join public.dc_items i on i.organization_id = d.organization_id and i.dc_id = d.id
      where d.organization_id = p_org
        and d.deleted_at is null
        and (p_dc_type is null or d.dc_type = p_dc_type)
        and (p_status is null or d.status = p_status)
        and (p_from is null or d.dc_date >= p_from)
        and (p_to is null or d.dc_date <= p_to)
      group by d.id
    ),
    nums as (
      select oi.dc_id, s.customer_dc_number
      from public.dc_items oi
      join public.dc_items s
        on s.organization_id = oi.organization_id and s.id = oi.source_inward_item_id
      where oi.organization_id = p_org and s.customer_dc_number is not null
      group by oi.dc_id, s.customer_dc_number
    ),
    own as (
      select i.dc_id, i.customer_dc_number
      from public.dc_items i
      where i.organization_id = p_org and i.customer_dc_number is not null
      group by i.dc_id, i.customer_dc_number
    )
    select
      d.id,
      d.dc_number,
      d.dc_type,
      d.dc_date,
      d.status,
      j.job_status,
      d.party_id,
      d.party_name,
      d.party_gstin,
      coalesce((
        select jsonb_agg(x.dc order by x.dc)
        from (
          select customer_dc_number as dc from own where own.dc_id = d.id
          union
          select customer_dc_number as dc from nums where nums.dc_id = d.id
        ) x
      ), '[]'::jsonb),
      d.reference_inward_dc_id,
      ref.dc_number,
      d.vehicle_number,
      l.line_count,
      l.total_quantity,
      l.total_declared
    from public.dc_documents d
    left join public.dc_documents ref
      on ref.organization_id = d.organization_id and ref.id = d.reference_inward_dc_id
    join lines l on l.dc_id = d.id
    left join app_private.dc_job_status_by_document(p_org) j on j.dc_id = d.id
    where (p_job_status is null or j.job_status = p_job_status)
    order by d.dc_date desc, d.created_at desc;
end;
$$;

revoke all on function public.dc_register(uuid, text, date, date, text, text) from public, anonymous;
grant execute on function public.dc_register(uuid, text, date, date, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. dc_billable_lines: bill on declared quantity
-- ---------------------------------------------------------------------------

drop function if exists public.dc_billable_lines(uuid, uuid);

create or replace function public.dc_billable_lines(p_org uuid, p_dc_id uuid)
returns table (
  dc_number text,
  dc_date date,
  dc_type text,
  party_id uuid,
  party_name text,
  party_gstin text,
  party_state_code text,
  party_address text,
  customer_dc_numbers jsonb,
  item_id uuid,
  line_no integer,
  product_id uuid,
  part_number text,
  customer_part_number text,
  description text,
  unit text,
  qty_dispatched numeric,
  qty_delivered numeric,
  qty_billed numeric,
  available_to_bill numeric
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  return query
  with doc as (
    select d.id, d.dc_number, d.dc_date, d.dc_type, d.party_id, d.party_name, d.party_gstin,
      d.party_state_code, d.party_address
    from public.dc_documents d
    where d.organization_id = p_org
      and d.id = p_dc_id
      and d.dc_type = 'outward_customer'
      and d.deleted_at is null
  )
  select
    doc.dc_number,
    doc.dc_date,
    doc.dc_type,
    doc.party_id,
    doc.party_name,
    doc.party_gstin,
    doc.party_state_code,
    doc.party_address,
    coalesce((
      select jsonb_agg(x.dc order by x.dc)
      from (
        select s.customer_dc_number as dc
        from public.dc_items oi
        join public.dc_items s
          on s.organization_id = oi.organization_id and s.id = oi.source_inward_item_id
        where oi.organization_id = p_org and oi.dc_id = doc.id and s.customer_dc_number is not null
      ) x
    ), '[]'::jsonb),
    i.id,
    i.line_no,
    i.product_id,
    i.part_number,
    i.customer_part_number,
    i.description,
    i.unit,
    i.qty_dispatched,
    i.qty_delivered,
    i.qty_billed,
    greatest(i.declared_qty - i.qty_billed, 0)
  from doc
  join public.dc_items i on i.organization_id = p_org and i.dc_id = doc.id
  where i.declared_qty > 0
  order by i.line_no;
end;
$$;

revoke all on function public.dc_billable_lines(uuid, uuid) from public, anonymous;
grant execute on function public.dc_billable_lines(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. bill_dc_lines: guard billing on declared quantity
-- ---------------------------------------------------------------------------

create or replace function public.bill_dc_lines(payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_bill_id uuid;
  v_elem jsonb;
  v_line_no integer;
  v_dc_item_id uuid;
  v_qty_billed numeric;
  v_item public.dc_items;
  v_available numeric;
  v_links jsonb := '[]'::jsonb;
  v_link_elem jsonb;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_org := app_private.parse_uuid(payload -> 'organization_id', 'organization_id', true);
  perform app_private.dc_require_movement_write(v_org);

  v_bill_id := app_private.parse_uuid(payload -> 'bill_id', 'bill_id', true);

  if not exists (
    select 1 from public.bills b
    where b.organization_id = v_org and b.id = v_bill_id and b.deleted_at is null
  ) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'bill not found in this workspace');
  end if;

  for v_elem in select value from jsonb_array_elements(coalesce(payload -> 'lines', '[]'::jsonb)) loop
    v_line_no := app_private.parse_integer(v_elem -> 'bill_line_no', 'bill_line_no', true);
    v_dc_item_id := app_private.parse_uuid(v_elem -> 'dc_item_id', 'dc_item_id', true);
    v_qty_billed := app_private.parse_numeric(v_elem -> 'qty_billed', 'qty_billed', true, 3, 0.001, 99999999);

    select * into v_item
    from public.dc_items i
    where i.organization_id = v_org
      and i.id = v_dc_item_id
    for update;

    if not found then
      perform app_private.raise_error('PT404', 'NOT_FOUND', 'challan line not found');
    end if;

    -- Available to bill: declared quantity less already billed. The ceiling is
    -- enforced under this row lock so two concurrent bills cannot both consume
    -- the same quantity.
    v_available := greatest(v_item.declared_qty - v_item.qty_billed, 0);

    if v_qty_billed > v_available then
      perform app_private.raise_error(
        'PT409', 'QUANTITY_EXCEEDED',
        format('cannot bill %s of %s on challan line %s: only %s remains to be billed',
          v_qty_billed, v_item.part_number, v_item.line_no, v_available),
        jsonb_build_object(
          'dc_item_id', v_dc_item_id,
          'line_no', v_item.line_no,
          'part_number', v_item.part_number,
          'requested', v_qty_billed,
          'available', v_available,
          'declared', v_item.declared_qty,
          'already_billed', v_item.qty_billed
        )
      );
    end if;

    update public.dc_items i
    set qty_billed = i.qty_billed + v_qty_billed
    where i.id = v_item.id;

    insert into public.bill_dc_line_links (
      organization_id, bill_id, bill_line_no, dc_item_id, qty_billed
    ) values (
      v_org, v_bill_id, v_line_no, v_dc_item_id, v_qty_billed
    );

    v_links := v_links || jsonb_build_object(
      'bill_line_no', v_line_no,
      'dc_item_id', v_dc_item_id,
      'qty_billed', v_qty_billed,
      'part_number', v_item.part_number
    );
  end loop;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, new_data, metadata)
  values (v_org, v_uid, 'BILL_DC_LINES', 'bills', v_bill_id,
    jsonb_build_object('lines', v_links), jsonb_build_object('source', 'bill_dc_lines'));

  return jsonb_build_object(
    'bill_id', v_bill_id,
    'lines', v_links
  );
end;
$$;

revoke all on function public.bill_dc_lines(jsonb) from public, anonymous;
grant execute on function public.bill_dc_lines(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. dc_billable_documents: offer challans whose declared quantity is > 0
-- ---------------------------------------------------------------------------

drop function if exists public.dc_billable_documents(uuid, uuid);

create or replace function public.dc_billable_documents(
  p_org uuid,
  p_party_id uuid default null
)
returns table (
  dc_id uuid,
  dc_number text,
  dc_date date,
  dc_status text,
  reference_inward_number text,
  customer_dc_numbers jsonb,
  line_count bigint,
  total_dispatched numeric
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  return query
  with docs as (
    select
      d.id,
      d.dc_number,
      d.dc_date,
      d.status,
      d.reference_inward_dc_id,
      ref.dc_number as reference_inward_number
    from public.dc_documents d
    left join public.dc_documents ref
      on ref.organization_id = d.organization_id and ref.id = d.reference_inward_dc_id
    where d.organization_id = p_org
      and d.dc_type = 'outward_customer'
      and d.status not in ('draft', 'cancelled')
      and d.deleted_at is null
      and (p_party_id is null or d.party_id = p_party_id)
  ),
  lines as (
    select
      oi.dc_id,
      count(*) filter (where oi.declared_qty > 0) as line_count,
      coalesce(sum(oi.declared_qty), 0) as total_dispatched
    from public.dc_items oi
    where oi.organization_id = p_org
      and oi.dc_id in (select d.id from docs d)
    group by oi.dc_id
  ),
  own_numbers as (
    select oi.dc_id, oi.customer_dc_number
    from public.dc_items oi
    where oi.organization_id = p_org
      and oi.dc_id in (select id from docs)
      and oi.customer_dc_number is not null
    group by oi.dc_id, oi.customer_dc_number
  ),
  source_numbers as (
    select oi.dc_id, si.customer_dc_number
    from public.dc_items oi
    join public.dc_items si
      on si.organization_id = oi.organization_id and si.id = oi.source_inward_item_id
    where oi.organization_id = p_org
      and oi.dc_id in (select id from docs)
      and si.customer_dc_number is not null
    group by oi.dc_id, si.customer_dc_number
  )
  select
    d.id,
    d.dc_number,
    d.dc_date,
    d.status,
    d.reference_inward_number,
    coalesce((
      select jsonb_agg(x.dc order by x.dc)
      from (
        select customer_dc_number as dc from own_numbers where own_numbers.dc_id = d.id
        union
        select customer_dc_number as dc from source_numbers where source_numbers.dc_id = d.id
      ) x
    ), '[]'::jsonb),
    coalesce(l.line_count, 0),
    coalesce(l.total_dispatched, 0)
  from docs d
  left join lines l on l.dc_id = d.id
  where coalesce(l.total_dispatched, 0) > 0
  order by d.dc_date desc, d.dc_number desc;
end;
$$;

revoke all on function public.dc_billable_documents(uuid, uuid) from public, anonymous;
grant execute on function public.dc_billable_documents(uuid, uuid) to authenticated;

commit;
