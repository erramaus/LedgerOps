import type { Migration } from '../migrations.js'

export const clientRequestsMigration: Migration = {
  version: 4,
  name: 'client_requests',
  up: `
    CREATE TABLE client_requests (
      id uuid PRIMARY KEY,
      source text NOT NULL CHECK (source IN ('demo', 'quickbooks')),
      client_id text NOT NULL CHECK (length(client_id) > 0),
      status text NOT NULL CHECK (status IN ('Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Completed', 'Needs Follow-Up')),
      version integer NOT NULL CHECK (version > 0),
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (id, source, client_id)
    );
    CREATE INDEX client_requests_scope ON client_requests (source, client_id, updated_at);
    CREATE TABLE client_request_messages (
      id uuid PRIMARY KEY,
      request_id uuid NOT NULL,
      source text NOT NULL,
      client_id text NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      sender text NOT NULL CHECK (sender IN ('Bookkeeper', 'Simulated Client', 'Recorded Client')),
      message text NOT NULL CHECK (length(message) > 0),
      document_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(document_ids) = 'array'),
      actor_id text,
      actor_label text,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (request_id, source, client_id) REFERENCES client_requests (id, source, client_id)
    );
    CREATE INDEX client_request_messages_scope ON client_request_messages (source, client_id, request_id, created_at);
    CREATE TABLE client_request_documents (
      id uuid PRIMARY KEY,
      request_id uuid NOT NULL,
      source text NOT NULL,
      client_id text NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (request_id, source, client_id) REFERENCES client_requests (id, source, client_id)
    );
    CREATE INDEX client_request_documents_scope ON client_request_documents (source, client_id, request_id, created_at);
    CREATE TABLE client_documents (
      id uuid PRIMARY KEY,
      source text NOT NULL CHECK (source IN ('demo', 'quickbooks')),
      client_id text NOT NULL CHECK (length(client_id) > 0),
      version integer NOT NULL CHECK (version > 0),
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (id, source, client_id)
    );
    CREATE INDEX client_documents_scope ON client_documents (source, client_id, updated_at);
    CREATE TABLE client_document_activity (
      id uuid PRIMARY KEY,
      document_id uuid NOT NULL,
      source text NOT NULL,
      client_id text NOT NULL,
      document_version integer NOT NULL CHECK (document_version > 0),
      snapshot jsonb NOT NULL,
      actor_id text,
      actor_label text,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (document_id, document_version),
      FOREIGN KEY (document_id, source, client_id) REFERENCES client_documents (id, source, client_id)
    );
    CREATE INDEX client_document_activity_scope ON client_document_activity (source, client_id, document_id, created_at);
    CREATE TABLE client_request_activity (
      id uuid PRIMARY KEY,
      request_id uuid NOT NULL,
      source text NOT NULL,
      client_id text NOT NULL,
      request_version integer NOT NULL CHECK (request_version > 0),
      kind text NOT NULL CHECK (kind IN ('created', 'status-changed', 'message-added', 'document-added', 'document-updated')),
      snapshot jsonb NOT NULL,
      detail jsonb,
      actor_id text,
      actor_label text,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (request_id, request_version),
      FOREIGN KEY (request_id, source, client_id) REFERENCES client_requests (id, source, client_id)
    );
    CREATE INDEX client_request_activity_scope ON client_request_activity (source, client_id, request_id, created_at);
    CREATE FUNCTION ledgerops_reject_client_request_activity_mutation() RETURNS trigger
    LANGUAGE plpgsql AS $function$
    BEGIN
      RAISE EXCEPTION 'client_request_activity is append-only';
      RETURN OLD;
    END;
    $function$;
    CREATE TRIGGER client_request_activity_append_only BEFORE UPDATE OR DELETE ON client_request_activity
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_client_request_activity_mutation();
    CREATE TRIGGER client_request_activity_truncate_guard BEFORE TRUNCATE ON client_request_activity
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_client_request_activity_mutation();
    CREATE TRIGGER client_document_activity_append_only BEFORE UPDATE OR DELETE ON client_document_activity
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_client_request_activity_mutation();
    CREATE TRIGGER client_document_activity_truncate_guard BEFORE TRUNCATE ON client_document_activity
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_client_request_activity_mutation();
  `,
}
