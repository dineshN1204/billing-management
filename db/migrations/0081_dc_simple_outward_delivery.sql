-- ---------------------------------------------------------------------------
-- 0081 - confirm delivery is the goods-out step for every outward DC
--
-- What this fixes
-- ---------------
-- An outward DC used to require two mediator steps before delivery: "record
-- machining result" and "dispatch". That is right for job work, where material
-- is machined before it can leave, but it is unnecessary ceremony when the DC
-- simply registers the quantity going out.
--
-- confirm_delivery only accepted status 'dispatched' or 'partially_delivered',
-- so an outward DC finalized to 'issued' had no way to record delivery without
-- first dispatching. And on a job-work DC it also refused to close as
-- 'delivered' while a linked inward line still had unmachined material.
--
-- What this changes
-- -----------------
-- confirm_delivery is now the goods-out step for every outward_customer DC:
--
--   * Any outward DC may be confirmed straight from 'issued'. Confirming
--     delivery writes both qty_dispatched and qty_delivered per line (goods-out
--     at delivery time), capped at declared_qty minus already-delivered, and
--     enforces the eligible balance: an inward-linked line is capped by
--     dc_inward_line_available, a finished-stock line by dc_available_balance.
--     This consumes the inward line's material at delivery, so no separate
--     dispatch step is needed.
--
--   * The machining-remaining check is removed: a DC can reach 'delivered'
--     even if a linked inward line still has material waiting to be machined.
--
--   * Proof of delivery, receiver name and delivery timestamp are stored when
--     provided, but never required to close the challan.
--
-- Forward-only and non-destructive: one function replaced, no rows touched.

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
  v_balance numeric;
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

  -- Delivery is the goods-out step for every outward DC: a simple DC (no
  -- inward link) and a job-work DC (lines linked to an inward challan) both
  -- may be delivered straight from 'issued'. Stock leaves at delivery time,
  -- so both qty_dispatched and qty_delivered move together here; there is no
  -- separate dispatch step.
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

    -- Delivery is the goods-out step for every outward DC. Cap at what is left
    -- of the declared quantity after earlier deliveries, and enforce the
    -- eligible balance so two operators cannot ship the same pieces. A line
    -- linked to an inward challan is guarded by that inward line's remaining
    -- balance; a finished-stock line is guarded by the customer's pool.
    v_outstanding := greatest(v_item.declared_qty - v_item.qty_delivered, 0);
    if v_qty > v_outstanding then
      perform app_private.raise_error(
        'PT409', 'QUANTITY_EXCEEDED',
        format('cannot deliver %s of %s: only %s of %s has not yet been delivered',
          v_qty, v_item.part_number, v_outstanding, v_item.declared_qty),
        jsonb_build_object(
          'part_number', v_item.part_number,
          'requested', v_qty,
          'outstanding', v_outstanding,
          'unit', v_item.unit
        )
      );
    end if;

    if v_item.source_inward_item_id is not null then
      perform app_private.dc_lock_material(v_org, v_dc.party_id, v_item.part_number, v_item.supply_source);
      v_balance := app_private.dc_inward_line_available(v_org, v_item.source_inward_item_id);
    else
      perform app_private.dc_lock_material(v_org, v_dc.party_id, v_item.part_number, v_item.supply_source);
      v_balance := app_private.dc_available_balance(v_org, v_dc.party_id, v_item.part_number, v_item.supply_source);
    end if;

    if v_qty > v_balance then
      perform app_private.raise_error(
        'PT409', 'QUANTITY_EXCEEDED',
        format('cannot deliver %s of %s: only %s is eligible for this customer',
          v_qty, v_item.part_number, v_balance),
        jsonb_build_object(
          'part_number', v_item.part_number,
          'requested', v_qty,
          'available', v_balance,
          'supply_source', v_item.supply_source,
          'source_inward_item_id', v_item.source_inward_item_id
        )
      );
    end if;

    -- Goods out: the delivered quantity leaves the plant at the same time.
    update public.dc_items i
    set qty_dispatched = i.qty_dispatched + v_qty,
        qty_delivered = i.qty_delivered + v_qty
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
  -- quantities rather than something the caller asserted. A line is outstanding
  -- while its delivered quantity is short of its declared quantity; the challan
  -- closes ('delivered') only when every line is delivered in full. Delivered
  -- quantity now moves together with dispatched quantity, so both are set above.
  select
    coalesce(bool_or(i.qty_delivered > 0), false),
    coalesce(bool_and(i.declared_qty <= 0 or i.qty_delivered >= i.declared_qty), true)
  into v_any_delivered, v_all_delivered
  from public.dc_items i
  where i.organization_id = v_org and i.dc_id = v_dc.id;

  v_complete := v_any_delivered and v_all_delivered;

  -- Proof of delivery, receiver name and delivery timestamp are stored when
  -- provided, but never required to close the challan.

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

  -- When this outward challan is fully delivered, the inward challan it answers
  -- is delivered too: the work on it is finished. A cancelled inward is never
  -- reopened, and an inward with no reference stays on its receipt lifecycle.
  if v_complete and v_dc.reference_inward_dc_id is not null then
    update public.dc_documents d
    set status = 'delivered',
        updated_by = v_uid
    where d.id = v_dc.reference_inward_dc_id
      and d.organization_id = v_org
      and d.dc_type = 'inward'
      and d.status <> 'cancelled'
      and d.deleted_at is null;

    insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, old_data, new_data, metadata)
    values (
      v_org, v_uid, 'DELIVERED', 'dc_documents', v_dc.reference_inward_dc_id,
      null,
      jsonb_build_object('id', v_dc.reference_inward_dc_id, 'status', 'delivered'),
      jsonb_build_object('source', 'confirm_delivery', 'outward_dc_id', v_dc.id)
    );
  end if;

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
