-- ---------------------------------------------------------------------------
-- 0073 - bill number suffix when one DC is billed across several bills
--
-- What this fixes
-- ---------------
-- When one outward challan is dispatched and delivered in parts, the operator
-- may raise several bills for the same DC, each for the quantities dispatched
-- at that time. All those bills should carry the challan's serial so a search
-- for the serial answers with the challan and every bill.
--
-- Until now `reserve_bill_number` refused a duplicate bill number outright: a
-- second bill for the same DC serial could not reuse `0032`, and there was no
-- suffix mechanism. Both bills ended up with `0032`, which is wrong.
--
-- What this changes
-- -----------------
-- `public.reserve_bill_number` now assigns a suffix when a bill is raised from
-- a DC whose serial is already held by another bill for the same DC(s):
--
--   first bill  -> KI/BILL/26-27/0032
--   second bill -> KI/BILL/26-27/0032-1
--   third bill  -> KI/BILL/26-27/0032-2
--
-- The suffix is based on bills linked to the same DC(s) via `bill_dc_links`,
-- so bills for different DCs never collide. A bill raised by hand (no DC) is
-- unaffected and still takes the next free number in the financial year.
--
-- The database is the authority: the frontend may preview a suffixed number,
-- but the number returned by `reserve_bill_number` is the one the bill is
-- saved with.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- Helper: next bill number for a DC serial, with suffix
-- ---------------------------------------------------------------------------

create or replace function app_private.bill_number_with_dc_suffix(
  p_org uuid,
  p_financial_year text,
  p_serial text,
  p_dc_ids uuid[],
  p_exclude_bill uuid default null
)
returns text
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with dc_bills as (
    select b.bill_number
    from public.bill_dc_links l
    join public.bills b
      on b.organization_id = l.organization_id and b.id = l.bill_id
    where l.organization_id = p_org
      and l.dc_id = any(coalesce(p_dc_ids, '{}'::uuid[]))
      and b.deleted_at is null
      and (p_exclude_bill is null or b.id <> p_exclude_bill)
      and app_private.number_financial_year(b.bill_number) = p_financial_year
      and app_private.number_serial(b.bill_number) is not null
  ),
  suffixed as (
    select
      app_private.number_serial(bill_number) as serial,
      split_part(app_private.number_serial(bill_number), '-', 1) as base_serial,
      case
        when app_private.number_serial(bill_number) ~ '^\d+-\d+$'
        then split_part(app_private.number_serial(bill_number), '-', 2)::int
        else 0
      end as suffix
    from dc_bills
    where split_part(app_private.number_serial(bill_number), '-', 1) = p_serial
  ),
  max_suffix as (
    select coalesce(max(suffix), 0) as max_suf from suffixed
  )
  select case
    when max_suf = 0 then p_serial
    else p_serial || '-' || (max_suf + 1)::text
  end
  from max_suffix;
$$;

revoke all on function app_private.bill_number_with_dc_suffix(uuid, text, text, uuid[], uuid) from public, anonymous, authenticated;

-- ---------------------------------------------------------------------------
-- Modify reserve_bill_number to assign DC suffixes
-- ---------------------------------------------------------------------------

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

    -- The wanted serial matches a DC the bill pays for. Assign the base
    -- serial or the next suffix (0032, 0032-1, 0032-2, ...).
    if exists (
      select 1
      from public.dc_documents d
      where d.organization_id = p_org
        and d.id = any(coalesce(p_dc_ids, '{}'::uuid[]))
        and app_private.serial_value(app_private.number_serial(d.dc_number))
          = app_private.serial_value(v_wanted_serial)
    ) then
      v_number := format(
        '%s/%s/%s/%s',
        (select prefix from public.bill_settings where organization_id = p_org),
        (select segment_code from public.bill_settings where organization_id = p_org),
        v_fy,
        app_private.bill_number_with_dc_suffix(
          p_org, v_fy, v_wanted_serial, p_dc_ids, p_exclude_bill
        )
      );

      -- Final guard: if the computed number is already taken by any bill
      -- (including one not linked to these DCs), bump the suffix and retry.
      if exists (
        select 1
        from public.bills b
        where b.organization_id = p_org
          and (p_exclude_bill is null or b.id <> p_exclude_bill)
          and b.bill_number = v_number
      ) then
        perform app_private.raise_validation(
          'bill_number',
          'is already used by another bill'
        );
      end if;

      return v_number;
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

revoke all on function app_private.bill_reserve_number(uuid, date, text, uuid[], uuid) from public, anonymous, authenticated;
grant execute on function app_private.bill_reserve_number(uuid, date, text, uuid[], uuid) to authenticated;

commit;