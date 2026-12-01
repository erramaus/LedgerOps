import type { Migration } from '../migrations.js'

export const firmClientRequestsMigration: Migration = {
  version: 6,
  name: 'firm_client_requests',
  up: `
    CREATE TABLE firm_client_requests (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      question text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 4000),
      status text NOT NULL CHECK (status IN ('Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Completed', 'Needs Follow-Up')),
      version integer NOT NULL CHECK (version > 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (firm_id, client_id, id),
      FOREIGN KEY (firm_id, client_id) REFERENCES firm_clients(firm_id, id)
    );
    CREATE INDEX firm_client_requests_scope ON firm_client_requests(firm_id, client_id, created_at, id);
    CREATE TABLE firm_request_documents (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      request_id uuid NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 500),
      document_type text NOT NULL CHECK (document_type IN ('Receipt', 'Bank Statement', 'Credit Card Statement', 'Vendor Invoice', 'Customer Invoice', 'Tax Document', 'Other Supporting Document')),
      document_date date,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (firm_id, client_id, request_id, id),
      FOREIGN KEY (firm_id, client_id, request_id) REFERENCES firm_client_requests(firm_id, client_id, id)
    );
    CREATE TABLE firm_request_messages (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      request_id uuid NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      message text NOT NULL CHECK (length(btrim(message)) BETWEEN 1 AND 4000),
      actor_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (firm_id, client_id, request_id, id),
      FOREIGN KEY (firm_id, client_id, request_id) REFERENCES firm_client_requests(firm_id, client_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    CREATE INDEX firm_request_documents_scope ON firm_request_documents(firm_id, client_id, request_id, request_version, id);
    CREATE INDEX firm_request_messages_scope ON firm_request_messages(firm_id, client_id, request_id, request_version, id);
    CREATE TABLE firm_request_message_documents (
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      request_id uuid NOT NULL,
      message_id uuid NOT NULL,
      document_id uuid NOT NULL,
      PRIMARY KEY (message_id, document_id),
      FOREIGN KEY (firm_id, client_id, request_id, message_id) REFERENCES firm_request_messages(firm_id, client_id, request_id, id),
      FOREIGN KEY (firm_id, client_id, request_id, document_id) REFERENCES firm_request_documents(firm_id, client_id, request_id, id)
    );
    CREATE TABLE firm_request_activity (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      client_id uuid NOT NULL,
      request_id uuid NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      kind text NOT NULL CHECK (kind IN ('created', 'status-changed', 'message-added', 'document-added')),
      actor_id uuid NOT NULL,
      snapshot jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (firm_id, client_id, request_id, request_version),
      FOREIGN KEY (firm_id, client_id, request_id) REFERENCES firm_client_requests(firm_id, client_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    CREATE FUNCTION ledgerops_reject_firm_request_activity_mutation() RETURNS trigger
    LANGUAGE plpgsql AS $function$
    BEGIN RAISE EXCEPTION 'firm_request_activity is append-only'; END;
    $function$;
    CREATE TRIGGER firm_request_activity_append_only BEFORE UPDATE OR DELETE ON firm_request_activity
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_firm_request_activity_mutation();
    CREATE TRIGGER firm_request_activity_truncate_guard BEFORE TRUNCATE ON firm_request_activity
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_firm_request_activity_mutation();
  `,
}
