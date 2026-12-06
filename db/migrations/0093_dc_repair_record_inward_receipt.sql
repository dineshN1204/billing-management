-- 0093: repair record_inward_receipt drift
--
-- The test branch runs the old 0016 body of public.record_inward_receipt even
-- though 0022 and 0023 are recorded as applied. The 0016 body lowers
-- received_qty but never resets accepted_qty, so after a 990 receipt on a
-- 1000-declared line the 0080 trigger's accepted_qty = 1000 still stands and
-- dc_items_inspection_within_receipt_check fails (1000 > 990). Every later
-- inspection test then fails with INSPECTION_EXCEEDS_RECEIPT.
--
-- What this changes:
--   * Re-creates public.record_inward_receipt with the 0023 body:
--     inspection required     → accepted_qty = 0, pending_inspection_qty = received − rejected
--     inspection not required → accepted_qty = received − rejected, pending_inspection_qty = 0
--     rejection recorded with quantity_inspected = quantity_rejected
--     movement only recorded when received_qty actually changed
--     gate-rejection replacement, RECEIPT_AFTER_INSPECTION and RECEIPT_AFTER_RETURN
--     guards unchanged
--   * Same signature, same security definer, same search_path, same grants.
--
-- Forward-only. A no-op where 0023 is already intact; repairs the drift where
-- the 0016 body is still deployed. Does not change the inspection flow, does not
-- touch any table, column or constraint, does not rewrite existing rows.

begin;

create or replace function public.record_inward_receipt(payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_dc public.dc_documents;
  v_elem jsonb;
  v_item public.dc_items;
  v_declared numeric;
  v_previous_received numeric;
  v_received numeric;
  v_rejected numeric;
  v_remaining numeric;
  v_inspection_required boolean;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_org := app_private.parse_uuid(payload -> 'organization_id', 'organization_id', true);
  perform app_private.dc_require_movement_write(v_org);

  select * into v_dc
  from public.dc_documents d
  where d.organization_id = v_org
    and d.id = app_private.parse_uuid(payload -> 'dc_id', 'dc_id', true)
    and d.dc_type = 'inward'
    and d.deleted_at is null
  for update;

  if not found then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'inward delivery challan not found');
  end if;
  if v_dc.status = 'cancelled' then
    perform app_private.raise_error('PT409', 'DOCUMENT_CANCELLED', 'a cancelled challan cannot receive material');
  end if;

  if payload -> 'lines' is null or jsonb_typeof(payload -> 'lines') <> 'array' then
    perform app_private.raise_validation('lines', 'must be an array of received quantities');
  end if;

  -- Refuse rather than overwrite: once an inspection exists on the challan the
  -- received quantities can no longer be changed.
  if exists (
    select 1 from public.dc_inspections s
    where s.organization_id = v_org
      and s.dc_id = v_dc.id
      and not s.is_reversal
  ) then
    perform app_private.raise_error(
      'PT409', 'RECEIPT_AFTER_INSPECTION',
      'this challan has already been inspected, so the received quantities can no longer be changed; cancel it and raise a new one');
  end if;

  -- A rejection that already has material returned or scrapped against it has
  -- paperwork behind it; re-recording would leave two conflicting records.
  if exists (
    select 1 from public.dc_rejections x
    where x.organization_id = v_org
      and x.dc_id = v_dc.id
      and (x.quantity_returned > 0 or x.quantity_scrapped > 0 or x.return_dc_id is not null)
  ) then
    perform app_private.raise_error(
      'PT409', 'RECEIPT_AFTER_RETURN',
      'this challan already has rejected material returned or scrapped against it, so the received quantities can no longer be changed; cancel it and raise a new one');
  end if;

  for v_elem in select value from jsonb_array_elements(payload -> 'lines') loop
    select * into v_item
    from public.dc_items i
    where i.organization_id = v_org
      and i.id = app_private.parse_uuid(v_elem -> 'dc_item_id', 'dc_item_id', true)
      and i.dc_id = v_dc.id
    for update;

    if not found then
      perform app_private.raise_error('PT404', 'NOT_FOUND', 'line item not found on this challan');
    end if;

    v_declared := coalesce(v_item.declared_qty, 0);
    v_previous_received := coalesce(v_item.received_qty, 0);
    v_received := coalesce(app_private.parse_numeric(v_elem -> 'received_qty', 'received_qty', true, 3, 0, 99999999), 0);
    v_rejected := coalesce(app_private.parse_numeric(v_elem -> 'rejected_qty', 'rejected_qty', false, 3, 0, 99999999), 0);
    v_inspection_required := coalesce(
      (v_elem ->> 'inspection_required')::boolean, v_item.inspection_required
    );

    if v_rejected > v_received then
      perform app_private.raise_error(
        'PT409', 'REJECTION_EXCEEDS_RECEIPT',
        format('rejected quantity (%s) cannot exceed the quantity physically received (%s) for line %s',
          v_rejected, v_received, v_item.part_number),
        jsonb_build_object('dc_item_id', v_item.id, 'received_qty', v_received)
      );
    end if;

    v_remaining := v_received - v_rejected;

    update public.dc_items i
    set received_qty = v_received,
        shortage_qty = greatest(v_declared - v_received, 0),
        excess_qty = greatest(v_received - v_declared, 0),
        inspection_required = v_inspection_required,
        accepted_qty = case when v_inspection_required then 0 else v_remaining end,
        rejected_qty = v_rejected,
        rework_qty = 0,
        inspected_qty = 0,
        pending_inspection_qty = case when v_inspection_required then v_remaining else 0 end,
        inspection_status = case
          when not v_inspection_required then 'not_required'
          when v_remaining > 0 then 'pending'
          when v_rejected > 0 then 'rejected'
          else 'pending'
        end,
        storage_location = coalesce(app_private.parse_text(v_elem -> 'storage_location', 'storage_location', false, 120), i.storage_location)
    where i.id = v_item.id;

    -- Only record a movement when material actually moved.
    if v_received <> v_previous_received then
      insert into public.dc_movements (organization_id, dc_id, dc_item_id, movement_type, quantity, unit, supply_source, moved_at, reference, remarks)
      values (
        v_org, v_dc.id, v_item.id, 'receipt', v_received, v_item.unit, v_item.supply_source,
        coalesce(app_private.parse_timestamp(payload -> 'received_at', 'received_at'), now()),
        coalesce(app_private.parse_text(payload -> 'lr_number', 'lr_number', false, 64),
                 app_private.parse_text(v_elem -> 'receipt_reference', 'receipt_reference', false, 64)),
        app_private.parse_text(v_elem -> 'receipt_remarks', 'receipt_remarks', false, 500)
      );
    end if;

    -- Replace any gate-only rejection so a corrected receipt leaves one row.
    delete from public.dc_rejections x
    where x.organization_id = v_org
      and x.dc_item_id = v_item.id
      and x.quantity_returned = 0
      and x.quantity_scrapped = 0
      and x.return_dc_id is null;

    if v_rejected > 0 then
      insert into public.dc_rejections (
        organization_id, dc_id, dc_item_id, party_id, part_number, batch_lot_no,
        quantity_received, quantity_inspected, quantity_accepted, quantity_rejected,
        rejection_date, rejection_reason, inspection_report_no, disposition,
        responsible_person, remarks
      ) values (
        v_org, v_dc.id, v_item.id, v_dc.party_id, v_item.part_number, v_item.batch_lot_no,
        v_received, v_rejected, 0, v_rejected,
        coalesce(app_private.parse_date(payload -> 'receipt_date', 'receipt_date', false), current_date),
        app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 200),
        app_private.parse_text(v_elem -> 'inspection_report_no', 'inspection_report_no', false, 64),
        'hold_for_decision',
        app_private.parse_text(payload -> 'responsible_person', 'responsible_person', false, 120),
        app_private.parse_text(v_elem -> 'rejection_remarks', 'rejection_remarks', false, 1000)
      );
    end if;
  end loop;

  update public.dc_documents d
  set status = case when d.status = 'draft' then 'issued' else d.status end,
      actual_arrival_at = coalesce(
        app_private.parse_timestamp(payload -> 'arrived_at', 'arrived_at'), d.actual_arrival_at),
      received_by = coalesce(
        app_private.parse_text(payload -> 'received_by', 'received_by', false, 120), d.received_by),
      unloading_remarks = coalesce(
        app_private.parse_text(payload -> 'unloading_remarks', 'unloading_remarks', false, 2000), d.unloading_remarks),
      updated_by = v_uid
  where d.id = v_dc.id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (v_org, v_uid, 'RECEIPT', 'dc_documents', v_dc.id, jsonb_build_object('source', 'record_inward_receipt'));

  return app_private.dc_document_json(v_dc.id);
end;
$$;

revoke all on function public.record_inward_receipt(jsonb) from public, anonymous;
grant execute on function public.record_inward_receipt(jsonb) to authenticated;

comment on function public.record_inward_receipt(jsonb) is
  'Records what physically arrived against an inward challan, including material refused at the gate. A gate rejection is stored with quantity_inspected = quantity_rejected, because only the refused pieces were judged. The call is refused once an inspection exists on the challan (RECEIPT_AFTER_INSPECTION) or once rejected material has been returned or scrapped (RECEIPT_AFTER_RETURN).';

commit;
