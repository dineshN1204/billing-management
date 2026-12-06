-- Fix dc_update_settings: it returns a scalar subquery over every dc_settings
-- row for the organization. A function declared `returns jsonb` can only return
-- one row from a scalar subquery, but the workspace holds one row per
-- (organization_id, dc_type) — inward, outward_customer, material_return — so
-- the save always failed with "more than one row returned by a subquery used as
-- an expression". The client (dcApi.updateSettings) expects a jsonb *array* of
-- all the workspace's settings rows, so aggregate with jsonb_agg instead.
create or replace function public.dc_update_settings(payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  v_org := app_private.parse_uuid(payload -> 'organization_id', 'organization_id', true);
  if not app_private.is_org_admin(v_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'only administrators can change document numbering');
  end if;

  perform app_private.dc_seed_options(v_org);

  update public.dc_settings s
  set prefix = app_private.parse_text(payload -> 'prefix', 'prefix', true, 16),
      segment_code = upper(coalesce(app_private.parse_text(payload -> 'segment_code', 'segment_code', true, 16), s.segment_code)),
      padding = coalesce(app_private.parse_numeric(payload -> 'padding', 'padding', false, 0, 1, 10), s.padding)::integer,
      updated_by = v_uid,
      updated_at = now()
  where s.organization_id = v_org
    and s.dc_type = app_private.parse_enum(payload -> 'dc_type', 'dc_type',
      array['inward', 'outward_customer', 'material_return'], null);

  return (select coalesce(jsonb_agg(to_jsonb(x) - 'updated_at' order by x.dc_type), '[]'::jsonb)
          from public.dc_settings x
          where x.organization_id = v_org);
end;
$$;

revoke all on function public.dc_update_settings(jsonb) from public, anonymous;
grant execute on function public.dc_update_settings(jsonb) to authenticated;
