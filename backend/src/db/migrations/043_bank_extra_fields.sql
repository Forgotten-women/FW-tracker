-- Extended bank and payment account metadata (Tag, BIC/SWIFT, Account Type,
-- Currency, Transfer Method/Notes, Bank Address, Recipient Address).

ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS payment_tag TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS swift_bic TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS account_type TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS account_currency TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS transfer_method TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS transfer_notes TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS bank_address TEXT;
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS recipient_address TEXT;
