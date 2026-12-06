-- 0066: challan numbers can be typed on creation
--
-- Previously the DC number was invisible on the form and always assigned by the
-- database at save: an inward challan took the next sequential number
-- (dc_reserve_number), and an outward challan answering an inward one took the
-- mirrored serial (dc_reserve_outward_number). Operators need to record the
-- numbers of older challans from their previous manual system, so the form now
-- offers the next number and lets them type over it — the same pattern the bill
-- form already uses (peek via bill_peek_number, reserve via bill_reserve_number).
--
-- What this changes:
--   1. public.dc_next_number peeks the number a NEW document would get without
--      consuming it (like public.next_bill_number). Mirrored outward numbers are
--      peeked too, so the form can show the serial the outward challan will
--      share with the inward one.
--   2. app_private.dc_save_document accepts a typed dc_number on create. It is
--      checked for length and for uniqueness within the organization, type and
--      number; a series-form number must belong to the document's financial year
--      and must not collide with the serial of a bill; and the sequence is
--      advanced past a typed series-form number so automatic numbering never
--      issues it again. A non-series number (e.g. INV-99) is stored as typed and
--      leaves the sequence alone.
--   3. The mirrored outward path stays authoritative when a reference exists: a
--      typed number may only equal the mirrored one. The number is a promise
--      (migration 0035), not a choice.
--
-- Existing documents are untouched — a number, once saved, never changes.

begin;

-- ---------------------------------------------------------------------------
-- 1. The peek: the number a new document would get, without taking it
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

-- The public peek. A read: it does not take the number, so a form that is
-- opened and closed leaves no gap in the series. The number the challan is
-- actually saved with is the one the save RPC chooses, which is authoritative —
-- the number shown here may have been taken by somebody else in the meantime.
create or replace function public.dc_next_number(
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
begin
  if auth.uid() is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'you are not a member of this workspace');
  end if;

  if p_date is null then
    perform app_private.raise_validation('p_date', 'is required');
  end if;

  return app_private.dc_peek_number(p_org, p_dc_type, p_date, p_reference_inward_dc_id);
end;
$$;

revoke all on function public.dc_next_number(uuid, text, date, uuid) from public, anonymous;
grant execute on function public.dc_next_number(uuid, text, date, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The save path, taught about a typed number
-- ---------------------------------------------------------------------------
--
-- The body below is the function from 0035 (with the number-section wording of
-- 0039/0065), unchanged except in the number branch, marked below. Everything
-- else — the receipt lifecycle, the party snapshot, the reference checks, the
-- line validation, the audit row — is carried over exactly.

create or replace function app_private.dc_save_document(
  p_org uuid,
  p_uid uuid,
  p_payload jsonb,
  p_dc_type text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_dc_id uuid := app_private.parse_uuid(p_payload -> 'dc_id', 'dc_id', false);
  v_is_create boolean := (v_dc_id is null);
  v_existing public.dc_documents;
  v_party jsonb;
  v_date date;
  v_fy text;
  v_number text;
  v_status text;
  v_finalize boolean := coalesce((p_payload ->> 'finalize')::boolean, false);
  v_items jsonb;
  v_elem jsonb;
  v_ord integer := 0;
  v_part text;
  v_source text;
  v_prev jsonb;
  v_result jsonb;
  v_expected_version integer;
  v_party_id uuid;
  v_source_item uuid;
  v_reference_inward uuid;
  v_reference_party uuid;
  -- The number the operator typed on the form, if any. Empty means "the
  -- database picks the next free one".
  v_requested text;
  v_leading bigint;
begin
  perform app_private.dc_require_movement_write(p_org);

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    perform app_private.raise_validation('payload', 'must be a JSON object');
  end if;

  v_date := app_private.parse_date(p_payload -> 'dc_date', 'dc_date', true);
  v_fy := app_private.dc_financial_year(v_date);
  v_requested := btrim(coalesce(p_payload ->> 'dc_number', ''));
  v_expected_version := app_private.parse_numeric(p_payload -> 'expected_version', 'expected_version', false, 0, 1, 2147483647)::integer;
  v_party_id := app_private.parse_uuid(p_payload -> 'party_id', 'party_id', true);
  v_party := app_private.dc_party_snapshot(p_org, v_party_id);

  if not v_is_create then
    select * into v_existing
    from public.dc_documents d
    where d.organization_id = p_org and d.id = v_dc_id and d.deleted_at is null
    for update;

    if not found then
      perform app_private.raise_error('PT404', 'NOT_FOUND', 'delivery challan not found');
    end if;
    if v_existing.dc_type <> p_dc_type then
      perform app_private.raise_validation('dc_type', 'does not match the document being edited');
    end if;
    if v_existing.status = 'cancelled' then
      perform app_private.raise_error('PT409', 'DOCUMENT_CANCELLED', 'a cancelled challan cannot be edited');
    end if;
    if v_finalize and v_existing.status <> 'draft' then
      perform app_private.raise_error('PT409', 'ALREADY_FINALIZED', 'this challan is already finalized');
    end if;
    if v_expected_version is not null and v_expected_version <> v_existing.version then
      perform app_private.raise_error('PT409', 'VERSION_CONFLICT', 'this challan changed elsewhere; reload it before saving');
    end if;
    v_prev := to_jsonb(v_existing);
    v_number := v_existing.dc_number;
  else
    perform app_private.dc_seed_options(p_org);
  end if;

  -- The reference. A create takes it from the payload; an update takes it from
  -- the payload when it is mentioned and otherwise keeps what is stored, so
  -- editing an outward challan cannot quietly detach it from the inward one it
  -- answers.
  if v_is_create or p_payload ? 'reference_inward_dc_id' then
    v_reference_inward := app_private.parse_uuid(
      p_payload -> 'reference_inward_dc_id', 'reference_inward_dc_id', false
    );
  else
    v_reference_inward := v_existing.reference_inward_dc_id;
  end if;

  -- The reference has to name an inward challan of the same customer.
  if v_reference_inward is not null then
    select d.party_id into v_reference_party
    from public.dc_documents d
    where d.organization_id = p_org
      and d.id = v_reference_inward
      and d.dc_type = 'inward'
      and d.deleted_at is null;

    if v_reference_party is null then
      perform app_private.raise_validation(
        'reference_inward_dc_id',
        'is not an inward challan in this workspace'
      );
    end if;

    if v_reference_party <> v_party_id then
      perform app_private.raise_validation(
        'reference_inward_dc_id',
        'belongs to a different customer'
      );
    end if;
  end if;

  -- (c) The number. Only on create: a number, once issued, is never changed.
  if v_is_create then
    if p_dc_type = 'outward_customer' and v_reference_inward is not null then
      -- The mirrored number is the promise the reference makes (migration
      -- 0035). A typed number may only agree with it; the client never sends
      -- one here, but a crafted request is refused rather than silently
      -- renumbered.
      v_number := app_private.dc_reserve_outward_number(p_org, v_reference_inward, v_date);
      if v_requested <> '' and lower(btrim(v_requested)) <> lower(btrim(v_number)) then
        perform app_private.raise_validation(
          'dc_number',
          'must be the number of the inward challan it answers'
        );
      end if;
    elsif v_requested <> '' then
      if char_length(v_requested) > 64 then
        perform app_private.raise_validation('dc_number', 'must be 64 characters or fewer');
      end if;

      if exists (
        select 1
        from public.dc_documents d
        where d.organization_id = p_org
          and d.dc_type = p_dc_type
          and d.dc_number_normalized = lower(btrim(v_requested))
          and d.deleted_at is null
      ) then
        perform app_private.raise_validation('dc_number', 'is already used by another challan');
      end if;

      -- A number of ours: it must belong to this financial year, must not take
      -- a serial a bill holds, and the counter moves past it so the next
      -- automatic number cannot land on it.
      if app_private.number_serial(v_requested) is not null then
        if app_private.number_financial_year(v_requested) <> v_fy then
          perform app_private.raise_validation(
            'dc_number',
            format('must be in the financial year %s', v_fy)
          );
        end if;
        if app_private.bill_serial_taken(p_org, v_fy, app_private.number_serial(v_requested)) then
          perform app_private.raise_validation('dc_number', 'is the number of a bill');
        end if;
        v_leading := app_private.serial_value(app_private.number_serial(v_requested))::bigint;
        insert into public.dc_number_sequences (organization_id, dc_type, financial_year, next_value)
        values (p_org, p_dc_type, v_fy, v_leading + 1)
        on conflict (organization_id, dc_type, financial_year)
          do update set next_value = greatest(public.dc_number_sequences.next_value, v_leading + 1), updated_at = now();
      end if;

      v_number := v_requested;
    else
      v_number := app_private.dc_reserve_number(p_org, p_dc_type, v_date);
    end if;
  end if;

  v_status := case when v_finalize then 'issued' else 'draft' end;

  insert into public.dc_documents (
    id, organization_id, dc_type, dc_number, dc_date, financial_year, status,
    party_id, party_type, party_name, party_gstin, party_phone, party_email,
    party_address, party_state_code, party_pincode, party_contact_person, party_ship_to,
    receipt_type, movement_type, delivery_purpose, purpose,
    external_dc_number, external_dc_date, external_notes,
    purchase_order_no, job_work_order_id, production_order_id, reference_inward_dc_id,
    customer_order_reference, delivery_schedule_reference,
    mode_of_transport, transporter_name, transporter_gstin, vehicle_number,
    driver_name, driver_contact, lr_number, docket_number, eway_bill_number,
    package_count, package_type, gross_weight, net_weight,
    dispatch_at, expected_arrival_at, actual_arrival_at, expected_return_at, actual_delivery_at,
    receipt_date, receipt_time,
    received_by, prepared_by, authorized_by, receiver_name, proof_of_delivery_ref,
    unloading_remarks, dispatch_remarks, remarks, internal_remarks,
    finalized_at, finalized_by, version, created_by, updated_by
  ) values (
    coalesce(v_dc_id, gen_random_uuid()),
    p_org, p_dc_type, v_number, v_date, app_private.dc_financial_year(v_date), v_status,
    v_party_id,
    coalesce(app_private.parse_enum(v_party -> 'party_type', 'party_type',
      array['customer', 'supplier', 'vendor', 'other'], null), 'customer'),
    coalesce(app_private.parse_text(v_party -> 'name', 'party_name', true, 200), '—'),
    nullif(upper(regexp_replace(coalesce(v_party ->> 'gstin', ''), '\s+', '', 'g')), ''),
    app_private.parse_text(v_party -> 'phone', 'party_phone', false, 32),
    app_private.parse_text(v_party -> 'email', 'party_email', false, 254),
    app_private.parse_text(v_party -> 'party_address', 'party_address', false, 500),
    app_private.parse_text(v_party -> 'state_code', 'party_state_code', false, 2),
    app_private.parse_text(v_party -> 'pincode', 'party_pincode', false, 6),
    app_private.parse_text(p_payload -> 'party_contact_person', 'party_contact_person', false, 120),
    app_private.parse_text(p_payload -> 'party_ship_to', 'party_ship_to', false, 500),

    app_private.parse_enum(p_payload -> 'receipt_type', 'receipt_type',
      array['raw_material', 'customer_owned', 'semi_finished', 'inspection_rework', 'return_from_processing', 'other'], null),
    app_private.parse_enum(p_payload -> 'movement_type', 'movement_type',
      array['subcontracting', 'inter_company', 'return_to_supplier', 'testing', 'inspection', 'other'], null),
    app_private.parse_enum(p_payload -> 'delivery_purpose', 'delivery_purpose',
      array['finished_goods', 'partially_processed', 'sample', 'customer_inspection', 'replacement', 'rework', 'other'], null),
    app_private.parse_text(p_payload -> 'purpose', 'purpose', false, 500),

    app_private.parse_text(p_payload -> 'external_dc_number', 'external_dc_number', false, 64),
    app_private.parse_date(p_payload -> 'external_dc_date', 'external_dc_date', false),
    app_private.parse_text(p_payload -> 'external_notes', 'external_notes', false, 2000),

    app_private.parse_text(p_payload -> 'purchase_order_no', 'purchase_order_no', false, 64),
    app_private.parse_uuid(p_payload -> 'job_work_order_id', 'job_work_order_id', false),
    app_private.parse_uuid(p_payload -> 'production_order_id', 'production_order_id', false),
    v_reference_inward,
    app_private.parse_text(p_payload -> 'customer_order_reference', 'customer_order_reference', false, 64),
    app_private.parse_text(p_payload -> 'delivery_schedule_reference', 'delivery_schedule_reference', false, 64),

    app_private.parse_text(p_payload -> 'mode_of_transport', 'mode_of_transport', false, 64),
    app_private.parse_text(p_payload -> 'transporter_name', 'transporter_name', false, 120),
    nullif(upper(regexp_replace(coalesce(p_payload ->> 'transporter_gstin', ''), '\s+', '', 'g')), ''),
    app_private.parse_text(p_payload -> 'vehicle_number', 'vehicle_number', false, 32),
    app_private.parse_text(p_payload -> 'driver_name', 'driver_name', false, 120),
    app_private.parse_text(p_payload -> 'driver_contact', 'driver_contact', false, 32),
    app_private.parse_text(p_payload -> 'lr_number', 'lr_number', false, 64),
    app_private.parse_text(p_payload -> 'docket_number', 'docket_number', false, 64),
    app_private.parse_text(p_payload -> 'eway_bill_number', 'eway_bill_number', false, 64),

    app_private.parse_numeric(p_payload -> 'package_count', 'package_count', false, 3, 0, 99999999),
    app_private.parse_text(p_payload -> 'package_type', 'package_type', false, 64),
    app_private.parse_numeric(p_payload -> 'gross_weight', 'gross_weight', false, 3, 0, 99999999),
    app_private.parse_numeric(p_payload -> 'net_weight', 'net_weight', false, 3, 0, 99999999),

    app_private.parse_timestamp(p_payload -> 'dispatch_at', 'dispatch_at'),
    app_private.parse_timestamp(p_payload -> 'expected_arrival_at', 'expected_arrival_at'),
    app_private.parse_timestamp(p_payload -> 'actual_arrival_at', 'actual_arrival_at'),
    app_private.parse_timestamp(p_payload -> 'expected_return_at', 'expected_return_at'),
    app_private.parse_timestamp(p_payload -> 'actual_delivery_at', 'actual_delivery_at'),
    app_private.parse_date(p_payload -> 'receipt_date', 'receipt_date', false),
    nullif(btrim(p_payload ->> 'receipt_time'), '')::time,

    app_private.parse_text(p_payload -> 'received_by', 'received_by', false, 120),
    app_private.parse_text(p_payload -> 'prepared_by', 'prepared_by', false, 120),
    app_private.parse_text(p_payload -> 'authorized_by', 'authorized_by', false, 120),
    app_private.parse_text(p_payload -> 'receiver_name', 'receiver_name', false, 120),
    app_private.parse_text(p_payload -> 'proof_of_delivery_ref', 'proof_of_delivery_ref', false, 120),
    app_private.parse_text(p_payload -> 'unloading_remarks', 'unloading_remarks', false, 2000),
    app_private.parse_text(p_payload -> 'dispatch_remarks', 'dispatch_remarks', false, 2000),
    app_private.parse_text(p_payload -> 'remarks', 'remarks', false, 5000),
    app_private.parse_text(p_payload -> 'internal_remarks', 'internal_remarks', false, 5000),

    case when v_finalize then now() end,
    case when v_finalize then p_uid end,
    case when v_finalize then 1 else 1 end,
    case when v_is_create then p_uid else null end,
    p_uid
  )
  on conflict (organization_id, id) do update set
    dc_date = excluded.dc_date,
    financial_year = excluded.financial_year,
    status = excluded.status,
    party_id = excluded.party_id,
    party_type = excluded.party_type,
    party_name = excluded.party_name,
    party_gstin = excluded.party_gstin,
    party_phone = excluded.party_phone,
    party_email = excluded.party_email,
    party_address = excluded.party_address,
    party_state_code = excluded.party_state_code,
    party_pincode = excluded.party_pincode,
    party_contact_person = excluded.party_contact_person,
    party_ship_to = excluded.party_ship_to,
    receipt_type = excluded.receipt_type,
    movement_type = excluded.movement_type,
    delivery_purpose = excluded.delivery_purpose,
    purpose = excluded.purpose,
    external_dc_number = excluded.external_dc_number,
    external_dc_date = excluded.external_dc_date,
    external_notes = excluded.external_notes,
    purchase_order_no = excluded.purchase_order_no,
    job_work_order_id = excluded.job_work_order_id,
    production_order_id = excluded.production_order_id,
    reference_inward_dc_id = excluded.reference_inward_dc_id,
    customer_order_reference = excluded.customer_order_reference,
    delivery_schedule_reference = excluded.delivery_schedule_reference,
    mode_of_transport = excluded.mode_of_transport,
    transporter_name = excluded.transporter_name,
    transporter_gstin = excluded.transporter_gstin,
    vehicle_number = excluded.vehicle_number,
    driver_name = excluded.driver_name,
    driver_contact = excluded.driver_contact,
    lr_number = excluded.lr_number,
    docket_number = excluded.docket_number,
    eway_bill_number = excluded.eway_bill_number,
    package_count = excluded.package_count,
    package_type = excluded.package_type,
    gross_weight = excluded.gross_weight,
    net_weight = excluded.net_weight,
    dispatch_at = excluded.dispatch_at,
    expected_arrival_at = excluded.expected_arrival_at,
    actual_arrival_at = excluded.actual_arrival_at,
    expected_return_at = excluded.expected_return_at,
    actual_delivery_at = excluded.actual_delivery_at,
    receipt_date = excluded.receipt_date,
    receipt_time = excluded.receipt_time,
    received_by = excluded.received_by,
    prepared_by = excluded.prepared_by,
    authorized_by = excluded.authorized_by,
    receiver_name = excluded.receiver_name,
    proof_of_delivery_ref = excluded.proof_of_delivery_ref,
    unloading_remarks = excluded.unloading_remarks,
    dispatch_remarks = excluded.dispatch_remarks,
    remarks = excluded.remarks,
    internal_remarks = excluded.internal_remarks,
    finalized_at = excluded.finalized_at,
    finalized_by = excluded.finalized_by,
    version = public.dc_documents.version + 1,
    updated_by = p_uid
  returning id into v_dc_id;

  v_items := p_payload -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    perform app_private.raise_validation('items', 'must contain at least one line item');
  end if;

  delete from public.dc_items where organization_id = p_org and dc_id = v_dc_id;

  for v_elem in select value from jsonb_array_elements(v_items) loop
    v_ord := v_ord + 1;
    v_part := app_private.parse_text(v_elem -> 'part_number', 'part_number', true, 64);
    v_source := app_private.parse_enum(v_elem -> 'supply_source', 'supply_source',
      array['customer_material', 'finished_stock', 'other'], null);

    if v_source is null then
      v_source := case when p_dc_type = 'outward_customer' then 'finished_stock' else 'customer_material' end;
    end if;

    v_source_item := app_private.dc_require_inward_source(
      p_org, v_party_id,
      app_private.parse_uuid(v_elem -> 'source_inward_item_id', 'source_inward_item_id', false),
      v_part
    );

    -- A challan that names the inward it answers may only draw from that
    -- inward. The number says the whole challan answers one inward challan, so
    -- a line drawn from somewhere else would make the number a lie.
    if v_reference_inward is not null and v_source_item is not null then
      if not exists (
        select 1
        from public.dc_items si
        where si.organization_id = p_org
          and si.id = v_source_item
          and si.dc_id = v_reference_inward
      ) then
        perform app_private.raise_validation(
          'source_inward_item_id',
          'must belong to the inward challan named as the reference'
        );
      end if;
    end if;

    insert into public.dc_items (
      organization_id, dc_id, line_no, product_id, part_number, customer_part_number,
      customer_dc_number, description, drawing_number, drawing_revision, batch_lot_no,
      heat_no, material_grade, unit, supply_source, declared_qty, received_qty,
      processing_operation, ordered_qty, source_inward_item_id, material_owner_id,
      production_order_id, storage_location, item_remarks, rejected_qty, rejection_reason
    ) values (
      p_org, v_dc_id, v_ord,
      app_private.parse_uuid(v_elem -> 'product_id', 'product_id', false),
      v_part,
      app_private.parse_text(v_elem -> 'customer_part_number', 'customer_part_number', false, 64),
      app_private.parse_text(v_elem -> 'customer_dc_number', 'customer_dc_number', false, 64),
      app_private.parse_text(v_elem -> 'description', 'description', false, 500),
      app_private.parse_text(v_elem -> 'drawing_number', 'drawing_number', false, 64),
      app_private.parse_text(v_elem -> 'drawing_revision', 'drawing_revision', false, 32),
      app_private.parse_text(v_elem -> 'batch_lot_no', 'batch_lot_no', false, 64),
      app_private.parse_text(v_elem -> 'heat_no', 'heat_no', false, 64),
      app_private.parse_text(v_elem -> 'material_grade', 'material_grade', false, 64),
      coalesce(app_private.parse_text(v_elem -> 'unit', 'unit', true, 32), 'NOS'),
      v_source,
      app_private.parse_numeric(v_elem -> 'declared_qty', 'declared_qty', false, 3, 0, 99999999),
      app_private.parse_numeric(v_elem -> 'declared_qty', 'declared_qty', false, 3, 0, 99999999),
      app_private.parse_text(v_elem -> 'processing_operation', 'processing_operation', false, 120),
      app_private.parse_numeric(v_elem -> 'ordered_qty', 'ordered_qty', false, 3, 0, 99999999),
      v_source_item,
      app_private.parse_uuid(v_elem -> 'material_owner_id', 'material_owner_id', false),
      app_private.parse_uuid(v_elem -> 'production_order_id', 'production_order_id', false),
      app_private.parse_text(v_elem -> 'storage_location', 'storage_location', false, 120),
      app_private.parse_text(v_elem -> 'item_remarks', 'item_remarks', false, 500),
      app_private.parse_numeric(v_elem -> 'rejected_qty', 'rejected_qty', false, 3, 0, 99999999),
      app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 200)
    );
  end loop;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, old_data, new_data, metadata)
  values (
    p_org, p_uid, case when v_is_create then 'CREATE' else 'UPDATE' end, 'dc_documents', v_dc_id,
    v_prev,
    (select to_jsonb(d) from public.dc_documents d where d.id = v_dc_id),
    jsonb_build_object('dc_type', p_dc_type, 'finalized', v_finalize)
  );

  v_result := app_private.dc_document_json(v_dc_id);
  return v_result;
end;
$$;

revoke all on function app_private.dc_save_document(uuid, uuid, jsonb, text)
  from public, anonymous, authenticated;

commit;
