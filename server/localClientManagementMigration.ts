import type { Migration } from './migrations.js'

// Applied only when provisioning a fresh local accounting workspace.
export const localClientManagementMigration: Migration = {
  version: 16,
  name: 'local_client_management',
  up: `
    ALTER TABLE firm_clients
      ADD COLUMN contact_name text NOT NULL DEFAULT '' CHECK (length(contact_name) <= 200),
      ADD COLUMN email text NOT NULL DEFAULT '' CHECK (length(email) <= 254),
      ADD COLUMN phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 64),
      ADD COLUMN business_type text NOT NULL DEFAULT '' CHECK (length(business_type) <= 100),
      ADD COLUMN notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
      ADD COLUMN accounting_software text NOT NULL DEFAULT 'none'
        CHECK (accounting_software IN ('quickbooks_online', 'xero', 'other', 'none'));
  `,
}
