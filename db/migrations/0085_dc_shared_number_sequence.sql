-- Inward and outward_customer challans now share one serial counter, so the
-- next number is the largest existing serial (of either type) plus one.
--
-- Before: KI/OUT/26-27/0127 existed, a new inward DC started at KI/IN/26-27/0001.
-- After:  a new inward or outward DC takes KI/IN/26-27/0128 or
--         KI/OUT/26-27/0128 respectively — the serial continues from whichever
--         type last used it.
--
-- material_return keeps its own sequence. The mirrored outward path
-- (dc_reserve_outward_number) is unchanged: an outward answering an inward still
-- takes the inward's serial.

-- ---------------------------------------------------------------------------
-- 1. The peek: shared serial for inward and outward_customer
-- ---------------------------------------------------------------------------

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
begin
  v_fy := app_private.dc_financial_year(p_date);

  -- An outward challan answering an inward challan takes the mirrored serial.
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

    v_serial := regexp_replace(v_serial, '^.*/', '');

    if v_serial !~ '^[0-9]+$' then
      -- Not a numbered challan: the ordinary outward sequence stands in.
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

    -- Largest numeric last segment across inward and outward_customer for this
    -- org and financial year (long or short financial year forms both match).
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

  -- The ordinary sequential number: the counter's value, advanced past any
  -- number already on a document of this type or held by a bill.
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
-- 2. The save: shared serial for inward and outward_customer
-- ---------------------------------------------------------------------------

create or replace function app_private.dc_reserve_number(
  p_org uuid,
  p_dc_type text,
  p_date date
)
returns text
language plpgsql
volatile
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
begin
  v_fy := app_private.dc_financial_year(p_date);

  -- Inward and outward_customer share one serial counter: reserve under a
  -- shared advisory lock so two concurrent saves never hand out the same
  -- serial. material_return keeps its own per-type sequence.
  if p_dc_type in ('inward', 'outward_customer') then
    select prefix, segment_code, padding into v_prefix, v_segment, v_padding
    from public.dc_settings
    where organization_id = p_org and dc_type = p_dc_type;

    if not found then
      v_prefix := 'KI';
      v_segment := app_private.dc_default_segment(p_dc_type);
      v_padding := 4;
    end if;

    perform pg_advisory_xact_lock(
      hashtextextended(p_org::text || ':dcnum:inward_outward:' || v_fy, 0)
    );

    -- Largest numeric last segment across inward and outward_customer for this
    -- org and financial year.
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

  perform pg_advisory_xact_lock(
    hashtextextended(p_org::text || ':dcnum:' || p_dc_type || ':' || v_fy, 0)
  );

  insert into public.dc_settings (organization_id, dc_type, prefix, segment_code, padding)
  values (p_org, p_dc_type, 'KI', app_private.dc_default_segment(p_dc_type), 4)
  on conflict (organization_id, dc_type) do nothing;

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.dc_settings
  where organization_id = p_org and dc_type = p_dc_type;

  loop
    insert into public.dc_number_sequences (organization_id, dc_type, financial_year, next_value)
    values (p_org, p_dc_type, v_fy, 2)
    on conflict (organization_id, dc_type, financial_year)
      do update set next_value = public.dc_number_sequences.next_value + 1, updated_at = now()
    returning next_value - 1 into v_value;

    v_serial := lpad(v_value::text, v_padding, '0');
    v_number := format('%s/%s/%s/%s', v_prefix, v_segment, v_fy, v_serial);

    exit when not exists (
      select 1
      from public.dc_documents d
      where d.organization_id = p_org
        and d.dc_type = p_dc_type
        and d.dc_number_normalized = lower(btrim(v_number))
    )
    -- (new) A bill may already hold this serial. See the note above.
    and not app_private.bill_serial_taken(p_org, v_fy, v_serial);
  end loop;

  return v_number;
end;
$$;

revoke all on function app_private.dc_reserve_number(uuid, text, date) from public, anonymous, authenticated;
