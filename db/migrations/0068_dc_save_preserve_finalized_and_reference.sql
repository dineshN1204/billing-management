-- 0068: keep a finalized challan finalized when it is edited; keep its reference
--
-- Two refinements to the 0067 edit path, found by adversarial review:
--
--   1. Status preservation. The save RPC computed `v_status` as `finalize ?
--      'issued' : 'draft'` and the upsert always wrote it. Editing an already
--      issued (finalized) challan and saving as a draft (finalize=false) —
--      the exact "edit after finalize" surface the renumber feature opens —
--      therefore silently downgraded it to draft and cleared finalized_at /
--      finalized_by. Now an edit preserves a non-draft status and the finalize
--      timestamps unless the operator explicitly finalizes a draft.
--
--   2. Reference preservation. The reference was read from the payload whenever
--      the key was present, so a crafted/accidental `reference_inward_dc_id:
--      null` on an edit detached an outward challan from the inward it answers —
--      which also disabled the mirrored-number backstop for the field. An edit
--      now keeps the stored reference unless the payload actually names a new
--      inward id; it can no longer be quietly detached through the payload.
--
-- The number logic (create typing + edit renumbering), the auth checks, RLS and
-- the SECURITY DEFINER hardening are unchanged from 0066/0067.

begin;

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
  -- The number the operator typed on the form, if any. Empty means "keep what
  -- is stored" on an edit, and "the database picks the next free one" on a
  -- create.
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

  -- The reference. A create takes it from the payload. An update keeps the
  -- stored reference unless the payload actually names a new inward id; a null
  -- or absent value cannot detach an outward challan from the inward it answers
  -- (which would also disable the mirrored-number promise).
  if v_is_create then
    v_reference_inward := app_private.parse_uuid(
      p_payload -> 'reference_inward_dc_id', 'reference_inward_dc_id', false
    );
  else
    v_reference_inward := app_private.parse_uuid(
      p_payload -> 'reference_inward_dc_id', 'reference_inward_dc_id', false
    );
    if v_reference_inward is null then
      v_reference_inward := v_existing.reference_inward_dc_id;
    end if;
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

  -- (c) The number. On create the database assigns the next free one unless the
  -- operator typed one. On edit a typed number replaces the stored one
  -- (validated identically); an empty or unchanged number leaves it alone.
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
  elsif v_requested <> '' and lower(btrim(v_requested)) <> lower(btrim(v_existing.dc_number)) then
    -- An edit that actually changes the number. The mirrored outward number is
    -- still not a choice: a typed change on a referenced outward challan is
    -- refused (the form keeps that field read-only; this is a backstop).
    if p_dc_type = 'outward_customer' and v_reference_inward is not null then
      perform app_private.raise_validation(
        'dc_number',
        'must be the number of the inward challan it answers'
      );
    end if;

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
        and d.id <> v_dc_id
    ) then
      perform app_private.raise_validation('dc_number', 'is already used by another challan');
    end if;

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
  end if;

  -- A finalized challan stays finalized when it is edited: only an explicit
  -- finalize of a draft moves it to issued. An outward customer DC is
  -- dispatched the moment it is finalized: there is no separate dispatch
  -- step, so finalizing it is the goods-out step and the next process is
  -- confirm delivery, then billing.
  v_status := case
    when not v_is_create and v_existing.status <> 'draft' then v_existing.status
    when v_finalize and p_dc_type = 'outward_customer' then 'dispatched'
    when v_finalize then 'issued'
    else 'draft'
  end;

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

    case when v_finalize then now() when not v_is_create then v_existing.finalized_at end,
    case when v_finalize then p_uid when not v_is_create then v_existing.finalized_by end,
    case when v_finalize then 1 else 1 end,
    case when v_is_create then p_uid else null end,
    p_uid
  )
  on conflict (organization_id, id) do update set
    dc_date = excluded.dc_date,
    dc_number = excluded.dc_number,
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
      app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 500)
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
