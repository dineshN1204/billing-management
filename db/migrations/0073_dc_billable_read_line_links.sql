-- ---------------------------------------------------------------------------
-- 0073 - "already billed" is read from the line-level audit trail
--
-- Why
-- ---
-- 0071 introduced `bill_dc_line_links` and a `dc_items.qty_billed` column,
-- but `dc_billable_lines` and `bill_dc_lines` read the *column*. The column
-- only ever moved when bills were created through `bill_dc_lines`, so any
-- bill linked at document level (via `dc_link_bills`) that predates line-level
-- billing left the column at zero: the form showed "0 already billed" and the
-- full dispatched quantity as available, even though linked bills had already
-- billed most of it (real case: totals 200/350/400 with linked bills of
-- 50/100/150).
--
-- The authoritative "already billed per challan line" is therefore the sum of
-- `bill_dc_line_links.qty_billed` for that `dc_item_id`. `dc_items.qty_billed`
-- stays as a mirrored cache, kept in sync by every writer, and used by reports
-- and by the row-lock validator.
--
-- What this changes
-- -----------------
-- 1. New `app_private.dc_line_billed_total(item)` = sum of line links for an item.
-- 2. `public.dc_billable_lines` returns `qty_billed = dc_line_billed_total(id)`
--    and `available_to_bill = greatest(dispatched - dc_line_billed_total(id), 0)`.
-- 3. `public.bill_dc_lines` validates each line against the same total under the
--    existing `FOR UPDATE` lock on `dc_items`, then mirrors the cache to the new
--    total. The stale-column hole is closed: a linked bill's quantities now count.
-- ---------------------------------------------------------------------------
begin;

-- ---------------------------------------------------------------------------
-- 1. Internal total helper
-- ---------------------------------------------------------------------------
create or replace function app_private.dc_line_billed_total(p_item uuid)
returns numeric
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(sum(ll.qty_billed), 0)
  from public.bill_dc_line_links ll
  where ll.dc_item_id = p_item;
$$;

revoke all on function app_private.dc_line_billed_total(uuid) from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- 1b. Integer parsing helper (parse_uuid/parse_numeric exist in 0003; this
-- one was referenced by 0071's bill_dc_lines but never defined).
-- ---------------------------------------------------------------------------
create function app_private.parse_integer(p_value jsonb, p_field text, p_required boolean)
returns integer
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_text text;
  v_int integer;
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    v_text := null;
  elsif jsonb_typeof(p_value) in ('string', 'number') then
    v_text := btrim(p_value #>> '{}');
  else
    perform app_private.raise_validation(p_field, 'must be an integer');
  end if;
  if v_text is null or v_text = '' then
    if p_required then
      perform app_private.raise_validation(p_field, 'is required');
    end if;
    return null;
  end if;
  if v_text !~ '^[+-]?[0-9]+$' then
    perform app_private.raise_validation(p_field, 'must be an integer');
  end if;
  begin
    v_int := v_text::int;
  exception when others then
    perform app_private.raise_validation(p_field, 'is too large');
  end;
  return v_int;
end;
$$;

revoke all on function app_private.parse_integer(jsonb, text, boolean) from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- 2. bill_dc_lines: validate against the audit trail, mirror the cache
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

    -- Available to bill: dispatched less what the audit trail already records as
    -- billed (this includes document-level linked bills, reconciled into line
    -- links). The row lock serialises concurrent bills for the same line.
    v_available := greatest(v_item.qty_dispatched - app_private.dc_line_billed_total(v_item.id), 0);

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
          'already_billed', app_private.dc_line_billed_total(v_item.id)
        )
      );
    end if;

    insert into public.bill_dc_line_links (
      organization_id, bill_id, bill_line_no, dc_item_id, qty_billed
    ) values (
      v_org, v_bill_id, v_line_no, v_dc_item_id, v_qty_billed
    );

    -- Mirror the cache column to the authoritative audit-trail sum.
    update public.dc_items i
    set qty_billed = app_private.dc_line_billed_total(i.id)
    where i.id = v_item.id;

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
-- 3. dc_billable_lines: qty_billed / available_to_bill derived from the trail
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
    app_private.dc_line_billed_total(i.id),
    greatest(i.qty_dispatched - app_private.dc_line_billed_total(i.id), 0)
  from doc
  join public.dc_items i on i.organization_id = p_org and i.dc_id = doc.id
  where i.qty_dispatched > 0
  order by i.line_no;
end;
$$;

revoke all on function public.dc_billable_lines(uuid, uuid) from public, anonymous;
grant execute on function public.dc_billable_lines(uuid, uuid) to authenticated;

commit;
