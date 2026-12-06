-- 0077: record receipt as accepted qty
--
-- The inward receipt used to record only what physically arrived
-- (received_qty), leaving accepted_qty at zero whenever the line was
-- marked "inspection required". The surviving material sat in
-- pending_inspection_qty until a separate inspection step judged it.
--
-- That meant "Create outward DC" could not be offered after receipt alone,
-- because dc_inward_line_available caps dispatch at accepted_qty, which was
-- zero until inspection ran.
--
-- This change makes the receipt record the non-rejected quantity as
-- accepted_qty on the spot: what arrived and was not refused at the gate
-- is accepted material, available for outward dispatch immediately.
-- pending_inspection_qty is always zero on receipt; inspection becomes a
-- quality-audit step that can adjust accepted/rejected/rework afterwards
-- rather than a gate that must pass before anything can move.
--
-- The "receiving is not accepting" rule is deliberately relaxed here:
-- receipt is acceptance. A wrongly recorded receipt still cannot be
-- corrected once an inspection exists (RECEIPT_AFTER_INSPECTION), so the
-- safeguard is the cancel-and-re-raise path, not a second inspection.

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

  -- Refuse rather than overwrite: once an inspection exists, the receipt
  -- can no longer be changed. Cancel and raise a new challan instead.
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

  -- Same rule one step further along: a rejection that has already been
  -- returned or scrapped has paperwork behind it and cannot be overwritten.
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
        -- Receipt is acceptance: what arrived and was not refused at the gate
        -- is accepted material, available for dispatch immediately.
        accepted_qty = v_remaining,
        rejected_qty = v_rejected,
        rework_qty = 0,
        inspected_qty = 0,
        pending_inspection_qty = 0,
        inspection_status = case
          when not v_inspection_required then 'not_required'
          when v_remaining > 0 then 'accepted'
          when v_rejected > 0 then 'rejected'
          else 'accepted'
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

    -- Replace any prior gate rejection on this line so a corrected receipt
    -- never leaves two conflicting rejection rows behind.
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

commit;
