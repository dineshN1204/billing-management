-- ---------------------------------------------------------------------------
-- 0105 - organization bank details
--
-- What this changes
-- -----------------
-- 1. Three new columns on the organizations table so every workspace can store
--    its bank account information. These are printed in the bottom-left of
--    every bill PDF and on-screen preview.
--
-- 2. Columns:
--     bank_name   - Name of the bank (e.g. "City Union Bank")
--     bank_account_number - Account number (e.g. "289711010000155")
--     bank_ifsc   - IFSC / branch code (e.g. "UBIN0828971")
--     bank_branch  - Branch name (e.g. "Ondipudhur")
--
-- What is deliberately left alone
-- -------------------------------
-- - No existing organization row is changed other than adding the columns.
-- - No default values are set: the fields are null until an admin sets them.
-- - The fields are optional so existing bills continue to render without
--   blank space until an admin populates them.

begin;

-- ---------------------------------------------------------------------------
-- 1. The bank-detail columns
-- ---------------------------------------------------------------------------

alter table public.organizations add column if not exists bank_name text;
alter table public.organizations add column if not exists bank_account_number text;
alter table public.organizations add column if not exists bank_ifsc text;
alter table public.organizations add column if not exists bank_branch text;

comment on column public.organizations.bank_name is
  'Name of the bank. Printed bottom-left on every invoice PDF and on-screen preview.';
comment on column public.organizations.bank_account_number is
  'Bank account number. Printed bottom-left on every invoice PDF and on-screen preview.';
comment on column public.organizations.bank_ifsc is
  'IFSC / branch code. Printed bottom-left on every invoice PDF and on-screen preview.';
comment on column public.organizations.bank_branch is
  'Branch name. Printed bottom-left on every invoice PDF and on-screen preview.';

-- ---------------------------------------------------------------------------
-- 2. Length limits, mirroring the existing columns
-- ---------------------------------------------------------------------------

alter table public.organizations drop constraint if exists organizations_bank_name_check;
alter table public.organizations add constraint organizations_bank_name_check
  check (bank_name is null or char_length(btrim(bank_name)) <= 100);

alter table public.organizations drop constraint if exists organizations_bank_account_number_check;
alter table public.organizations add constraint organizations_bank_account_number_check
  check (bank_account_number is null or char_length(btrim(bank_account_number)) <= 32);

alter table public.organizations drop constraint if exists organizations_bank_ifsc_check;
alter table public.organizations add constraint organizations_bank_ifsc_check
  check (bank_ifsc is null or char_length(btrim(bank_ifsc)) <= 15);

alter table public.organizations drop constraint if exists organizations_bank_branch_check;
alter table public.organizations add constraint organizations_bank_branch_check
  check (bank_branch is null or char_length(btrim(bank_branch)) <= 100);

-- ---------------------------------------------------------------------------
-- 3. Grant the update rights to the new columns, exactly like payment_term_days
-- ---------------------------------------------------------------------------

grant update (bank_name, bank_account_number, bank_ifsc, bank_branch, bank_account_name) on public.organizations to authenticated;

-- The A/c Name column was added separately during testing; add it to the migration
-- for completeness so it's part of the reproducible schema.
alter table public.organizations add column if not exists bank_account_name text;
alter table public.organizations drop constraint if exists organizations_bank_account_name_check;
alter table public.organizations add constraint organizations_bank_account_name_check
  check (bank_account_name is null or char_length(btrim(bank_account_name)) <= 100);
comment on column public.organizations.bank_account_name is
  'A/c Name printed bottom-left on every invoice PDF and on-screen preview.';
grant update (bank_account_name) on public.organizations to authenticated;

commit;