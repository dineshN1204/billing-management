-- ---------------------------------------------------------------------------
-- 0070 - confirm_delivery only closes as delivered when machining is complete
--
-- What this fixes
-- ---------------
-- confirm_delivery (0025) derives the document status from the lines:
--   delivered  when every dispatched quantity has been acknowledged
--   partially_delivered when some but not all has been acknowledged
--   dispatched when nothing has been acknowledged yet
--
-- That rule only looks at dispatch vs delivery. It does not ask whether the
-- linked inward line still has material waiting to be machined. So a challan
-- for 50 finished pieces, fully dispatched and delivered, lands on 'delivered'
-- even though 35 pieces of the same inward line are still unmachined. The
-- operator then cannot record more machining, dispatch more, or confirm more
-- delivery on that challan without raising a second document.
--
-- The business rule the user needs: 'delivered' means everything has been
-- machined, everything dispatched, and everything delivered. Until machining
-- has no remaining, the challan stays 'partially_delivered' so another
-- machining result, another dispatch and another confirm-delivery can follow.
--
-- What this changes
-- -----------------
-- confirm_delivery gains a machining-remaining check: after computing that
-- every dispatched quantity on the challan has been delivered, it asks whether
-- any linked inward line still has unmachined material
-- (app_private.dc_inward_line_unmachined > 0). If so, v_all_delivered is set
-- to false and the challan lands on 'partially_delivered' rather than
-- 'delivered'. confirm_delivery can then be called again once the remaining
-- material has been machined, dispatched and delivered.
--
-- Lines that are not linked to an inward line (finished stock) are never
-- blocked by this check: source_inward_item_id is null, so they are excluded.
-- ---------------------------------------------------------------------------

begin;

create or replace function public.confirm_delivery(payload jsonb)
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
  v_qty numeric;
  v_outstanding numeric;
  v_delivered boolean;
  v_pod text;
  v_receiver text;
  v_at timestamptz;
  v_any_delivered boolean;
  v_all_delivered boolean;
  v_complete boolean;
  v_machining_remaining boolean;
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
    and d.dc_type = 'outward_customer'
    and d.deleted_at is null
  for update;

  if not found then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'outward customer challan not found');
  end if;
  if v_dc.status = 'cancelled' then
    perform app_private.raise_error('PT409', 'DOCUMENT_CANCELLED', 'a cancelled challan cannot be delivered');
  end if;
  if v_dc.status = 'draft' then
    perform app_private.raise_error('PT409', 'NOT_ISSUED', 'finalize the challan before recording a delivery');
  end if;
  if v_dc.status = 'issued' then
    perform app_private.raise_error('PT409', 'NOT_DISPATCHED', 'dispatch this challan before recording a delivery');
  end if;
  if v_dc.status = 'delivered' then
    perform app_private.raise_error('PT409', 'ALREADY_DELIVERED', 'this challan is already fully delivered');
  end if;

  v_delivered := coalesce((payload ->> 'delivered')::boolean, true);
  v_pod := app_private.parse_text(payload -> 'proof_of_delivery_ref', 'proof_of_delivery_ref', false, 120);
  v_receiver := app_private.parse_text(payload -> 'receiver_name', 'receiver_name', false, 120);
  v_at := app_private.parse_timestamp(payload -> 'delivered_at', 'delivered_at');

  for v_elem in select value from jsonb_array_elements(coalesce(payload -> 'lines', '[]'::jsonb)) loop
    v_qty := coalesce(app_private.parse_numeric(v_elem -> 'delivered_qty', 'delivered_qty', true, 3, 0, 99999999), 0);

    if v_qty <= 0 then
      continue;
    end if;

    select * into v_item
    from public.dc_items i
    where i.organization_id = v_org
      and i.id = app_private.parse_uuid(v_elem -> 'dc_item_id', 'dc_item_id', true)
      and i.dc_id = v_dc.id
    for update;

    if not found then
      perform app_private.raise_error('PT404', 'NOT_FOUND', 'line item not found on this challan');
    end if;

    v_outstanding := greatest(v_item.qty_dispatched - v_item.qty_delivered, 0);

    if v_qty > v_outstanding then
      perform app_private.raise_error(
        'PT409', 'QUANTITY_EXCEEDED',
        format('cannot confirm delivery of %s of %s: only %s of %s dispatched has not yet been delivered',
          v_qty, v_item.part_number, v_outstanding, v_item.qty_dispatched),
        jsonb_build_object(
          'part_number', v_item.part_number,
          'requested', v_qty,
          'outstanding', v_outstanding,
          'unit', v_item.unit
        )
      );
    end if;

    update public.dc_items i
    set qty_delivered = i.qty_delivered + v_qty
    where i.id = v_item.id;

    insert into public.dc_movements (
      organization_id, dc_id, dc_item_id, movement_type, quantity, unit, supply_source, moved_at, reference, remarks
    ) values (
      v_org, v_dc.id, v_item.id, 'delivery', v_qty, v_item.unit, v_item.supply_source,
      coalesce(v_at, now()),
      v_pod,
      app_private.parse_text(v_elem -> 'remarks', 'remarks', false, 500)
    );
  end loop;

  -- Derived from the lines, after the loop, so the status is a fact about the
  -- quantities rather than something the caller asserted. A line that was never
  -- dispatched is not outstanding, so it does not hold the document open.
  select
    coalesce(bool_or(i.qty_delivered > 0), false),
    coalesce(bool_and(i.qty_dispatched <= 0 or i.qty_delivered >= i.qty_dispatched), true)
  into v_any_delivered, v_all_delivered
  from public.dc_items i
  where i.organization_id = v_org and i.dc_id = v_dc.id;

  -- Even when every dispatched quantity has been delivered, the challan is
  -- not 'delivered' while a linked inward line still has material waiting to
  -- be machined. Finished-stock lines (source_inward_item_id is null) are
  -- excluded: they have no machining behind them.
  if v_all_delivered then
    select coalesce(bool_or(app_private.dc_inward_line_unmachined(v_org, oi.source_inward_item_id) > 0), false)
    into v_machining_remaining
    from public.dc_items oi
    where oi.organization_id = v_org
      and oi.dc_id = v_dc.id
      and oi.source_inward_item_id is not null;

    if v_machining_remaining then
      v_all_delivered := false;
    end if;
  end if;

  v_complete := v_any_delivered and v_all_delivered;

  -- Proof of delivery is required whenever the challan is being closed, which
  -- is a stronger rule than the old `delivered` flag: a caller cannot pass
  -- delivered = false to close a challan without a POD reference.
  if (v_delivered or v_complete) and v_pod is null then
    perform app_private.raise_validation('proof_of_delivery_ref', 'is required to mark a delivery as delivered');
  end if;

  update public.dc_documents d
  set status = case
        when not v_any_delivered then 'dispatched'
        when v_all_delivered then 'delivered'
        else 'partially_delivered'
      end,
      actual_delivery_at = case
        when v_complete then coalesce(v_at, now())
        else null
      end,
      proof_of_delivery_ref = coalesce(v_pod, d.proof_of_delivery_ref),
      receiver_name = coalesce(v_receiver, d.receiver_name),
      updated_by = v_uid
  where d.id = v_dc.id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, new_data, metadata)
  values (v_org, v_uid,
    case when v_complete then 'DELIVERED'
         when v_any_delivered then 'PARTIALLY_DELIVERED'
         else 'DELIVERY_PENDING' end,
    'dc_documents', v_dc.id,
    jsonb_build_object(
      'status', case when not v_any_delivered then 'dispatched'
                     when v_all_delivered then 'delivered'
                     else 'partially_delivered' end,
      'pod', v_pod,
      'receiver_name', v_receiver,
      'delivered_at', v_at
    ), '{}'::jsonb);

  return app_private.dc_document_json(v_dc.id);
end;
$$;

revoke all on function public.confirm_delivery(jsonb) from public, anonymous;
grant execute on function public.confirm_delivery(jsonb) to authenticated;

commit;