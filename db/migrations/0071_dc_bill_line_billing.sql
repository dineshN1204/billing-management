-- ---------------------------------------------------------------------------
-- 0071 - bill DC lines in instalments across several bills
--
-- What this fixes
-- ---------------
-- A delivery challan can be dispatched in parts and delivered in parts. The
-- same should be true of billing: one challan of 1201 finished pieces can be
-- billed as 400 now, 400 next week, 401 later -- each bill only for the
-- quantities actually dispatched on that challan at that time.
--
-- Until now `bill_dc_links` (0029) links a bill to a challan at document
-- level, but there is no record of *which line* of the challan a bill line
-- bills for, and no running total of how much of each challan line has
-- already been billed. So a second bill against the same challan has no way
-- to know how much is still available to bill, and can re-bill the same
-- quantity.
--
-- What this changes
-- -----------------
-- 1. `dc_items` gains `qty_billed`: the cumulative quantity already billed
--    against this challan line. Available to bill on any line is
--    `qty_dispatched - qty_billed`, never more than what left the plant.
-- 2. `bill_dc_line_links` records, for every bill line, which challan line it
--    bills for and how much. This is the audit trail: the sum of `qty_billed`
--    across all links for one challan line can never exceed `qty_dispatched`.
-- 3. `public.bill_dc_lines` is a validated RPC, called after a bill is saved.
--    It locks each challan line row, checks the requested quantity against
--    what is still available, increments `qty_billed`, and inserts the link
--    rows -- all atomically, under the same advisory-lock discipline as
--    `record_dispatch` and `confirm_delivery`.
-- 4. `dc_billable_lines` now also returns `qty_billed` and `available_to_bill`
--    so the bill form can show the operator what is left before they type.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. Cumulative billed quantity on each challan line
-- ---------------------------------------------------------------------------

alter table public.dc_items
  add column if not exists qty_billed numeric(14, 3) not null default 0;

alter table public.dc_items
  drop constraint if exists dc_items_qty_billed_check;

-- Rows already in the table were billed under the old (document-level) rule
-- and may carry qty_billed above what was actually dispatched on this line.
-- Cap them at qty_dispatched before the check lands, so the constraint can be
-- added without failing on pre-existing data.
update public.dc_items
set qty_billed = qty_dispatched
where qty_billed > qty_dispatched;

alter table public.dc_items
  add constraint dc_items_qty_billed_check
    check (qty_billed >= 0 and qty_billed <= qty_dispatched);

-- ---------------------------------------------------------------------------
-- 2. Line-level link: which bill line bills which challan line, and how much
-- ---------------------------------------------------------------------------

create table if not exists public.bill_dc_line_links (
  organization_id uuid not null,
  bill_id uuid not null,
  bill_line_no integer not null,
  dc_item_id uuid not null,
  qty_billed numeric(14, 3) not null,
  billed_at timestamptz not null default now(),

  constraint bill_dc_line_links_pk
    primary key (organization_id, bill_id, bill_line_no, dc_item_id),
  constraint bill_dc_line_links_bill_fk
    foreign key (organization_id, bill_id) references public.bills (organization_id, id) on delete cascade,
  constraint bill_dc_line_links_dc_item_fk
    foreign key (organization_id, dc_item_id) references public.dc_items (organization_id, id) on delete cascade
);

create index if not exists bill_dc_line_links_dc_item_idx
  on public.bill_dc_line_links (organization_id, dc_item_id);

alter table public.bill_dc_line_links enable row level security;

create policy bill_dc_line_links_member_read on public.bill_dc_line_links
  for select to authenticated
  using (app_private.is_org_member(organization_id));

create policy bill_dc_line_links_writer on public.bill_dc_line_links
  for all to authenticated
  using (app_private.can_write(organization_id))
  with check (app_private.can_write(organization_id));

-- ---------------------------------------------------------------------------
-- 3. bill_dc_lines: record billing against challan lines, atomically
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

    -- Available to bill: dispatched less already billed. The ceiling is
    -- enforced under this row lock so two concurrent bills cannot both
    -- consume the same quantity.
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
-- 4. dc_billable_lines: add qty_billed and available_to_bill
-- ---------------------------------------------------------------------------
--
-- CREATE OR REPLACE refuses to change a RETURNS TABLE, so the old function is
-- dropped first - the same way 0025 handled dc_pending_customer_delivery.
-- Dropping a report function cannot lose data: it holds no state, holds no
-- rows, and no table depends on it.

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

commit;