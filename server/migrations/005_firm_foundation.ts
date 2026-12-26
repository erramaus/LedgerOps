import type { Migration } from '../migrations.js'

export const firmFoundationMigration: Migration = {
  version: 5,
  name: 'firm_foundation',
  up: `
    CREATE TABLE firms (
      id uuid PRIMARY KEY,
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE firm_users (
      id uuid PRIMARY KEY,
      oidc_issuer text NOT NULL CHECK (length(oidc_issuer) BETWEEN 1 AND 2048 AND oidc_issuer = btrim(oidc_issuer)),
      oidc_subject text NOT NULL CHECK (length(oidc_subject) BETWEEN 1 AND 255 AND oidc_subject = btrim(oidc_subject)),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (oidc_issuer, oidc_subject)
    );
    CREATE TABLE firm_memberships (
      firm_id uuid NOT NULL REFERENCES firms(id),
      user_id uuid NOT NULL REFERENCES firm_users(id),
      role text NOT NULL CHECK (role IN ('owner', 'bookkeeper', 'client_viewer')),
      status text NOT NULL CHECK (status IN ('active', 'revoked')),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, user_id)
    );
    CREATE INDEX firm_memberships_user ON firm_memberships (user_id, status, firm_id);
    CREATE TABLE firm_clients (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL REFERENCES firms(id),
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (firm_id, id)
    );
    CREATE INDEX firm_clients_firm ON firm_clients (firm_id, name, id);
    CREATE TABLE client_memberships (
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      user_id uuid NOT NULL,
      status text NOT NULL CHECK (status IN ('active', 'revoked')),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, client_id, user_id),
      FOREIGN KEY (firm_id, client_id) REFERENCES firm_clients(firm_id, id),
      FOREIGN KEY (firm_id, user_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    CREATE INDEX client_memberships_user ON client_memberships (firm_id, user_id, status, client_id);
  `,
}
