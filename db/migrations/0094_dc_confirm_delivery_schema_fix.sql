-- 0094: fix confirm_delivery calling dc_document_json without schema
--
-- Migration 0091 created public.confirm_delivery with
-- `return public.dc_document_json(v_dc.id)` on its last line, but
-- dc_document_json lives in app_private, not public. With
-- search_path = pg_catalog, public the call fails:
--   function public.dc_document_json(uuid) does not exist
--
-- What this changes:
--   * Re-creates public.confirm_delivery identical to 0091 except the final
--     return uses `app_private.dc_document_json(v_dc.id)`.
--   * Same signature, same security definer, same search_path, same grants.
--
-- Forward-only. Replacing the function body does not touch any table, column or
-- constraint and does not rewrite existing rows.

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

    v_outstanding := greatest(coalesce(nullif(v_item.qty_dispatched, 0), v_item.declared_qty) - v_item.qty_delivered, 0);
    if v_qty > v_outstanding then
      perform app_private.raise_error(
        'PT409', 'QUANTITY_EXCEEDED',
        format('cannot deliver %s of %s: only %s of %s has not yet been delivered',
          v_qty, v_item.part_number, v_outstanding,
          coalesce(nullif(v_item.qty_dispatched, 0), v_item.declared_qty)),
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

    update public.dc_items i
    set qty_dispatched = greatest(i.qty_dispatched, i.qty_delivered + v_qty),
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

  select
    coalesce(bool_or(i.qty_delivered > 0), false),
    coalesce(bool_and(
      i.declared_qty <= 0
      or i.qty_delivered >= coalesce(nullif(i.qty_dispatched, 0), i.declared_qty)
    ), true)
  into v_any_delivered, v_all_delivered
  from public.dc_items i
  where i.organization_id = v_org and i.dc_id = v_dc.id;

  v_complete := v_any_delivered and v_all_delivered;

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
  where d.organization_id = v_org and d.id = v_dc.id;

  return app_private.dc_document_json(v_dc.id);
end;
$$;

revoke all on function public.confirm_delivery(jsonb) from public, anonymous;
grant execute on function public.confirm_delivery(jsonb) to authenticated;

commit;
