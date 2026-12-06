-- 0079: backfill inward accepted_qty from declared_qty
--
-- Migration 0078 adds a before-insert trigger that mirrors declared_qty into
-- accepted_qty for inward documents ("the quantity typed on the Material details
-- form is treated as the accepted quantity"). Inward lines created before that
-- trigger - or whose accepted_qty was cleared by a later update - may have
-- accepted_qty = 0 while declared_qty holds the received quantity.
--
-- Job progress (dc_job_progress), outward machining input
-- (dc_inward_line_unmachined), and the outward "accepted there" figure all read
-- accepted_qty, so they report 0 until this is backfilled.
--
-- Only lines whose accepted_qty is null or zero are touched; a partial receipt
-- (accepted_qty > 0 but less than declared_qty) is left as-is.

begin;

update public.dc_items i
set accepted_qty = i.declared_qty
from public.dc_documents d
where d.id = i.dc_id
  and d.organization_id = i.organization_id
  and d.dc_type = 'inward'
  and d.deleted_at is null
  and (i.accepted_qty is null or i.accepted_qty = 0)
  and i.declared_qty > 0;

commit;