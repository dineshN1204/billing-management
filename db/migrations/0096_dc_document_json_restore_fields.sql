-- 0096: restore customer_dc_numbers and source_inward fields to dc_document_json
--
-- Migration 0075 replaced app_private.dc_document_json and dropped:
--   * customer_dc_numbers (the list of customer DC numbers a document touches);
--   * source_inward_dc_id, source_inward_dc_number, source_inward_line_no,
--     source_inward_customer_dc_number, source_inward_accepted_qty,
--     source_available_qty on each item.
--
-- These are needed by the frontend (DcDetail, DcForm, reports) and by tests.
--
-- What this changes:
--   * Re-creates dc_document_json with customer_dc_numbers and the full
--     source_inward enrichment on items, while keeping 0075's addition of
--     machining_results with created_at.
--   * Same signature, same security definer, same search_path, same grants.
--
-- Forward-only. Replacing the function body does not touch any table, column or
-- constraint and does not rewrite existing rows.

begin;

create or replace function app_private.dc_document_json(p_dc_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'document', to_jsonb(d) - 'created_at' - 'updated_at',
    -- Every customer DC number this document touches: the ones written on its
    -- own lines (an inward challan) and the ones behind the lines it drew from
    -- (an outward challan). One inward can reference several of the customer's
    -- challans, and one outward can be fed by several of ours, so this is
    -- always a list.
    'customer_dc_numbers', coalesce((
      select jsonb_agg(n.dc order by n.dc)
      from (
        select distinct customer_dc_number as dc
        from (
          select i.customer_dc_number
          from public.dc_items i
          where i.organization_id = d.organization_id
            and i.dc_id = d.id
            and i.customer_dc_number is not null
          union
          select s.customer_dc_number
          from public.dc_items oi
          join public.dc_items s
            on s.organization_id = oi.organization_id and s.id = oi.source_inward_item_id
          where oi.organization_id = d.organization_id
            and oi.dc_id = d.id
            and s.customer_dc_number is not null
        ) nums
      ) n
    ), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(
        to_jsonb(i) - 'created_at' - 'updated_at'
        || jsonb_build_object(
             'source_inward_dc_id', src_d.id,
             'source_inward_dc_number', src_d.dc_number,
             'source_inward_line_no', src_i.line_no,
             'source_inward_customer_dc_number', src_i.customer_dc_number,
             'source_inward_accepted_qty', src_i.accepted_qty,
             'source_available_qty', app_private.dc_inward_line_available(d.organization_id, src_i.id)
           )
        order by i.line_no)
      from public.dc_items i
      left join public.dc_items src_i
        on src_i.organization_id = i.organization_id and src_i.id = i.source_inward_item_id
      left join public.dc_documents src_d
        on src_d.organization_id = src_i.organization_id and src_d.id = src_i.dc_id
      where i.organization_id = d.organization_id and i.dc_id = d.id
    ), '[]'::jsonb),
    'movements', coalesce((
      select jsonb_agg(to_jsonb(m) - 'created_at' order by m.moved_at)
      from public.dc_movements m
      where m.organization_id = d.organization_id and m.dc_id = d.id
    ), '[]'::jsonb),
    'inspections', coalesce((
      select jsonb_agg(to_jsonb(s) - 'created_at' order by s.inspected_at)
      from public.dc_inspections s
      where s.organization_id = d.organization_id and s.dc_id = d.id
    ), '[]'::jsonb),
    'machining_results', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.operation_date, r.created_at)
      from public.dc_machining_results r
      where r.organization_id = d.organization_id and r.source_dc_id = d.id
    ), '[]'::jsonb),
    'rejections', coalesce((
      select jsonb_agg(to_jsonb(x) - 'created_at' - 'updated_at' order by x.rejection_date, x.created_at)
      from public.dc_rejections x
      where x.organization_id = d.organization_id and x.dc_id = d.id
    ), '[]'::jsonb)
  )
  from public.dc_documents d
  where d.id = p_dc_id;
$$;

revoke all on function app_private.dc_document_json(uuid) from public, anonymous, authenticated;
grant execute on function app_private.dc_document_json(uuid) to authenticated;

commit;
