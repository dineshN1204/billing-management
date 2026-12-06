-- 0099: continuation outward DCs take the next shared number
--
-- What this changes
-- -----------------
-- An outward customer challan that answers an inward challan takes the inward's
-- serial for the *first* outward (mirror). A *continuation* outward for an
-- inward that already has one answering outward takes the next number in the
-- shared inward/outward sequence instead of `0139-2`.
--
--   inward   KI/IN/26-27/0139
--   outward 1 KI/OUT/26-27/0139   (mirror, unchanged)
--   outward 2 KI/OUT/26-27/0140   (continuation: next shared serial, was 0139-2)
--
-- Both app_private.dc_peek_number (the form preview) and
-- app_private.dc_reserve_outward_number (the save) are updated so the number
-- the form offers and the number the save uses always agree. Forward-only:
-- replacing the function bodies touches no table, column or constraint.

begin;

-- ---------------------------------------------------------------------------
-- 1. dc_peek_number: a continuation takes the shared sequence
-- ---------------------------------------------------------------------------

drop function if exists app_private.dc_peek_number(uuid, text, date, uuid);

create or replace function app_private.dc_peek_number(
  p_org uuid,
  p_dc_type text,
  p_date date,
  p_reference_inward_dc_id uuid default null
)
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
  v_number text;
  v_try integer := 1;
  v_linked_count integer;
begin
  v_fy := app_private.dc_financial_year(p_date);

  -- An outward challan answering an inward challan takes the mirrored serial
  -- for the first outward, but the next shared sequence for a continuation.
  if p_dc_type = 'outward_customer' and p_reference_inward_dc_id is not null then
    select prefix, segment_code, padding into v_prefix, v_segment, v_padding
    from public.dc_settings
    where organization_id = p_org and dc_type = 'outward_customer';

    if not found then
      v_prefix := 'KI';
      v_segment := app_private.dc_default_segment('outward_customer');
      v_padding := 4;
    end if;

    select d.dc_number into v_serial
    from public.dc_documents d
    where d.organization_id = p_org
      and d.id = p_reference_inward_dc_id
      and d.dc_type = 'inward'
      and d.deleted_at is null;

    if v_serial is null then
      perform app_private.raise_validation(
        'reference_inward_dc_id',
        'is not an inward challan in this workspace'
      );
    end if;

    -- How many non-cancelled outward challans already draw from this inward.
    select count(*) into v_linked_count
    from public.dc_items oi
    join public.dc_documents od
      on od.organization_id = oi.organization_id and od.id = oi.dc_id
    where oi.organization_id = p_org
      and oi.source_inward_item_id is not null
      and od.dc_type = 'outward_customer'
      and od.status <> 'cancelled'
      and od.deleted_at is null
      and oi.source_inward_item_id in (
        select si.id
        from public.dc_items si
        where si.dc_id = p_reference_inward_dc_id
      );

    if coalesce(v_linked_count, 0) > 0 then
      return app_private.dc_peek_number(p_org, 'outward_customer', p_date, null);
    end if;

    v_serial := regexp_replace(v_serial, '^.*/', '');

    if v_serial !~ '^[0-9]+$' then
      return app_private.dc_peek_number(p_org, 'outward_customer', p_date, null);
    end if;

    loop
      v_number := format(
        '%s/%s/%s/%s',
        v_prefix, v_segment, v_fy,
        v_serial || case when v_try = 1 then '' else '-' || v_try::text end
      );

      exit when not exists (
        select 1
        from public.dc_documents d
        where d.organization_id = p_org
          and d.dc_type = 'outward_customer'
          and d.dc_number_normalized = lower(btrim(v_number))
      )
      and not app_private.bill_serial_taken(p_org, v_fy, v_serial);

      v_try := v_try + 1;
    end loop;

    return v_number;
  end if;

  -- The ordinary sequential number. Inward and outward_customer share one
  -- serial counter, so the largest existing serial of either type is
  -- incremented. Every other type keeps its own per-type sequence.
  if p_dc_type in ('inward', 'outward_customer') then
    select prefix, segment_code, padding into v_prefix, v_segment, v_padding
    from public.dc_settings
    where organization_id = p_org and dc_type = p_dc_type;

    if not found then
      v_prefix := 'KI';
      v_segment := app_private.dc_default_segment(p_dc_type);
      v_padding := 4;
    end if;

    select coalesce(max(serial), 0) into v_value
    from (
      select (regexp_replace(d.dc_number, '^.*/', ''))::bigint as serial
      from public.dc_documents d
      where d.organization_id = p_org
        and d.dc_type in ('inward', 'outward_customer')
        and d.deleted_at is null
        and regexp_replace(d.dc_number, '^.*/', '') ~ '^[0-9]+$'
    ) s;

    v_value := v_value + 1;

    loop
      v_serial := lpad(v_value::text, v_padding, '0');
      v_number := format('%s/%s/%s/%s', v_prefix, v_segment, v_fy, v_serial);

      exit when not exists (
        select 1
        from public.dc_documents d
        where d.organization_id = p_org
          and d.dc_type = p_dc_type
          and d.dc_number_normalized = lower(btrim(v_number))
      )
      and not app_private.bill_serial_taken(p_org, v_fy, v_serial);

      v_value := v_value + 1;
    end loop;

    return v_number;
  end if;

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.dc_settings
  where organization_id = p_org and dc_type = p_dc_type;

  if not found then
    v_prefix := 'KI';
    v_segment := app_private.dc_default_segment(p_dc_type);
    v_padding := 4;
  end if;

  select next_value into v_value
  from public.dc_number_sequences
  where organization_id = p_org and dc_type = p_dc_type and financial_year = v_fy;

  if v_value is null then
    v_value := 1;
  end if;

  loop
    v_serial := lpad(v_value::text, v_padding, '0');
    v_number := format('%s/%s/%s/%s', v_prefix, v_segment, v_fy, v_serial);

    exit when not exists (
      select 1
      from public.dc_documents d
      where d.organization_id = p_org
        and d.dc_type = p_dc_type
        and d.dc_number_normalized = lower(btrim(v_number))
    )
    and not app_private.bill_serial_taken(p_org, v_fy, v_serial);

    v_value := v_value + 1;
  end loop;

  return v_number;
end;
$$;

revoke all on function app_private.dc_peek_number(uuid, text, date, uuid) from public, anonymous, authenticated;
grant execute on function app_private.dc_peek_number(uuid, text, date, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. dc_reserve_outward_number: a continuation takes the shared sequence
-- ---------------------------------------------------------------------------

drop function if exists app_private.dc_reserve_outward_number(uuid, uuid, date);

create or replace function app_private.dc_reserve_outward_number(
  p_org uuid,
  p_inward_id uuid,
  p_date date
)
returns text
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_inward public.dc_documents;
  v_fy text;
  v_serial text;
  v_prefix text;
  v_segment text;
  v_padding integer;
  v_number text;
  v_try integer := 1;
  v_linked_count integer;
begin
  select * into v_inward
  from public.dc_documents d
  where d.organization_id = p_org
    and d.id = p_inward_id
    and d.dc_type = 'inward'
    and d.deleted_at is null;

  if not found then
    perform app_private.raise_validation(
      'reference_inward_dc_id',
      'is not an inward challan in this workspace'
    );
    return null;
  end if;

  -- How many non-cancelled outward challans already draw from this inward.
  select count(*) into v_linked_count
  from public.dc_items oi
  join public.dc_documents od
    on od.organization_id = oi.organization_id and od.id = oi.dc_id
  where oi.organization_id = p_org
    and oi.source_inward_item_id is not null
    and od.dc_type = 'outward_customer'
    and od.status <> 'cancelled'
    and od.deleted_at is null
    and oi.source_inward_item_id in (
      select si.id
      from public.dc_items si
      where si.dc_id = p_inward_id
    );

  -- A continuation outward takes the next number in the shared sequence so the
  -- first outward keeps the mirrored serial and continuations never collide.
  if coalesce(v_linked_count, 0) > 0 then
    return app_private.dc_reserve_number(p_org, 'outward_customer', p_date);
  end if;

  -- The part after the last slash: 0005 out of KI/IN/2026-27/0005.
  v_serial := regexp_replace(v_inward.dc_number, '^.*/', '');

  if v_serial !~ '^[0-9]+$' then
    return app_private.dc_reserve_number(p_org, 'outward_customer', p_date);
  end if;

  v_fy := app_private.dc_financial_year(p_date);

  perform pg_advisory_xact_lock(
    hashtextextended(p_org::text || ':dcnum:outward_customer:' || v_fy, 0)
  );

  insert into public.dc_settings (organization_id, dc_type, prefix, segment_code, padding)
  values (p_org, 'outward_customer', 'KI', 'OUT-C', 4)
  on conflict (organization_id, dc_type) do nothing;

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.dc_settings
  where organization_id = p_org and dc_type = 'outward_customer';

  loop
    v_number := format(
      '%s/%s/%s/%s',
      v_prefix, v_segment, v_fy,
      v_serial || case when v_try = 1 then '' else '-' || v_try::text end
    );

    exit when not exists (
      select 1
      from public.dc_documents d
      where d.organization_id = p_org
        and d.dc_type = 'outward_customer'
        and d.dc_number_normalized = lower(btrim(v_number))
    );

    v_try := v_try + 1;
  end loop;

  return v_number;
end;
$$;

revoke all on function app_private.dc_reserve_outward_number(uuid, uuid, date) from public, anonymous, authenticated;

commit;
