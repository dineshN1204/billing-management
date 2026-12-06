-- ---------------------------------------------------------------------------
-- 0074 - linking a bill to a challan also establishes line-level billing
--
-- Why
-- ---
-- 0073 made "already billed" come from `bill_dc_line_links`. But the 25 bills
-- linked before line-level billing existed have no such rows, so they still
-- read as "0 already billed". Linking at document level must also establish
-- the line-level records ("linked = billed"), and unlinking must remove them
-- and give the availability back.
--
-- What this changes
-- -----------------
-- 1. New `app_private.reconcile_bill_dc_line_links(org, bill_id, dc_id)` maps
--    `bill_items` to `dc_items` positionally (by `line_no` order), inserting a
--    `bill_dc_line_links` row per position when the cardinalities match and
--    every bill-line quantity is <= the challan-line dispatch with an agreeing
--    unit. Any mismatch raises `AMBIGUOUS_LINE_MAPPING`: the pair is surfaced,
--    never guessed. It finishes by mirroring `dc_items.qty_billed` to the trail.
-- 2. `public.dc_link_bills` calls reconcile for every kept link, but only when
--    the bill maps wholly to this one challan (a bill spanning several challans
--    cannot be mapped positionally; its line billing is recorded by the bill
--    form via `bill_dc_lines`). Dropped bills have their line links removed and
--    the affected `dc_items.qty_billed` restored.
-- ---------------------------------------------------------------------------
begin;

-- ---------------------------------------------------------------------------
-- 1. Positional reconciler (strict: raises rather than over-approximating)
-- ---------------------------------------------------------------------------
create or replace function app_private.reconcile_bill_dc_line_links(p_org uuid, p_bill_id uuid, p_dc_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_rec record;
  v_count_b int;
  v_count_d int;
  v_matched int := 0;
  v_links jsonb := '[]'::jsonb;
begin
  v_count_b := (select count(*) from public.bill_items bi where bi.organization_id = p_org and bi.bill_id = p_bill_id);
  v_count_d := (select count(*) from public.dc_items di where di.organization_id = p_org and di.dc_id = p_dc_id);

  if v_count_b <> v_count_d then
    perform app_private.raise_error(
      'PT422', 'AMBIGUOUS_LINE_MAPPING',
      format('bill %s and challan %s have %s and %s lines; line-level billing cannot be derived automatically',
        p_bill_id, p_dc_id, v_count_b, v_count_d),
      jsonb_build_object('bill_id', p_bill_id, 'dc_id', p_dc_id, 'bill_lines', v_count_b, 'dc_lines', v_count_d));
  end if;

  for v_rec in
    with b as (
      select row_number() over (order by line_no) as rn, line_no, quantity, unit
      from public.bill_items
      where organization_id = p_org and bill_id = p_bill_id
    ),
    d as (
      select row_number() over (order by line_no) as rn, id, line_no, qty_dispatched, unit
      from public.dc_items
      where organization_id = p_org and dc_id = p_dc_id
    )
    select b.line_no as bill_line_no, b.quantity as bill_quantity, b.unit as bill_unit,
           d.id as dc_item_id, d.qty_dispatched as dc_dispatched, d.unit as dc_unit,
           d.line_no as dc_line_no
    from b join d on d.rn = b.rn
    order by b.rn
  loop
    if v_rec.bill_quantity > v_rec.dc_dispatched
       or lower(coalesce(v_rec.bill_unit, '')) <> lower(coalesce(v_rec.dc_unit, '')) then
      perform app_private.raise_error(
        'PT422', 'AMBIGUOUS_LINE_MAPPING',
        format('bill line %s (qty %s %s) does not map to challan line %s (qty %s %s)',
          v_rec.bill_line_no, v_rec.bill_quantity, v_rec.bill_unit,
          v_rec.dc_line_no, v_rec.dc_dispatched, v_rec.dc_unit),
        jsonb_build_object(
          'bill_id', p_bill_id, 'dc_id', p_dc_id,
          'bill_line_no', v_rec.bill_line_no, 'dc_line_no', v_rec.dc_line_no,
          'bill_qty', v_rec.bill_quantity, 'dc_dispatched', v_rec.dc_dispatched));
    end if;

    insert into public.bill_dc_line_links (organization_id, bill_id, bill_line_no, dc_item_id, qty_billed)
    values (p_org, p_bill_id, v_rec.bill_line_no, v_rec.dc_item_id, v_rec.bill_quantity)
    on conflict (organization_id, bill_id, bill_line_no, dc_item_id) do nothing;

    v_links := v_links || jsonb_build_object(
      'bill_line_no', v_rec.bill_line_no, 'dc_item_id', v_rec.dc_item_id, 'qty_billed', v_rec.bill_quantity);
    v_matched := v_matched + 1;
  end loop;

  update public.dc_items di
  set qty_billed = app_private.dc_line_billed_total(di.id)
  where di.organization_id = p_org and di.dc_id = p_dc_id;

  return jsonb_build_object('matched', v_matched, 'links', v_links);
end;
$$;

revoke all on function app_private.reconcile_bill_dc_line_links(uuid, uuid, uuid) from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- 2. dc_link_bills: reconcile kept links, clean up dropped links
-- ---------------------------------------------------------------------------
create or replace function public.dc_link_bills(payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_bill uuid;
  v_dc uuid;
  v_elem jsonb;
  v_prev jsonb;
  v_now jsonb;
  v_wanted uuid[] := '{}'::uuid[];
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_org := app_private.parse_uuid(payload -> 'organization_id', 'organization_id', true);
  perform app_private.dc_require_movement_write(v_org);

  v_dc := app_private.parse_uuid(payload -> 'dc_id', 'dc_id', true);

  if not exists (
    select 1 from public.dc_documents d
    where d.organization_id = v_org and d.id = v_dc and d.deleted_at is null
  ) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'delivery challan not found');
  end if;

  select coalesce(jsonb_agg(to_jsonb(l) order by l.bill_id), '[]'::jsonb)
  into v_prev
  from public.bill_dc_links l
  where l.organization_id = v_org and l.dc_id = v_dc;

  for v_elem in select value from jsonb_array_elements(coalesce(payload -> 'bills', '[]'::jsonb)) loop
    v_bill := app_private.parse_uuid(v_elem -> 'bill_id', 'bill_id', true);

    if not exists (
      select 1 from public.bills b
      where b.organization_id = v_org and b.id = v_bill and b.deleted_at is null
    ) then
      perform app_private.raise_error('PT404', 'NOT_FOUND', 'bill not found in this workspace');
    end if;

    -- A bill in the series form names a challan; it must be one this bill pays
    -- for, or the number and the challan are two jobs (from 0039).
    perform app_private.bill_number_matches_challan(v_org, v_bill, v_dc);

    insert into public.bill_dc_links (organization_id, bill_id, dc_id, linked_by)
    values (v_org, v_bill, v_dc, v_uid)
    on conflict (organization_id, bill_id, dc_id) do nothing;

    -- Establish line-level billing only when the bill maps wholly to this one
    -- challan. A bill spanning several challans cannot be mapped positionally
    -- here; its line billing is recorded by the bill form via bill_dc_lines.
    if (select count(*) from public.bill_dc_links x where x.organization_id = v_org and x.bill_id = v_bill) = 1
       and (select count(*) from public.bill_items bi where bi.organization_id = v_org and bi.bill_id = v_bill)
         = (select count(*) from public.dc_items di where di.organization_id = v_org and di.dc_id = v_dc)
    then
      perform app_private.reconcile_bill_dc_line_links(v_org, v_bill, v_dc);
    end if;

    v_wanted := array_append(v_wanted, v_bill);
  end loop;

  -- Detach dropped bills; remove their line billing on this challan and restore
  -- availability.
  for v_elem in select value from jsonb_array_elements(v_prev) loop
    v_bill := app_private.parse_uuid(v_elem -> 'bill_id', 'bill_id', true);
    if not v_bill = any(v_wanted) then
      delete from public.bill_dc_links l
      where l.organization_id = v_org and l.dc_id = v_dc and l.bill_id = v_bill;

      delete from public.bill_dc_line_links ll
      using public.dc_items di
      where ll.organization_id = v_org
        and ll.bill_id = v_bill
        and ll.dc_item_id = di.id
        and di.dc_id = v_dc;

      update public.dc_items di
      set qty_billed = app_private.dc_line_billed_total(di.id)
      where di.organization_id = v_org and di.dc_id = v_dc;
    end if;
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('bill_id', l.bill_id) order by l.bill_id), '[]'::jsonb)
  into v_now
  from public.bill_dc_links l
  where l.organization_id = v_org and l.dc_id = v_dc;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, old_data, new_data, metadata)
  values (v_org, v_uid, 'LINK_BILLS', 'dc_documents', v_dc, v_prev, v_now,
    jsonb_build_object('source', 'dc_link_bills'));

  return jsonb_build_object('dc_id', v_dc, 'bills', v_now);
end;
$$;

revoke all on function public.dc_link_bills(jsonb) from public, anonymous;
grant execute on function public.dc_link_bills(jsonb) to authenticated;

commit;
