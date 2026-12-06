-- ---------------------------------------------------------------------------
-- 0061 - the bill number's shape is configurable per workspace
--
-- What this changes
-- -----------------
-- 1. A new table, public.bill_settings, holds the prefix, segment and padding
--    of the bill number, one row per workspace. The default makes a number
--
--        KI/INV/2026-27/0020
--
--    prefix KI, segment INV, padding four, financial year, serial. This is the
--    mirror of the challan's numbering settings (0013, 0016): a workspace that
--    prints KI/OUT-C/2026-27/0020 on its challans now prints the matching
--    KI/INV/2026-27/0020 on the bill that pays for them.
--
-- 2. The bill number now takes its shape from that table. bill_peek_number and
--    bill_reserve_number read it (seeding the default row on first use) and
--    form the number as prefix/segment/financial-year/serial, padded to the
--    configured width - exactly as the challan numbers already do.
--
-- 3. A number whose last two segments are a financial year and a serial is one
--    of ours, whatever sits in front of them. That is the rule that lets
--    KI/INV/2026-27/0020 compete in the serial space alongside the challan
--    KI/OUT-C/2026-27/0020 and the series bill 2026-27/0020. A number that
--    holds no serial - a paper invoice number such as INV-99 - is still a
--    number from outside, taken as typed.
--
-- What is deliberately left alone
-- -------------------------------
-- - bills.bill_number stays free text. A historical bill typed in from paper
--   carries the number printed on that paper, and the database must keep
--   accepting it. The series form is a convention the application follows, not
--   a constraint on the column.
-- - No existing bill is renumbered. An invoice that has gone out keeps the
--   number it went out with.
-- - The serial space itself is untouched: the counter, the lock, and the rule
--   that a bill and a challan never share a serial in the same financial year
--   all stay as 0039 left them. Only the text the serial is wrapped in is new.
-- ---------------------------------------------------------------------------

begin;

-- ---------------------------------------------------------------------------
-- 1. The settings table
-- ---------------------------------------------------------------------------
--
-- One row per workspace. The browser has SELECT only; every change goes
-- through public.bill_update_settings, which enforces the admin role. The
-- constraints mirror dc_settings (0013): prefix and segment are 1-16
-- characters, the segment is uppercase, and the padding is 1-10 digits.

create table if not exists public.bill_settings (
  organization_id uuid not null references public.organizations (id) on delete cascade,
  prefix text not null default 'KI',
  segment_code text not null default 'INV',
  padding integer not null default 4,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (organization_id),
  constraint bill_settings_prefix_check
    check (char_length(btrim(prefix)) between 1 and 16),
  constraint bill_settings_segment_check
    check (char_length(btrim(segment_code)) between 1 and 16 and segment_code = upper(btrim(segment_code))),
  constraint bill_settings_padding_check check (padding between 1 and 10)
);

comment on table public.bill_settings is
  'The prefix, segment and padding of the bill number, per workspace. A bill number is prefix/segment/financial-year/serial, padded to this width. The browser reads this and the admin-only RPC writes it.';

revoke all on public.bill_settings from public, anonymous, authenticated;
grant select on public.bill_settings to authenticated;

drop policy if exists bill_settings_select on public.bill_settings;
create policy bill_settings_select on public.bill_settings
  for select to authenticated
  using (app_private.is_org_member(organization_id));

drop trigger if exists bill_settings_immutable on public.bill_settings;
create trigger bill_settings_immutable
  before update on public.bill_settings
  for each row execute function app_private.enforce_immutable_columns();
drop trigger if exists bill_settings_audit on public.bill_settings;
create trigger bill_settings_audit
  after insert or update or delete on public.bill_settings
  for each row execute function app_private.write_audit_row();

-- ---------------------------------------------------------------------------
-- 2. Changing the settings
-- ---------------------------------------------------------------------------
--
-- Admin-only, exactly like dc_update_settings (0016). The row is seeded with
-- the defaults before the update, so the first save never has to guess.

create or replace function public.bill_update_settings(payload jsonb)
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

  insert into public.bill_settings (organization_id, prefix, segment_code, padding, updated_by)
  values (v_org, 'KI', 'INV', 4, v_uid)
  on conflict (organization_id) do nothing;

  update public.bill_settings s
  set prefix = app_private.parse_text(payload -> 'prefix', 'prefix', true, 16),
      segment_code = upper(coalesce(app_private.parse_text(payload -> 'segment_code', 'segment_code', true, 16), s.segment_code)),
      padding = coalesce(app_private.parse_numeric(payload -> 'padding', 'padding', false, 0, 1, 10), s.padding)::integer,
      updated_by = v_uid,
      updated_at = now()
  where s.organization_id = v_org;

  return (select to_jsonb(x) - 'updated_at' from public.bill_settings x
          where x.organization_id = v_org);
end;
$$;

revoke all on function public.bill_update_settings(jsonb) from public, anonymous;
grant execute on function public.bill_update_settings(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Recognising a number of ours
-- ---------------------------------------------------------------------------
--
-- A number is one of ours when the last two segments are a financial year and
-- a serial, whatever sits in front of them:
--
--   KI/INV/2026-27/0020    yes - the new bill shape
--   KI/OUT-C/2026-27/0020  yes - a challan
--   2026-27/0020            yes - a series bill
--   KI/2026-27/0031         yes - a bill numbered the old way
--   INV-99                  no - no serial, no series
--
-- This replaces the old test, which demanded exactly two segments. That test
-- was written when the only bill shape was 2026-27/0020; now the number wears
-- the workspace's prefix and segment too, and the defining property is the
-- serial, not the segment count.

create or replace function app_private.is_series_number(p_number text)
returns boolean
language sql
immutable
as $$
  select p_number is not null and app_private.number_serial(p_number) is not null;
$$;

-- The financial year of a number is the segment before the serial. The old
-- implementation special-cased the two-segment form and read the first segment;
-- with the serial as the defining property, the segment before it is the
-- financial year in every shape.
create or replace function app_private.number_financial_year(p_number text)
returns text
language sql
immutable
as $$
  select case
    when p_number is null then null
    when app_private.number_serial(p_number) is not null
      then split_part(btrim(p_number), '/', array_length(string_to_array(btrim(p_number), '/'), 1) - 1)
    else null
  end;
$$;

-- ---------------------------------------------------------------------------
-- 4. The number the form shows
-- ---------------------------------------------------------------------------
--
-- bill_peek_number now reads the workspace's settings (seeding the default row
-- on first use) and forms the number as prefix/segment/financial-year/serial,
-- padded to the configured width.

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

  insert into public.bill_settings (organization_id, prefix, segment_code, padding)
  values (p_org, 'KI', 'INV', 4)
  on conflict (organization_id) do nothing;

  select prefix, segment_code, padding into v_prefix, v_segment, v_padding
  from public.bill_settings
  where organization_id = p_org;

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

-- ---------------------------------------------------------------------------
-- 5. The number a bill is saved with
-- ---------------------------------------------------------------------------
--
-- The automatic path takes the next free serial and wraps it in the
-- workspace's configured form, exactly as bill_peek_number does. The wanted-
-- number path is unchanged: a number of ours is checked against the financial
-- year and the serial space, a challan-owned serial is accepted, and a number
-- from outside is taken as typed.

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

  -- The lock is taken on the workspace and the financial year, and it covers
  -- both paths below. Two people saving a number of their own at the same
  -- moment must not both be told that it is free.
  perform pg_advisory_xact_lock(
    hashtextextended(p_org::text || ':billnum:' || v_fy, 0)
  );

  if p_wanted is not null and btrim(p_wanted) <> '' then
    v_wanted := btrim(p_wanted);

    -- A number from outside the series: taken as it is typed.
    if not app_private.is_series_number(v_wanted) then
      return v_wanted;
    end if;

    v_wanted_fy := app_private.number_financial_year(v_wanted);
    v_wanted_serial := app_private.number_serial(v_wanted);

    -- The financial year on the number is the bill's own, so the number and
    -- the financial year printed beside it on the invoice cannot disagree.
    if v_wanted_fy <> v_fy then
      perform app_private.raise_validation(
        'bill_number',
        format('must be in the financial year %s', v_fy)
      );
    end if;

    -- The number names a challan this bill pays for. That is a bill raised
    -- from a challan, and the bill and the challan are the same job, so the
    -- challan owns the serial and there is no separate series to take.
    --
    -- The challan is looked for by id rather than by financial year, because
    -- the number carries the bill's financial year and the challan may carry
    -- another one - a challan received in March and billed in April.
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

    -- The serial belongs to a challan this bill does not pay for. Refused: a
    -- number that names another job's challan would put two jobs under one
    -- number, and a search for the serial would answer with both.
    if app_private.dc_serial_taken(p_org, v_fy, v_wanted_serial) then
      perform app_private.raise_validation(
        'bill_number',
        'is the number of a challan this bill does not pay for'
      );
    end if;

    -- A number of our own making. Another bill cannot already hold it.
    if app_private.bill_serial_taken(p_org, v_fy, v_wanted_serial, p_exclude_bill) then
      perform app_private.raise_validation('bill_number', 'is already used by another bill');
    end if;

    -- Move the counter past it, so the next automatic number cannot land on
    -- the number that was just taken. A serial with a suffix - 0020-2 - has
    -- the same number behind it, and the counter moves past that.
    v_leading := app_private.serial_value(v_wanted_serial)::bigint;
    insert into public.bill_number_sequences (organization_id, financial_year, next_value)
    values (p_org, v_fy, v_leading + 1)
    on conflict (organization_id, financial_year)
      do update set next_value = greatest(public.bill_number_sequences.next_value, v_leading + 1), updated_at = now();

    return v_wanted;
  end if;

  -- No number wanted: take the next free one, wrapped in the workspace's
  -- configured form.
  insert into public.bill_settings (organization_id, prefix, segment_code, padding)
  values (p_org, 'KI', 'INV', 4)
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

commit;
