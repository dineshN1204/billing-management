-- 0080: inward DC declares and accepts on the same line
--
-- Migration 0078 added a before-insert trigger that set accepted_qty =
-- declared_qty for inward lines, but left received_qty at its default 0. That
-- breaches check constraint dc_items_inspection_within_receipt_check
-- (accepted + rejected + rework <= received), so:
--
--   * new inward inserts now fail, and
--   * migration 0079's backfill fails on every row where received = 0.
--
-- This migration fixes both sides:
--   * the trigger now mirrors declared_qty into received_qty as well as
--     accepted_qty, so declared material is physically received at the gate
--     (no separate receipt step needed before an outward DC can be raised),
--   * existing inward lines whose received_qty = accepted_qty = rejected_qty =
--     rework_qty = 0 but declared_qty > 0 are backfilled: received_qty and
--     accepted_qty become declared_qty.
--
-- Rows that already carry a real receipt (received_qty > 0) are left alone,
-- because forcing accepted = declared there would override an inspection
-- decision. Migration 0078 and 0079 are left on record as applied; this
-- migration repairs what they left broken.
--
begin;

-- Fix the trigger: declared material is received (accepted) at the gate too.
drop trigger if exists dc_inward_accept_declared_on_save on public.dc_items;

create or replace function app_private.dc_inward_accept_declared_on_save()
returns trigger
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  v_dc_type text;
begin
  select d.dc_type into v_dc_type
  from public.dc_documents d
  where d.id = new.dc_id
    and d.organization_id = new.organization_id;

  if v_dc_type = 'inward' then
    new.received_qty   := new.declared_qty;
    new.accepted_qty   := new.declared_qty;
    new.rejected_qty   := 0;
    new.rework_qty     := 0;
    new.pending_inspection_qty := 0;
    new.inspection_status := 'accepted';
  end if;

  return new;
end;
$$;

create trigger dc_inward_accept_declared_on_save
  before insert on public.dc_items
  for each row
  execute function app_private.dc_inward_accept_declared_on_save();

-- Backfill inward lines created before the trigger existed (or whose accepted
-- qty was otherwise left at zero): declared material that was never received
-- is treated as received and accepted at the gate.
update public.dc_items i
set received_qty   = i.declared_qty,
    accepted_qty   = i.declared_qty,
    rejected_qty   = 0,
    rework_qty     = 0,
    pending_inspection_qty = 0,
    inspection_status = 'accepted'
from public.dc_documents d
where d.id = i.dc_id
  and d.organization_id = i.organization_id
  and d.dc_type = 'inward'
  and d.deleted_at is null
  and i.declared_qty > 0
  and i.received_qty = 0
  and i.accepted_qty = 0
  and i.rejected_qty = 0
  and i.rework_qty = 0;

commit;