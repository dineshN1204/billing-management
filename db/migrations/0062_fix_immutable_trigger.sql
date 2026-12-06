-- ---------------------------------------------------------------------------
-- 0062: the immutable-column guard tolerates tables without id / created_at
--
-- app_private.enforce_immutable_columns (0002) guards id, organization_id and
-- created_at from being changed on UPDATE. It read those columns off the row
-- directly:
--
--     if new.id is distinct from old.id
--        or new.created_at is distinct from old.created_at
--        or ...
--
-- That is correct for tables that carry id and created_at, but it raises
--
--     record "new" has no field "id"
--
-- on a table that lacks either column. dc_settings (0013) is exactly that
-- table - its key is (organization_id, dc_type) and it has no id and no
-- created_at - so every attempt to save the challan numbering settings has
-- failed with this error since 0013. Migration 0061 added bill_settings with
-- the same shape, and would have hit the same wall.
--
-- The fix reads the columns through jsonb instead, where a missing key is
-- NULL rather than an error:
--
--     (to_jsonb(new) ->> 'id') is distinct from (to_jsonb(old) ->> 'id')
--
-- For a table that has the column the comparison is unchanged (a value maps to
-- the same text on both sides). For a table that lacks it, both sides are NULL
-- and the guard passes. organization_id is still always compared, so the
-- immutability guarantee - a row never moves between organizations - is
-- preserved on every table that carries it.
-- ---------------------------------------------------------------------------
begin;

create or replace function app_private.enforce_immutable_columns()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_new jsonb := to_jsonb(new);
  v_old jsonb := to_jsonb(old);
begin
  if (v_new ->> 'id') is distinct from (v_old ->> 'id')
    or (v_new ->> 'created_at') is distinct from (v_old ->> 'created_at')
    or (v_new ->> 'organization_id') is distinct from (v_old ->> 'organization_id')
  then
    raise exception using
      errcode = '42501',
      message = 'IMMUTABLE_COLUMN: id, organization_id and created_at cannot be changed';
  end if;
  return new;
end;
$$;

commit;
