-- Expose created_at on machining results so the frontend can show when each
-- batch was recorded. dc_document_json previously stripped created_at from
-- machining_results; keep it now so the print/PDF can list every batch with
-- its date and time.
create or replace function app_private.dc_document_json(p_dc_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'document', to_jsonb(d) - 'created_at' - 'updated_at',
    'items', coalesce((
      select jsonb_agg(to_jsonb(i) - 'created_at' - 'updated_at' order by i.line_no)
      from public.dc_items i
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
