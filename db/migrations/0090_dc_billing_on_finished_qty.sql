-- Fix: billing on outward DCs now bills the finished quantity (qty_dispatched)
-- instead of the declared quantity.
--
-- Migration 0082 switched billing to declared_qty because qty_dispatched was
-- always 0 at save time (the RPC read `qty_dispatched` while the frontend sent
-- `qty`). With migration 0089 the typed Qty now lands in dc_items.qty_dispatched,
-- so the billing ceiling follows what was actually finished: available to bill
-- = qty_dispatched − qty_billed.
--
-- What this changes:
--   * dc_billable_lines: offers lines where qty_dispatched > 0 and reports
--     available_to_bill = greatest(qty_dispatched − qty_billed, 0).
--   * bill_dc_lines: guards billing against qty_dispatched − qty_billed, so a
--     bill can never claim more than was finished, and rejected pieces are never
--     billable.
--   * dc_billable_documents: offers challans whose finished quantity is > 0.
--   * The table check stays qty_billed <= declared_qty: tightening it to
--     qty_billed <= qty_dispatched would fail on historical rows billed under
--     0082 (where dispatched was often 0). The RPCs enforce the tighter rule.

begin;

-- ---------------------------------------------------------------------------
-- 1. dc_items qty_billed check: keep qty_billed <= declared_qty
-- ---------------------------------------------------------------------------

alter table public.dc_items
  drop constraint if exists dc_items_qty_billed_check;

alter table public.dc_items
  add constraint dc_items_qty_billed_check
    check (qty_billed >= 0 and qty_billed <= declared_qty);

-- ---------------------------------------------------------------------------
-- 2. dc_billable_lines: offer finished quantity, not declared quantity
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
    greatest(i.qty_dispatched - i.qty_billed, 0)
  from doc
  join public.dc_items i on i.organization_id = p_org and i.dc_id = doc.id
  where i.qty_dispatched > 0
  order by i.line_no;
end;
$$;

revoke all on function public.dc_billable_lines(uuid, uuid) from public, anonymous;
grant execute on function public.dc_billable_lines(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. bill_dc_lines: bill only what was finished (qty_dispatched − qty_billed)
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

    -- Available to bill: finished quantity less already billed. The ceiling is
    -- enforced under this row lock so two concurrent bills cannot both consume
    -- the same finished pieces. Rejected pieces are never billable because
    -- qty_dispatched counts only finished, accepted output.
    v_available := greatest(v_item.qty_dispatched - v_item.qty_billed, 0);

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
          'dispatched', v_item.qty_dispatched,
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
-- 4. dc_billable_documents: offer challans whose finished quantity is > 0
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
      count(*) filter (where oi.qty_dispatched > 0) as line_count,
      coalesce(sum(oi.qty_dispatched), 0) as total_dispatched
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
