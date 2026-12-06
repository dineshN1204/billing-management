-- 0095: align record_material_inspection with 0022 behavior
--
-- The test branch runs the old 0016 body of public.record_material_inspection.
-- 0022 changed it to:
--   * Check what is still pending before assigning 'rejected'/'rework_required'
--     status (a line with 970 unjudged pieces must not report 'rejected').
--   * Require accepted + rejected + rework + pending to equal exactly what is
--     still to be inspected (not merely stay under the ceiling).
--   * Exclude pending from inspected_qty accumulation (pending is not judged).
--
-- What this changes:
--   * Re-creates public.record_material_inspection with the 0022 body.
--   * Same signature, same security definer, same search_path, same grants.
--
-- Forward-only. Replacing the function body does not touch any table, column or
-- constraint and does not rewrite existing rows.

begin;

create or replace function public.record_material_inspection(payload jsonb)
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
  v_inspected numeric;
  v_accepted numeric;
  v_rejected numeric;
  v_rework numeric;
  v_pending numeric;
  v_balance numeric;
  v_disposition text;
  v_total_inspected numeric;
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
    perform app_private.raise_error('PT409', 'DOCUMENT_CANCELLED', 'a cancelled challan cannot be inspected');
  end if;

  if payload -> 'lines' is null or jsonb_typeof(payload -> 'lines') <> 'array' then
    perform app_private.raise_validation('lines', 'must be an array of inspection results');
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

    v_accepted := coalesce(app_private.parse_numeric(v_elem -> 'accepted_qty', 'accepted_qty', false, 3, 0, 99999999), 0);
    v_rejected := coalesce(app_private.parse_numeric(v_elem -> 'rejected_qty', 'rejected_qty', false, 3, 0, 99999999), 0);
    v_rework := coalesce(app_private.parse_numeric(v_elem -> 'rework_qty', 'rework_qty', false, 3, 0, 99999999), 0);
    v_pending := coalesce(app_private.parse_numeric(v_elem -> 'pending_qty', 'pending_qty', false, 3, 0, 99999999), 0);
    v_inspected := v_accepted + v_rejected + v_rework + v_pending;

    if v_inspected = 0 then
      perform app_private.raise_validation('lines', 'each inspected line must record at least one non-zero quantity');
    end if;

    v_balance := v_item.received_qty - (v_item.accepted_qty + v_item.rejected_qty + v_item.rework_qty);

    -- Cumulative, not incremental: a second inspection must be measured against
    -- what is still to be inspected, not against the total received.
    if v_accepted + v_rejected + v_rework > v_balance then
      perform app_private.raise_error(
        'PT409', 'INSPECTION_EXCEEDS_RECEIPT',
        format('inspected outcomes (%s) exceed the quantity still to be inspected (%s) for line %s',
          v_item.accepted_qty + v_item.rejected_qty + v_item.rework_qty + v_accepted + v_rejected + v_rework,
          v_item.received_qty, v_item.part_number),
        jsonb_build_object('dc_item_id', v_item.id, 'received_qty', v_item.received_qty)
      );
    end if;

    -- The four outcomes must account for the whole balance, not merely stay
    -- under it. Requiring them to sum to exactly what remains is what makes
    -- "pending" mean "not judged yet" instead of "whatever was left over".
    if v_inspected <> v_balance then
      perform app_private.raise_validation(
        'lines',
        format('accepted, rejected, rework and pending (%s) must add up to the %s still to be inspected on line %s',
          v_inspected, v_balance, v_item.part_number)
      );
    end if;

    v_disposition := app_private.parse_enum(v_elem -> 'disposition', 'disposition',
      array['return_to_customer', 'return_to_supplier', 'rework', 'hold_for_decision', 'scrap', 'other'], null);

    insert into public.dc_inspections (
      organization_id, dc_id, dc_item_id, inspected_by, inspected_quantity,
      accepted_quantity, rejected_quantity, rework_quantity, pending_quantity,
      rejection_reason, disposition, inspection_report_no, remarks
    ) values (
      v_org, v_dc.id, v_item.id, v_uid, v_inspected,
      v_accepted, v_rejected, v_rework, v_pending,
      app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 200),
      v_disposition,
      app_private.parse_text(v_elem -> 'inspection_report_no', 'inspection_report_no', false, 64),
      app_private.parse_text(v_elem -> 'remarks', 'remarks', false, 1000)
    );

    update public.dc_items i
    set
      -- Pending is recorded on the inspection event but is not material that
      -- has been examined, so it must not accumulate into the line's inspected
      -- total. With it included, two inspections could drive inspected_qty
      -- above received_qty.
      inspected_qty = i.inspected_qty + v_accepted + v_rejected + v_rework,
        accepted_qty = i.accepted_qty + v_accepted,
        rejected_qty = i.rejected_qty + v_rejected,
        rework_qty = i.rework_qty + v_rework,
        pending_inspection_qty = i.pending_inspection_qty - (v_accepted + v_rejected + v_rework),
        inspection_status = case
          when i.pending_inspection_qty - (v_accepted + v_rejected + v_rework) > 0
            and (i.accepted_qty + v_accepted) + (i.rejected_qty + v_rejected) + (i.rework_qty + v_rework) = 0
            then 'pending'
          when i.pending_inspection_qty - (v_accepted + v_rejected + v_rework) > 0 then 'partially_inspected'
          when (i.accepted_qty + v_accepted) > 0 and (i.rejected_qty + v_rejected) > 0 then 'partially_accepted'
          when (i.rejected_qty + v_rejected) > 0 and (i.accepted_qty + v_accepted) = 0 then 'rejected'
          when (i.rework_qty + v_rework) > 0 then 'rework_required'
          when (i.accepted_qty + v_accepted) > 0 then 'accepted'
          else 'partially_inspected'
        end,
        inspection_date = coalesce(app_private.parse_date(v_elem -> 'inspection_date', 'inspection_date', false), current_date),
        inspected_by = v_uid,
        rejection_reason = coalesce(
          app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 200), i.rejection_reason),
        inspection_report_no = coalesce(
          app_private.parse_text(v_elem -> 'inspection_report_no', 'inspection_report_no', false, 64), i.inspection_report_no),
        inspection_remarks = coalesce(
          app_private.parse_text(v_elem -> 'remarks', 'remarks', false, 1000), i.inspection_remarks)
    where i.id = v_item.id;

    if v_rejected > 0 then
      insert into public.dc_rejections (
        organization_id, dc_id, dc_item_id, party_id, part_number, batch_lot_no,
        quantity_received, quantity_inspected, quantity_accepted, quantity_rejected,
        rejection_date, rejection_reason, inspection_report_no, disposition,
        responsible_person, remarks
      ) values (
        v_org, v_dc.id, v_item.id, v_dc.party_id, v_item.part_number, v_item.batch_lot_no,
        v_item.received_qty, v_inspected, v_accepted, v_rejected,
        coalesce(app_private.parse_date(v_elem -> 'inspection_date', 'inspection_date', false), current_date),
        app_private.parse_text(v_elem -> 'rejection_reason', 'rejection_reason', false, 200),
        app_private.parse_text(v_elem -> 'inspection_report_no', 'inspection_report_no', false, 64),
        coalesce(v_disposition, 'hold_for_decision'),
        app_private.parse_text(payload -> 'responsible_person', 'responsible_person', false, 120),
        app_private.parse_text(v_elem -> 'remarks', 'remarks', false, 1000)
      );
    end if;
  end loop;

  select coalesce(sum(i.inspected_qty), 0) into v_total_inspected
  from public.dc_items i where i.organization_id = v_org and i.dc_id = v_dc.id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (v_org, v_uid, 'INSPECT', 'dc_documents', v_dc.id,
    jsonb_build_object('source', 'record_material_inspection', 'total_inspected', v_total_inspected));

  return app_private.dc_document_json(v_dc.id);
end;
$$;

revoke all on function public.record_material_inspection(jsonb) from public, anonymous;
grant execute on function public.record_material_inspection(jsonb) to authenticated;

commit;
