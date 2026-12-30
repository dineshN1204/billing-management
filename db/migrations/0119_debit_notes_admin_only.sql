-- Record debit notes and voiding them are restricted to organization admins.
--
-- 0118 allowed any role that can write ('admin' or 'staff') to record a
-- debit note via app_private.can_write. The business rule is now stricter:
-- only the organization admin (the owner) may add or void debit amounts.
-- Staff and viewers keep read access through list_debit_notes; the sidebar
-- and page buttons hide the record actions for non-admins, and this
-- migration enforces the same rule at the RPC boundary so a direct API
-- call cannot bypass the UI.

create or replace function public.create_debit_note(
  p_org uuid,
  p_customer uuid,
  p_bill_id uuid,
  p_debit_date date,
  p_amount numeric,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.is_org_member(p_org) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found', jsonb_build_object('customer_id', p_customer));
  end if;
  if not app_private.is_org_admin(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'only an admin can record debit notes');
  end if;
  if not exists (
    select 1 from public.customers c
    where c.id = p_customer and c.organization_id = p_org and c.deleted_at is null
  ) then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'customer not found', jsonb_build_object('customer_id', p_customer));
  end if;
  if p_amount is null or p_amount <= 0 then
    perform app_private.raise_validation('amount', 'must be more than zero');
  end if;
  if p_debit_date is null then
    perform app_private.raise_validation('debit_date', 'is required');
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    perform app_private.raise_validation('reason', 'is required');
  end if;
  if char_length(p_reason) > 2000 then
    perform app_private.raise_validation('reason', 'is too long');
  end if;
  if p_bill_id is not null then
    if not exists (
      select 1 from public.bills b
      where b.id = p_bill_id and b.organization_id = p_org and b.deleted_at is null
    ) then
      perform app_private.raise_validation('bill_id', 'does not exist in this organization');
    end if;
  end if;

  insert into public.debit_notes (organization_id, customer_id, bill_id, debit_date, amount, reason, created_by)
  values (p_org, p_customer, p_bill_id, p_debit_date, p_amount, p_reason, v_uid)
  returning id into v_id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_CREATE_DEBIT_NOTE', 'debit_notes', v_id,
    jsonb_build_object(
      'customer_id', p_customer,
      'bill_id', p_bill_id,
      'debit_date', p_debit_date,
      'amount', p_amount,
      'reason', p_reason
    )
  );

  return jsonb_build_object(
    'id', v_id,
    'customer_id', p_customer,
    'bill_id', p_bill_id,
    'debit_date', p_debit_date,
    'amount', p_amount,
    'reason', p_reason
  );
end;
$$;

revoke all on function public.create_debit_note(uuid, uuid, uuid, date, numeric, text) from public, anonymous;
grant execute on function public.create_debit_note(uuid, uuid, uuid, date, numeric, text) to authenticated;

create or replace function public.void_debit_note(
  p_org uuid,
  p_debit_note_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.debit_notes;
begin
  if v_uid is null then
    perform app_private.raise_error('PT401', 'UNAUTHENTICATED', 'authentication required');
  end if;
  if not app_private.is_org_admin(p_org) then
    perform app_private.raise_error('PT403', 'FORBIDDEN', 'only an admin can void debit notes');
  end if;

  select * into v_row
  from public.debit_notes
  where id = p_debit_note_id and organization_id = p_org
  for update;
  if v_row.id is null then
    perform app_private.raise_error('PT404', 'NOT_FOUND', 'debit note not found', jsonb_build_object('debit_note_id', p_debit_note_id));
  end if;
  if v_row.voided_at is not null then
    return jsonb_build_object('id', v_row.id, 'already_voided', true);
  end if;

  update public.debit_notes
  set voided_at = now(), voided_by = v_uid
  where id = v_row.id;

  insert into public.audit_logs (organization_id, actor_id, action, table_name, record_id, metadata)
  values (
    p_org, v_uid, 'RPC_VOID_DEBIT_NOTE', 'debit_notes', v_row.id,
    jsonb_build_object('amount', v_row.amount, 'reason', p_reason)
  );

  return jsonb_build_object('id', v_row.id, 'voided_amount', v_row.amount, 'already_voided', false);
end;
$$;

revoke all on function public.void_debit_note(uuid, uuid, text) from public, anonymous;
grant execute on function public.void_debit_note(uuid, uuid, text) to authenticated;

-- Ask the Data API (PostgREST) to rebuild its schema cache so the replaced
-- functions are served immediately instead of lingering as stale-cache 404s
-- on computes that predate this migration.
notify pgrst, 'reload schema';
