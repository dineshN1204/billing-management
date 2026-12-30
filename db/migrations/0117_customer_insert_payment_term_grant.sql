-- Fix: customers.payment_term_days was added by 0083 with an UPDATE grant but no
-- INSERT grant, so any INSERT that names the column (even to set NULL) is
-- rejected with column-level permission denied → 403 → "You do not have
-- permission for this action." CustomerForm always sends payment_term_days on
-- insert, so customer creation is broken for everyone, including admin/staff.
--
-- Apply to DATABASE_URL_TEST first, then production deliberately.
-- After applying, refresh the PostgREST schema cache:
--   select pg_notify('pgrst', 'reload schema');

grant insert (payment_term_days) on public.customers to authenticated;
