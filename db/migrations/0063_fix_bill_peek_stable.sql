-- ---------------------------------------------------------------------------
-- 0063: bill_peek_number must stay a pure read
--
-- Migration 0061 made bill_peek_number seed the workspace's bill_settings row
-- with an `insert ... on conflict do nothing` so that reading the configured
-- prefix/segment/padding never had to guess. But bill_peek_number is declared
-- `stable`, and PostgreSQL refuses data-modifying statements inside a
-- non-volatile function:
--
--     INSERT is not allowed in a non-volatile function
--
-- so the peek failed the moment it ran. The reserve path (bill_reserve_number)
-- is volatile and seeds the row fine; only the peek was affected.
--
-- Fix: the peek reads the shape, and when the row does not exist yet it uses
-- the defaults for the duration of the read. The row is created by the first
-- reservation or a settings save, never by the peek - so the peek stays a pure
-- read and keeps its `stable` declaration.
-- ---------------------------------------------------------------------------
begin;

create or replace function app_private.bill_peek_number(p_org uuid, p_date date)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_fy text;
  v_value bigint;
  v_serial text;
  v_prefix text;
  v_segment text;
  v_padding integer;
begin
  v_fy := app_private.dc_financial_year(p_date);

  -- The workspace's numbering shape. There is no row until the first
  -- reservation or settings save creates one, so the defaults stand in.
  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.bill_settings
  where organization_id = p_org;

  if not found then
    v_prefix := 'KI';
    v_segment := 'INV';
    v_padding := 4;
  end if;

  select next_value into v_value
  from public.bill_number_sequences
  where organization_id = p_org and financial_year = v_fy;

  if v_value is null then
    v_value := 1;
  end if;

  loop
    v_serial := lpad(v_value::text, v_padding, '0');
    exit when not app_private.dc_serial_taken(p_org, v_fy, v_serial)
      and not app_private.bill_serial_taken(p_org, v_fy, v_serial);
    v_value := v_value + 1;
  end loop;

  return format('%s/%s/%s/%s', v_prefix, v_segment, v_fy, v_serial);
end;
$$;

commit;
