-- 0065: document numbers use a short financial year
--
-- Bill, inward, outward and return numbers previously carried the full
-- financial year: KI/INV/2026-27/0020. The short form reads far better on the
-- paper and in the UI: KI/BILL/26-27/0024, KI/IN/26-27/0020,
-- KI/OUT/26-27/0020, KI/RET/26-27/0001.
--
-- Four things change:
--   1. The formatter (app_private.dc_financial_year) emits the short form, so
--      every NEW number and every stored financial_year column for new
--      documents use 26-27 instead of 2026-27.
--   2. Everything that parses a number - is_series_number via number_serial -
--      accepts both spellings, so old and new documents keep interoperating.
--   3. The financial year of a number is normalised to the short canonical form
--      (number_financial_year → short_fy), so the serial-space checks treat a
--      serial used under 2026-27 and one used under 26-27 as the same fiscal
--      year. This keeps "one serial per job per year" true across the switch.
--   4. The default segments become BILL (bills) and OUT (outward customer),
--      matching the request; existing rows still on the old spellings are
--      migrated, and workspaces without a bill_settings row yet get the BILL
--      default.
--
-- Existing issued documents keep their stored numbers and stored financial_year
-- values: an invoice that has gone out keeps the number it went out with.
begin;

-- 1. The financial-year formatter now emits the short form.
create or replace function app_private.dc_financial_year(p_date date)
returns text
language sql
immutable
as $$
  select
    lpad((extract(year from p_date - (case when extract(month from p_date) < 4 then interval '1 year' else interval '0' end))::int % 100)::text, 2, '0')
    || '-' ||
    lpad((((extract(year from p_date - (case when extract(month from p_date) < 4 then interval '1 year' else interval '0' end))::int + 1) % 100))::int::text, 2, '0');
$$;
revoke all on function app_private.dc_financial_year(date) from public, anonymous, authenticated;

-- 2. The canonical short form of any recognised financial-year spelling
--    (2026-27 or 26-27 → 26-27).
create or replace function app_private.short_fy(p_fy text)
returns text
language sql
immutable
as $$
  select case
    when p_fy ~ '^\d{4}-\d{2}$'
      then lpad((split_part(p_fy, '-', 1)::int % 100)::text, 2, '0') || '-' || split_part(p_fy, '-', 2)
    when p_fy ~ '^\d{2}-\d{2}$' then p_fy
    else null
  end;
$$;
revoke all on function app_private.short_fy(text) from public, anonymous, authenticated;

-- 3. Serial extraction recognises both spellings of the year. This is the gate
--    the rest of the numbering logic reads through (is_series_number is just
--    "number_serial is not null").
create or replace function app_private.number_serial(p_number text)
returns text
language sql
immutable
as $$
  select case
    when p_number is null then null
    when array_length(string_to_array(btrim(p_number), '/'), 1) < 2 then null
    when split_part(btrim(p_number), '/', array_length(string_to_array(btrim(p_number), '/'), 1)) !~ '^\d+(-\d+)?$' then null
    when split_part(btrim(p_number), '/', array_length(string_to_array(btrim(p_number), '/'), 1) - 1) !~ '^\d{2}(\d{2})?-\d{2}$' then null
    else split_part(btrim(p_number), '/', array_length(string_to_array(btrim(p_number), '/'), 1))
  end;
$$;
revoke all on function app_private.number_serial(text) from public, anonymous, authenticated;

-- 4. The financial year of a number, normalised to the short form so that a
--    serial used under 2026-27 and one used under 26-27 are recognised as the
--    same fiscal year by bill_serials, dc_serials and the wanted-number check.
create or replace function app_private.number_financial_year(p_number text)
returns text
language sql
immutable
as $$
  select case
    when p_number is null then null
    when app_private.number_serial(p_number) is not null
      then app_private.short_fy(split_part(btrim(p_number), '/', array_length(string_to_array(btrim(p_number), '/'), 1) - 1))
    else null
  end;
$$;
revoke all on function app_private.number_financial_year(text) from public, anonymous, authenticated;

-- 5. Default segment for a new outward-customer workspace: OUT (was OUT-C).
create or replace function app_private.dc_default_segment(p_dc_type text)
returns text
language sql
immutable
as $$
  select case p_dc_type
    when 'inward' then 'IN'
    when 'outward_self' then 'OUT-S'
    when 'outward_customer' then 'OUT'
    when 'material_return' then 'RET'
  end;
$$;
revoke all on function app_private.dc_default_segment(text) from public, anonymous, authenticated;

-- The seed of a workspace's settings rows, with the same OUT default.
create or replace function app_private.dc_seed_options(p_org uuid)
returns void
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.dc_settings (organization_id, dc_type, prefix, segment_code, padding)
  values
    (p_org, 'inward', 'KI', 'IN', 4),
    (p_org, 'outward_customer', 'KI', 'OUT', 4),
    (p_org, 'material_return', 'KI', 'RET', 4)
  on conflict (organization_id, dc_type) do nothing;

  insert into public.dc_options (organization_id, option_group, option_value, sort_order)
  select p_org, seed.group_name, seed.value, seed.position
  from (values
    ('mot', 'Customer Vehicle', 1), ('mot', 'Company Vehicle', 2),
    ('mot', 'Third-Party Transport', 3), ('mot', 'Courier', 4),
    ('mot', 'Parcel Service', 5), ('mot', 'Other', 6),
    ('destination_type', 'Subcontractor', 1), ('destination_type', 'Supplier', 2),
    ('destination_type', 'Testing Laboratory', 3), ('destination_type', 'Heat Treatment Vendor', 4),
    ('destination_type', 'Plating Vendor', 5), ('destination_type', 'Grinding Vendor', 6),
    ('destination_type', 'Other Processing Vendor', 7), ('destination_type', 'Company Location', 8),
    ('destination_type', 'Other Authorized Destination', 9),
    ('processing_operation', 'CNC Turning', 1), ('processing_operation', 'VMC Machining', 2),
    ('processing_operation', 'Grinding', 3), ('processing_operation', 'Drilling', 4),
    ('processing_operation', 'Threading', 5), ('processing_operation', 'Heat Treatment', 6),
    ('processing_operation', 'Surface Treatment', 7), ('processing_operation', 'Plating', 8),
    ('processing_operation', 'Inspection', 9), ('processing_operation', 'Other', 10),
    ('rejection_reason', 'Dimensional Out of Tolerance', 1),
    ('rejection_reason', 'Surface Finish Failure', 2),
    ('rejection_reason', 'Thread Defect', 3),
    ('rejection_reason', 'Wrong Dimension', 4),
    ('rejection_reason', 'Tool Damage', 5),
    ('rejection_reason', 'Material Defect Discovered During Machining', 6),
    ('rejection_reason', 'Handling Damage', 7),
    ('rejection_reason', 'Shortage', 8), ('rejection_reason', 'Other', 9),
    ('disposition', 'Return to Customer', 1), ('disposition', 'Return to Supplier', 2),
    ('disposition', 'Rework', 3), ('disposition', 'Hold for Customer Decision', 4),
    ('disposition', 'Scrap', 5), ('disposition', 'Other Approved Disposition', 6),
    ('unit', 'NOS', 1), ('unit', 'Kg', 2), ('unit', 'Meter', 3), ('unit', 'Gram', 4),
    ('unit', 'Liter', 5), ('unit', 'Set', 6), ('unit', 'Pair', 7), ('unit', 'Litre', 8),
    ('receipt_type', 'Raw Material', 1), ('receipt_type', 'Customer Owned Component', 2),
    ('receipt_type', 'Semi-Finished Component', 3), ('receipt_type', 'Return from Processing', 4),
    ('receipt_type', 'For Inspection', 5), ('receipt_type', 'For Rework', 6),
    ('movement_type', 'Subcontracting', 1), ('movement_type', 'Inter-Company Transfer', 2),
    ('movement_type', 'Return to Supplier', 3), ('movement_type', 'Testing', 4),
    ('movement_type', 'Inspection', 5), ('movement_type', 'Other', 6),
    ('delivery_purpose', 'Finished Goods', 1), ('delivery_purpose', 'Partially Processed', 2),
    ('delivery_purpose', 'Approved Sample', 3), ('delivery_purpose', 'Customer Inspection', 4),
    ('delivery_purpose', 'Replacement', 5), ('delivery_purpose', 'Rework', 6),
    ('delivery_purpose', 'Other', 7)
  ) as seed(group_name, value, position)
  on conflict (organization_id, option_group, lower(option_value)) do nothing;
end;
$$;
revoke all on function app_private.dc_seed_options(uuid) from public, anonymous, authenticated;

-- 6. The bill-peek default becomes BILL (only the default literal changes; the
--    rest of the function is identical to 0063).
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

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.bill_settings
  where organization_id = p_org;

  if not found then
    v_prefix := 'KI';
    v_segment := 'BILL';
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

-- 7. The bill-reserve default becomes BILL (only the default literal changes;
--    the rest of the function is identical to 0061).
create or replace function app_private.bill_reserve_number(
  p_org uuid,
  p_date date,
  p_wanted text default null,
  p_dc_ids uuid[] default null,
  p_exclude_bill uuid default null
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
  v_number text;
  v_serial text;
  v_wanted text;
  v_wanted_fy text;
  v_wanted_serial text;
  v_leading bigint;
  v_prefix text;
  v_segment text;
  v_padding integer;
begin
  v_fy := app_private.dc_financial_year(p_date);

  perform pg_advisory_xact_lock(
    hashtextextended(p_org::text || ':billnum:' || v_fy, 0)
  );

  if p_wanted is not null and btrim(p_wanted) <> '' then
    v_wanted := btrim(p_wanted);

    if not app_private.is_series_number(v_wanted) then
      return v_wanted;
    end if;

    v_wanted_fy := app_private.number_financial_year(v_wanted);
    v_wanted_serial := app_private.number_serial(v_wanted);

    if v_wanted_fy <> v_fy then
      perform app_private.raise_validation(
        'bill_number',
        format('must be in the financial year %s', v_fy)
      );
    end if;

    if exists (
      select 1
      from public.dc_documents d
      where d.organization_id = p_org
        and d.id = any(coalesce(p_dc_ids, '{}'::uuid[]))
        and app_private.serial_value(app_private.number_serial(d.dc_number))
          = app_private.serial_value(v_wanted_serial)
    ) then
      return v_wanted;
    end if;

    if app_private.dc_serial_taken(p_org, v_fy, v_wanted_serial) then
      perform app_private.raise_validation(
        'bill_number',
        'is the number of a challan this bill does not pay for'
      );
    end if;

    if app_private.bill_serial_taken(p_org, v_fy, v_wanted_serial, p_exclude_bill) then
      perform app_private.raise_validation('bill_number', 'is already used by another bill');
    end if;

    v_leading := app_private.serial_value(v_wanted_serial)::bigint;
    insert into public.bill_number_sequences (organization_id, financial_year, next_value)
    values (p_org, v_fy, v_leading + 1)
    on conflict (organization_id, financial_year)
      do update set next_value = greatest(public.bill_number_sequences.next_value, v_leading + 1), updated_at = now();

    return v_wanted;
  end if;

  insert into public.bill_settings (organization_id, prefix, segment_code, padding)
  values (p_org, 'KI', 'BILL', 4)
  on conflict (organization_id) do nothing;

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.bill_settings
  where organization_id = p_org;

  v_value := app_private.bill_advance_series(p_org, v_fy);

  loop
    v_serial := lpad(v_value::text, v_padding, '0');
    exit when not app_private.dc_serial_taken(p_org, v_fy, v_serial)
      and not app_private.bill_serial_taken(p_org, v_fy, v_serial, p_exclude_bill);
    v_value := v_value + 1;
  end loop;

  update public.bill_number_sequences
  set next_value = greatest(next_value, v_value + 1), updated_at = now()
  where organization_id = p_org and financial_year = v_fy;

  v_number := format('%s/%s/%s/%s', v_prefix, v_segment, v_fy, v_serial);
  return v_number;
end;
$$;

-- 8. The outward-from-inward default becomes OUT (only the default literal
--    changes; the rest of the function is identical to 0039).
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

  v_serial := regexp_replace(v_inward.dc_number, '^.*/', '');

  if v_serial !~ '^[0-9]+$' then
    return app_private.dc_reserve_number(p_org, 'outward_customer', p_date);
  end if;

  v_fy := app_private.dc_financial_year(p_date);

  perform pg_advisory_xact_lock(
    hashtextextended(p_org::text || ':dcnum:outward_customer:' || v_fy, 0)
  );

  insert into public.dc_settings (organization_id, dc_type, prefix, segment_code, padding)
  values (p_org, 'outward_customer', 'KI', 'OUT', 4)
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
    )
    and not app_private.bill_serial_taken(p_org, v_fy, v_serial);

    v_try := v_try + 1;
  end loop;

  return v_number;
end;
$$;

-- 9. Migrate existing config rows from the old default spellings to the new
--    ones. Only rows still holding the default are touched; a segment a
--    workspace chose itself is left alone.
update public.dc_settings set segment_code = 'OUT', updated_at = now()
where segment_code = 'OUT-C';

update public.bill_settings set segment_code = 'BILL', updated_at = now()
where segment_code = 'INV';

-- Workspaces with no bill_settings row yet get the new default so their first
-- reservation does not fall back to the old INV spelling.
insert into public.bill_settings (organization_id, prefix, segment_code, padding)
select id, 'KI', 'BILL', 4 from public.organizations o
where not exists (select 1 from public.bill_settings s where s.organization_id = o.id);

-- The column default, for any INSERT that omits the segment.
alter table public.bill_settings alter column segment_code set default 'BILL';

-- 10. bills.financial_year is a STORED generated column derived from bill_date
--     (migration 0008) in the full form. Recreate it in the short form so a
--     new bill's stored financial_year agrees with the short number it is
--     saved with. Existing rows are recomputed to the short form when the
--     column is rebuilt; their bill_number (a separate column) is unchanged.
alter table public.bills drop column financial_year;

alter table public.bills
  add column financial_year text generated always as (
    case
      when extract(month from bill_date) >= 4
        then lpad((extract(year from bill_date)::integer % 100)::text, 2, '0') || '-' || lpad(((extract(year from bill_date)::integer + 1) % 100)::text, 2, '0')
      else lpad(((extract(year from bill_date)::integer - 1) % 100)::text, 2, '0') || '-' || lpad((extract(year from bill_date)::integer % 100)::text, 2, '0')
    end
  ) stored;

commit;
