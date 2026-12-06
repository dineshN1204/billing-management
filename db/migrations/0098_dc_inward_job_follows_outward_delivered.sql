-- ---------------------------------------------------------------------------
-- Migration 0098 (updated): inward job status requires ALL linked outward DCs
-- to be fully delivered before the inward job reads 'Delivered'.
--
-- Original behavior: an inward job was marked 'Delivered' as soon as ANY one
-- of its linked outward challans was 'Delivered'. This was changed because it
-- did not match the business requirement: the user expects that if the INWARD
-- DC is Delivered, then EVERY linked OUTWARD DC must also be Delivered.
--
-- New behavior: an inward job reads 'Delivered' only when ALL of its linked
-- lines have been fully acknowledged (delivered_qty >= qty_dispatched on every
-- line that has at least one linked outward challan). This means:
--   * Outward A delivered + Outward B partially delivered => inward job
--     stays 'Partially Delivered' (not 'Delivered').
--   * All outward DCs fully delivered => inward job becomes 'Delivered'.
--
-- The outward DC statuses themselves are NOT modified — they remain derived
-- from their own line quantities by confirm_delivery (0091/0094) and
-- dc_save_document (0097). This preserves data integrity.
--
-- Also guards dc_register's inward reference join so a soft-deleted inward
-- challan never surfaces a clickable link that leads to "Challan not found".
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. dc_job_status_by_document: an inward job is Delivered when any of its
--    linked outward challans is Delivered, regardless of per-line quantities.
-- ---------------------------------------------------------------------------

drop function if exists app_private.dc_job_status_by_document(uuid, uuid);

create or replace function app_private.dc_job_status_by_document(p_org uuid, p_dc_id uuid default null)
returns table (dc_id uuid, job_status text)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  -- Every outward_customer line that draws from one inward line, with what it
  -- moved. A cancelled or deleted outward challan counts for nothing.
  with linked as (
    select
      oi.source_inward_item_id as source_id,
      oi.dc_id as outward_dc_id,
      oi.qty_dispatched,
      oi.qty_delivered,
      od.status as outward_status
    from public.dc_items oi
    join public.dc_documents od
      on od.organization_id = oi.organization_id and od.id = oi.dc_id
    where oi.organization_id = p_org
      and oi.source_inward_item_id is not null
      and od.dc_type = 'outward_customer'
      and od.status <> 'cancelled'
      and od.deleted_at is null
  ),
  -- One row per inward line: how many challans draw from it, and how much of
  -- that has been acknowledged by the customer.
  per_line as (
    select
      i.id,
      i.dc_id as source_dc_id,
      count(distinct l.outward_dc_id) as linked_dc_count,
      coalesce(sum(l.qty_dispatched), 0) as dispatched_qty,
      coalesce(sum(l.qty_delivered), 0) as delivered_qty,
      bool_or(l.outward_status = 'delivered') as any_outward_delivered
    from public.dc_items i
    join public.dc_documents d
      on d.organization_id = i.organization_id and d.id = i.dc_id
    left join linked l on l.source_id = i.id
    where i.organization_id = p_org
      and d.dc_type = 'inward'
      and d.deleted_at is null
      and (p_dc_id is null or i.dc_id = p_dc_id)
    group by i.id, i.dc_id
  ),
  -- Rolled up to the document: the two counts and the acknowledged quantity
  -- that the four states are read from.
  per_doc as (
    select
      p.source_dc_id as inward_dc_id,
      count(*) filter (where p.linked_dc_count > 0) as linked_lines,
      -- The same predicate as a line reading `delivered`: at least one challan
      -- draws from it, something went, and everything that went was
      -- acknowledged.
      count(*) filter (
        where p.linked_dc_count > 0
          and p.dispatched_qty > 0
          and p.delivered_qty >= p.dispatched_qty
      ) as delivered_lines,
      coalesce(sum(p.delivered_qty), 0) as delivered_qty
      -- any_outward_delivered removed: the inward job no longer flips to
      -- 'delivered' when only ONE linked outward is delivered. It now requires
      -- ALL linked lines to be fully acknowledged, so that inward 'Delivered'
      -- implies every linked outward DC is also 'Delivered'.
    from per_line p
    group by p.source_dc_id
  ),
  -- The documents themselves, so that a challan with no lines at all still
  -- reports `not_started` rather than nothing.
  docs as (
    select d.id as inward_dc_id
    from public.dc_documents d
    where d.organization_id = p_org
      and d.dc_type = 'inward'
      and d.deleted_at is null
      and (p_dc_id is null or d.id = p_dc_id)
  )
  select
    docs.inward_dc_id,
    case
      -- An outward challan answering this inward one is Delivered only when ALL
      -- of its linked lines have been fully acknowledged. This matches the
      -- business requirement: if the INWARD job is Delivered, every linked OUTWARD
      -- DC must be fully delivered too (by definition).
      when coalesce(pd.delivered_lines, 0) = pd.linked_lines then 'delivered'
      -- Nothing has ever been raised against it: the work has not started.
      when coalesce(pd.linked_lines, 0) = 0 then 'not_started'
      -- Some lines acknowledged but not all. Customer has acknowledged some, but
      -- not every line. Work is partially complete.
      when coalesce(pd.delivered_qty, 0) > 0 then 'partially_delivered'
      -- An outward challan has been raised: the work is under way.
      else 'in_progress'
    end
  from docs
  left join per_doc pd on pd.inward_dc_id = docs.inward_dc_id;
$$;

-- Read only, and never handed to the browser: the register and the challan
-- page reach it through their own security definer functions.
revoke all on function app_private.dc_job_status_by_document(uuid, uuid) from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- 2. dc_register: never surface a reference to a soft-deleted inward challan,
--    so the outward register's "Answers inward" link never dead-ends.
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
               when d.dc_type = 'outward_customer' then i.declared_qty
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
      and ref.deleted_at is null
    join lines l on l.dc_id = d.id
    left join app_private.dc_job_status_by_document(p_org) j on j.dc_id = d.id
    where (p_job_status is null or j.job_status = p_job_status)
    order by d.dc_date desc, d.created_at desc;
end;
$$;

revoke all on function public.dc_register(uuid, text, date, date, text, text) from public, anonymous;
grant execute on function public.dc_register(uuid, text, date, date, text, text) to authenticated;

commit;
