-- ---------------------------------------------------------------------------
-- 0076 - machining result may not exceed material left on inward source
-- ---------------------------------------------------------------------------
--
-- What this fixes
-- ---------------
-- record_machining_result (the single-line RPC) enforces only internal
-- reconciliation (input == finished + rejection + rework + scrap + loss +
-- remaining) and loss approval. It never checks that the input quantity does
-- not exceed the material actually left to machine on the inward source
-- (`dc_inward_line_unmachined`). So an operator could record input = 300 on an
-- inward line whose accepted quantity is only 200, and the database accepted it
-- because the row reconciled internally. The machining results table then shows
-- a larger Input than the inward DC's Accepted quantity, which is the
-- material-balance discrepancy on the machining results vs job progress screens.
--
-- record_machining_batch already refuses this (migrations 0055/0056); the
-- single-line RPC did not.
--
-- What this changes
-- -----------------
-- record_machining_result now refuses an input_quantity greater than the
-- material still left on the inward source, exactly as record_machining_batch
-- does. Unit-conversion lines are exempt (same as the existing reconciliation
-- rule), since in that mode input and output are different units. Finished-stock
-- / unlinked rows (no inward source) are unaffected.
--
-- This is a forward-only migration: it supersedes the function from 0058
-- without touching the historical migration.
-- ---------------------------------------------------------------------------

begin;

create or replace function public.record_machining_result(payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_input numeric;
  v_accepted numeric;
  v_rejection numeric;
  v_rework numeric;
  v_scrap numeric;
  v_loss numeric;
  v_remaining numeric;
  v_input_unit text;
  v_output_unit text;
  v_conversion boolean;
  v_loss_reason text;
  v_total numeric;
  v_diff numeric;
  v_source_dc_id uuid;
  v_source_dc_item_id uuid;
  v_line_no integer;
  v_part_number text;
  v_source_inward_item_id uuid;
  v_accepted_qty numeric;
  v_already_accounted numeric;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;

  v_org := app_private.parse_uuid(payload -> 'organization_id', 'organization_id', true);
  perform app_private.dc_require_movement_write(v_org);

  v_input := app_private.parse_numeric(payload -> 'input_quantity', 'input_quantity', true, 3, 0.001, 99999999);
  v_accepted := coalesce(app_private.parse_numeric(payload -> 'accepted_output_quantity', 'accepted_output_quantity', false, 3, 0, 99999999), 0);
  v_rejection := coalesce(app_private.parse_numeric(payload -> 'machining_rejection_quantity', 'machining_rejection_quantity', false, 3, 0, 99999999), 0);
  v_rework := coalesce(app_private.parse_numeric(payload -> 'rework_quantity', 'rework_quantity', false, 3, 0, 99999999), 0);
  v_scrap := coalesce(app_private.parse_numeric(payload -> 'scrap_quantity', 'scrap_quantity', false, 3, 0, 99999999), 0);
  v_loss := coalesce(app_private.parse_numeric(payload -> 'process_loss_quantity', 'process_loss_quantity', false, 3, 0, 99999999), 0);
  -- What was left of the input: the material that has not been machined yet.
  v_remaining := coalesce(app_private.parse_numeric(payload -> 'remaining_quantity', 'remaining_quantity', false, 3, 0, 99999999), 0);
  v_input_unit := coalesce(app_private.parse_text(payload -> 'input_unit', 'input_unit', true, 32), 'NOS');
  v_output_unit := coalesce(app_private.parse_text(payload -> 'output_unit', 'output_unit', true, 32), 'NOS');
  v_conversion := coalesce((payload ->> 'unit_conversion')::boolean, false);
  v_loss_reason := app_private.parse_text(payload -> 'loss_reason', 'loss_reason', false, 500);

  if v_loss > 0 and (v_loss_reason is null or (payload ->> 'loss_approved_by') is null) then
    perform app_private.raise_validation('loss_reason',
      'and an approver are required to record a process loss');
  end if;

  -- Rule 5: the difference is never silently ignored.
  if not v_conversion and v_input_unit = v_output_unit then
    v_total := v_accepted + v_rejection + v_rework + v_scrap + v_loss + v_remaining;
    v_diff := v_input - v_total;
    if v_diff <> 0 then
      perform app_private.raise_error(
        'PT409', 'MACHINING_NOT_RECONCILED',
        format(
          'input %s does not reconcile: finished %s + machining rejection %s + rework %s + scrap %s + process loss %s + remaining %s = %s (difference %s)',
          v_input, v_accepted, v_rejection, v_rework, v_scrap, v_loss, v_remaining, v_total, v_diff),
        jsonb_build_object('input', v_input, 'accounted', v_total, 'difference', v_diff)
      );
    end if;
  end if;

  v_source_dc_id := app_private.parse_uuid(payload -> 'source_dc_id', 'source_dc_id', false);
  v_source_dc_item_id := app_private.parse_uuid(payload -> 'source_dc_item_id', 'source_dc_item_id', false);

  -- Guard: the input may not exceed the material left to machine on this
  -- outward line's inward source. Look up the outward line so we can compare
  -- against its inward item. Finished-stock / unlinked rows (no inward source)
  -- are exempt, exactly as the reconciliation rule above treats them.
  if v_source_dc_item_id is not null then
    select i.line_no, i.part_number, i.source_inward_item_id
    into v_line_no, v_part_number, v_source_inward_item_id
    from public.dc_items i
    where i.id = v_source_dc_item_id and i.organization_id = v_org;

    if v_source_inward_item_id is not null then
      select coalesce(i.accepted_qty, 0) into v_accepted_qty
      from public.dc_items i
      where i.id = v_source_inward_item_id and i.organization_id = v_org;

      if v_accepted_qty > 0 then
        -- Quantities already machined against this outward item, so a
        -- continuation result cannot take more than what is left on this line.
        select coalesce(sum(
          m.accepted_output_quantity + m.machining_rejection_quantity
          + m.rework_quantity + m.scrap_quantity + m.process_loss_quantity
        ), 0) into v_already_accounted
        from public.dc_machining_results m
        where m.organization_id = v_org
          and m.source_dc_item_id = v_source_dc_item_id;

        if not v_conversion and v_input > greatest(v_accepted_qty - v_already_accounted, 0) then
          perform app_private.raise_error('PT409', 'LINE_ALREADY_COMPLETE',
            format('line %s (%s) has no material left to machine', v_line_no, v_part_number));
        end if;

        -- The pooled check uses the same figure the completeness gate and the
        -- form rely on (dc_inward_line_unmachined), so all outward lines
        -- drawing on one inward source cannot together take more than it
        -- accepted.
        if not v_conversion and v_input > greatest(app_private.dc_inward_line_unmachined(v_org, v_source_inward_item_id), 0) then
          perform app_private.raise_error('PT409', 'LINE_ALREADY_COMPLETE',
            format('line %s (%s) exceeds the material still left on the inward source', v_line_no, v_part_number));
        end if;
      end if;
    end if;
  end if;

  insert into public.dc_machining_results (
    organization_id, source_dc_id, source_dc_item_id, party_id, material_owner_id,
    part_number, production_order_id, job_work_order_id,
    operation, operation_date, input_quantity, input_unit,
    accepted_output_quantity, output_unit, machining_rejection_quantity,
    rework_quantity, scrap_quantity, process_loss_quantity, remaining_quantity, unit_conversion,
    loss_reason, loss_approved_by, loss_approved_at, rejection_reason, inspection_report,
    operator_name, inspector_name, corrective_action, remarks
  ) values (
    v_org,
    v_source_dc_id,
    v_source_dc_item_id,
    app_private.parse_uuid(payload -> 'party_id', 'party_id', true),
    app_private.parse_uuid(payload -> 'material_owner_id', 'material_owner_id', false),
    app_private.parse_text(payload -> 'part_number', 'part_number', true, 64),
    app_private.parse_uuid(payload -> 'production_order_id', 'production_order_id', false),
    app_private.parse_uuid(payload -> 'job_work_order_id', 'job_work_order_id', false),
    app_private.parse_text(payload -> 'operation', 'operation', true, 120),
    coalesce(app_private.parse_date(payload -> 'operation_date', 'operation_date', false), current_date),
    v_input, v_input_unit, v_accepted, v_output_unit, v_rejection,
    v_rework, v_scrap, v_loss, v_remaining, v_conversion,
    v_loss_reason,
    app_private.parse_uuid(payload -> 'loss_approved_by', 'loss_approved_by', false),
    case when app_private.parse_uuid(payload -> 'loss_approved_by', 'loss_approved_by', false) is not null then now() end,
    app_private.parse_text(payload -> 'rejection_reason', 'rejection_reason', false, 200),
    app_private.parse_text(payload -> 'inspection_report', 'inspection_report', false, 64),
    app_private.parse_text(payload -> 'operator_name', 'operator_name', false, 120),
    app_private.parse_text(payload -> 'inspector_name', 'inspector_name', false, 120),
    app_private.parse_text(payload -> 'corrective_action', 'corrective_action', false, 1000),
    app_private.parse_text(payload -> 'remarks', 'remarks', false, 1000)
  );

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, new_data, metadata)
  values (
    v_org, v_uid, 'MACHINING', 'dc_machining_results',
    (select id from public.dc_machining_results r where r.organization_id = v_org order by r.created_at desc limit 1),
    jsonb_build_object('input', v_input, 'accepted_output', v_accepted, 'rejection', v_rejection, 'loss', v_loss, 'remaining', v_remaining),
    jsonb_build_object('source', 'record_machining_result'));

  -- Enforce multi-line completeness, matching the batch RPC. A result that
  -- belongs to an outward challan (has a source DC) must not leave another
  -- job-work line on that challan without a result while it still has material
  -- left to machine. Finished-stock / unlinked rows (no source DC) are exempt.
  if v_source_dc_id is not null then
    perform app_private.require_machining_coverage(v_org, v_source_dc_id);
  end if;

  return jsonb_build_object(
    'input_quantity', v_input,
    'accepted_output_quantity', v_accepted,
    'machining_rejection_quantity', v_rejection,
    'rework_quantity', v_rework,
    'scrap_quantity', v_scrap,
    'process_loss_quantity', v_loss,
    'remaining_quantity', v_remaining
  );
end;
$$;

revoke all on function public.record_machining_result(jsonb) from public, anonymous;
grant execute on function public.record_machining_result(jsonb) to authenticated;

commit;
