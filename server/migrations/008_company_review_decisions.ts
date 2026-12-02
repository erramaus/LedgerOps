import type { Migration } from '../migrations.js'

export const companyReviewDecisionsMigration: Migration = {
  version: 8,
  name: 'company_review_decisions',
  up: `
    CREATE TABLE firm_review_decisions (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      finding_id text NOT NULL CHECK (length(btrim(finding_id)) BETWEEN 1 AND 300),
      evidence_fingerprint text NOT NULL CHECK (length(btrim(evidence_fingerprint)) BETWEEN 1 AND 128),
      decision text NOT NULL CHECK (decision IN ('open', 'reviewing', 'dismissed', 'reopened')),
      version integer NOT NULL CHECK (version > 0),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, company_id, finding_id),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT
    );
    CREATE INDEX firm_review_decisions_company_updated
      ON firm_review_decisions (firm_id, company_id, updated_at, finding_id);

    CREATE TABLE firm_review_decision_audit (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      finding_id text NOT NULL,
      actor_id uuid NOT NULL,
      action text NOT NULL CHECK (action = 'review.decide'),
      previous_version integer NOT NULL CHECK (previous_version > 0),
      resulting_version integer NOT NULL CHECK (resulting_version = previous_version + 1),
      evidence_fingerprint text NOT NULL CHECK (length(btrim(evidence_fingerprint)) BETWEEN 1 AND 128),
      previous_decision text NOT NULL CHECK (previous_decision IN ('open', 'reviewing', 'dismissed', 'reopened')),
      decision text NOT NULL CHECK (decision IN ('reviewing', 'dismissed', 'reopened')),
      reason text CHECK (reason IS NULL OR length(reason) <= 2000),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT firm_review_decision_audit_record_fk
        FOREIGN KEY (firm_id, company_id, finding_id)
        REFERENCES firm_review_decisions (firm_id, company_id, finding_id) ON DELETE RESTRICT,
      CONSTRAINT firm_review_decision_audit_firm_actor_fk
        FOREIGN KEY (firm_id, actor_id)
        REFERENCES firm_memberships (firm_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT firm_review_decision_audit_version_uq
        UNIQUE (firm_id, company_id, finding_id, resulting_version),
      CONSTRAINT firm_review_decision_audit_dismissal_ck
        CHECK (decision <> 'dismissed' OR (reason IS NOT NULL AND length(btrim(reason)) > 0))
    );
    CREATE INDEX firm_review_decision_audit_history
      ON firm_review_decision_audit (firm_id, company_id, finding_id, resulting_version);

    CREATE FUNCTION ledgerops_reject_firm_review_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      RAISE EXCEPTION 'firm review decision audit is append-only' USING ERRCODE='55000';
    END;
    $function$;
    CREATE TRIGGER firm_review_decision_audit_append_only
      BEFORE UPDATE OR DELETE ON firm_review_decision_audit
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_firm_review_audit_mutation();
    CREATE TRIGGER firm_review_decision_audit_truncate_guard
      BEFORE TRUNCATE ON firm_review_decision_audit
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_firm_review_audit_mutation();
  `,
}
