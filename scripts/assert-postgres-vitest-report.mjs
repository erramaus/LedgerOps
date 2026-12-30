import { readFile } from 'node:fs/promises'

const reportPath = process.argv[2]
if (!reportPath) {
  console.error('A Vitest JSON report path is required.')
  process.exit(1)
}

let report
try {
  report = JSON.parse(await readFile(reportPath, 'utf8'))
} catch {
  console.error('The Vitest JSON report is missing or invalid.')
  process.exit(1)
}

if (report.numFailedTests !== 0 || report.numPassedTests < 1) {
  console.error('PostgreSQL storage tests did not complete successfully.')
  process.exit(1)
}
if (report.numPendingTests !== 0) {
  console.error('PostgreSQL storage tests were skipped; refusing a partial result.')
  process.exit(1)
}

const testResults = report.testResults ?? []
const assertions = testResults.flatMap((result) => result.assertionResults ?? [])
const onboardingSuite = testResults.find((result) =>
  typeof result?.name === 'string' && result.name.includes('localClientManagement.postgres.test.ts'))
if (!onboardingSuite?.assertionResults?.some((test) =>
  test.title === 'persists two isolated client profiles and archives without deleting them' && test.status === 'passed')) {
  console.error('Required PostgreSQL local client onboarding coverage did not pass.')
  process.exit(1)
}
const sandboxSuite = testResults.find((result) =>
  typeof result?.name === 'string' && result.name.includes('localQuickBooks.postgres.test.ts'))
if (!sandboxSuite?.assertionResults?.some((test) =>
  test.title === 'isolates two Sandbox connections across restart, refresh, authorization changes, and revocation' && test.status === 'passed')) {
  console.error('Required PostgreSQL local Sandbox isolation coverage did not pass.')
  process.exit(1)
}
// The suite path is matched because Vitest JSON shape may vary by reporter/version.
const authorizedSuite = testResults.find((result) => {
  const name = typeof result?.name === 'string' ? result.name : ''
  return name.includes('postgresAuthorizedReviewStore.test.ts')
})
if (!authorizedSuite) {
  console.error('Required PostgreSQL authorized-review suite was not executed.')
  process.exit(1)
}
const authorizedAssertions = authorizedSuite.assertionResults ?? []
if (authorizedAssertions.length !== 7 || authorizedAssertions.some((test) => test.status !== 'passed')) {
  console.error('Required PostgreSQL authorized-review coverage did not fully pass.')
  process.exit(1)
}
const requiredAuthorizedTitles = [
  'enforces company ownership, active grants and archived write restrictions',
  'records complete append-only scoped audit alongside the decision',
  'serializes competing writes and rejects stale duplicate operations',
  'rolls back the decision when audit insertion fails',
  'rejects invalid and stale evidence and malformed decisions without mutation',
  'holds authorization and archive row locks until commit',
  'waits for a concurrent revocation and denies the subsequent decision',
]
for (const title of requiredAuthorizedTitles) {
  if (!authorizedAssertions.some((test) => test.title === title && test.status === 'passed')) {
    console.error(`Required PostgreSQL authorized review test did not pass: ${title}.`)
    process.exit(1)
  }
}
const companyReviewSuite = testResults.find((result) =>
  typeof result?.name === 'string' && result.name.includes('companyReviewDecisionStore.test.ts'))
if (!companyReviewSuite) {
  console.error('Required authenticated company-review PostgreSQL suite was not executed.')
  process.exit(1)
}
const companyReviewAssertions = companyReviewSuite.assertionResults ?? []
const requiredCompanyReviewTitles = [
  'requires an opaque server-session actor and active firm and company membership',
  'rejects cross-company and cross-firm scope substitution',
  'allows authorized archived reads but denies all archived-company writes',
  'persists versioned decision and complete immutable company-scoped audit',
  'allows exactly one concurrent update and rejects duplicate stale operations',
  'rolls back decision changes when audit insertion fails',
  'rejects stale evidence, invalid decisions and invalid versions without writes',
  'holds firm, company grant and archive locks through commit, and checks prior revocations',
]
if (companyReviewAssertions.length !== requiredCompanyReviewTitles.length
  || companyReviewAssertions.some((test) => test.status !== 'passed')
  || requiredCompanyReviewTitles.some((title) => !companyReviewAssertions.some((test) => test.title === title && test.status === 'passed'))) {
  console.error('Required authenticated company-review PostgreSQL coverage did not fully pass.')
  process.exit(1)
}
const passed = (ancestor, title) => assertions.some((test) =>
  test.status === 'passed'
  && test.ancestorTitles?.includes('storage contract: postgres')
  && test.ancestorTitles?.includes(ancestor)
  && test.title === title)

const updateCases = [
  ['demo entries', 'updates with the matching version and rejects stale or impossible versions'],
  ['demo journals', 'updates with the matching version and rejects stale or impossible versions'],
  ['demo payments', 'updates with the matching version and rejects stale or impossible versions'],
  ['demo workpapers', 'updates with the matching version and rejects stale or impossible versions'],
  ['reconciliations (source-scoped)', 'creates, reads, lists by source and client, and enforces versions'],
  ['month end (source-scoped)', 'creates, reads, lists by source and client, and enforces versions'],
]

for (const [store, title] of updateCases) {
  if (!passed(store, title)) {
    console.error(`Required PostgreSQL update/version test did not pass for ${store}.`)
    process.exit(1)
  }
}

const restartTitle = 'keeps records after the store instances are recreated (simulated restart)'
for (const store of ['demo entries', 'demo journals', 'demo payments', 'demo workpapers', 'reconciliations (source-scoped)', 'month end (source-scoped)']) {
  if (!passed(store, restartTitle)) {
    console.error(`Required PostgreSQL persistence test did not pass for ${store}.`)
    process.exit(1)
  }
}

if (!passed('demo reset', 'rolls back completely when a seed record cannot be restored')) {
  console.error('The required PostgreSQL demo-reset rollback test did not pass.')
  process.exit(1)
}

const reviewStoreTests = [
  'keeps append-only decisions across recreated store instances and enforces client/source isolation',
  'serializes competing writes and rejects stale concurrent versions',
  'rejects invalid client identifiers at the database boundary',
]
for (const title of reviewStoreTests) {
  if (!assertions.some((test) =>
    test.status === 'passed'
    && test.ancestorTitles?.includes('PostgreSQL review decision store')
    && test.title === title)) {
    console.error(`Required PostgreSQL review-decision test did not pass: ${title}.`)
    process.exit(1)
  }
}

const migrationTests = [
  'keeps production readiness checks read-only when migration history is absent',
  'creates the baseline schema on an empty schema and is idempotent',
  'upgrades migrations 001 and 002 to 003 without changing existing records',
  'diagnoses a SQL failure with its migration and SQLSTATE, then rolls back',
  'rolls back successful diagnostic migration execution without creating tables',
  'detects an altered checksum for an already-applied migration without changing the schema',
  'detects an altered checksum for migration 002 without changing its schema',
  'applies migrations 008–012 to a populated 001–007 schema without changing existing records or checksums',
  'applies migrations 009–012 to an existing 001–008 schema without changing prior migration checksums',
  'locks posting with a validated database constraint while preserving prior migration checksums',
  'uses pinned security-definer functions for privilege-safe authorization row locks',
  'rolls back migration 009 on a conflicting pre-existing relation without changing migrations 001–008',
  'rolls back migration 008 on a conflicting pre-existing relation without recording or changing migrations 001–007',
  'serializes concurrent migration processes using the database advisory lock',
  'adopts compatible legacy tables and preserves records',
  'rejects an incompatible existing table without altering it or recording the baseline',
  'rejects a compatible-looking table with a missing required index without adding it',
  'rejects an incompatible migration tracking table without changing it',
  'rejects an incompatible pre-existing review decision table without altering it',
]
for (const title of migrationTests) {
  if (!assertions.some((test) =>
    test.status === 'passed'
    && test.ancestorTitles?.includes('PostgreSQL versioned migrations')
    && test.title === title)) {
    console.error(`Required PostgreSQL migration test did not pass: ${title}.`)
    process.exit(1)
  }
}

for (const title of [
  'migrates, seeds once, persists scoped rules and guards immutable activity',
  'refuses pre-existing incompatible automation tables without changing them',
  'rolls back a rule write if its activity cannot be recorded',
]) {
  if (!assertions.some((test) =>
    test.status === 'passed'
    && test.ancestorTitles?.includes('PostgreSQL automation rule storage')
    && test.title === title)) {
    console.error(`Required PostgreSQL automation rule test did not pass: ${title}.`)
    process.exit(1)
  }
}

const companyLedgerSuite = testResults.find((result) =>
  typeof result?.name === 'string' && result.name.includes('companyLedgerPostgres.test.ts'))
if (!companyLedgerSuite) {
  console.error('Required company-ledger PostgreSQL suite was not executed.')
  process.exit(1)
}
const companyLedgerAssertions = companyLedgerSuite.assertionResults ?? []
const requiredCompanyLedgerTitles = [
  'keeps company ownership composite and rejects a line referencing another company account',
  'requires balanced posted journals and enforces the approved maximum total',
  'posts balanced journals and rejects subsequent header or line mutation',
  'serializes competing optimistic versions and rejects the stale update',
  'requires active owners or explicitly granted bookkeepers for ledger writes',
  'rolls back a ledger mutation if its atomic audit row is missing',
  'keeps audit append-only and prohibits hard deletion of ledger records',
  'blocks period close while drafts remain and requires reasons and owner approval to reopen',
  'requires exact reversals and refuses writes after company archival',
]
if (companyLedgerAssertions.length !== requiredCompanyLedgerTitles.length
  || companyLedgerAssertions.some((test) => test.status !== 'passed')
  || requiredCompanyLedgerTitles.some((title) => !companyLedgerAssertions.some((test) => test.title === title && test.status === 'passed'))) {
  console.error('Required company-ledger PostgreSQL coverage did not fully pass.')
  process.exit(1)
}

const companyLedgerServiceSuite = testResults.find((result) =>
  typeof result?.name === 'string' && result.name.includes('companyLedgerService.test.ts'))
if (!companyLedgerServiceSuite) {
  console.error('Required company-ledger service PostgreSQL suite was not executed.')
  process.exit(1)
}
const companyLedgerServiceAssertions = companyLedgerServiceSuite.assertionResults ?? []
const requiredCompanyLedgerServiceTitles = [
  'manages local accounts through authenticated API transactions with isolation, audit, and reference protection',
  'persists authenticated API drafts with authorization, CSRF, audit and revocation',
  'uses verified session names without rewriting older audit events',
  'paginates and searches all scoped audit events without losing equal timestamps',
  'rejects missing, bypass-only, and expired authentication sessions',
  'rejects invalid journal dates and impossible history cursors before database access',
  'grants read-only access without write permission',
  'provisions calendar months idempotently and audits configurable fiscal-year settings',
  'creates, validates, edits, paginates, and soft-deletes drafts with audit and optimistic versions',
  'searches journal history across pages within the authorized company',
  'upgrades an existing local draft without changing its lines or audit',
  'reserves references and moves drafts only between open periods with audit',
  'rejects unbalanced, invalid, stale-period, and cross-company draft commands',
  'rejects revoked company grants and serializes concurrent edits',
  'forces direct SQL through signed, company-scoped RLS and rechecks revocation',
  'allows a signed owner direct SQL write only when it includes the required audit row',
  'enforces viewer write denial and binds row/audit actors to the signed identity',
  'prevents bookkeepers from changing owner-only ledger settings through direct SQL',
  'blocks posting through the application database role and prevents that role dropping the lockout',
]
if (companyLedgerServiceAssertions.length !== requiredCompanyLedgerServiceTitles.length
  || companyLedgerServiceAssertions.some((test) => test.status !== 'passed')
  || requiredCompanyLedgerServiceTitles.some((title) =>
    !companyLedgerServiceAssertions.some((test) => test.title === title && test.status === 'passed'))) {
  console.error('Required company-ledger service PostgreSQL coverage did not fully pass.')
  process.exit(1)
}

for (const title of [
  'upgrades 003 without changing existing records and persists scoped request history',
  'rejects competing request updates across recreated store connections',
  'returns an HTTP version conflict for competing PostgreSQL request updates',
  'rolls back a request change when history insertion fails',
  'refuses pre-existing conflicting tables without changing them or migration history',
]) {
  if (!assertions.some((test) => test.status === 'passed'
    && test.ancestorTitles?.includes('PostgreSQL client request storage') && test.title === title)) {
    console.error(`Required PostgreSQL client request test did not pass: ${title}.`)
    process.exit(1)
  }
}

for (const [suite, titles] of [
  ['firm foundation contract: postgres', [
    'creates firms, clients and issuer-qualified users without automatic memberships',
    'rejects duplicates, invalid membership values and missing references',
    'enforces same-firm references and revocation for every role',
  ]],
  ['PostgreSQL firm foundation migration', [
    'rejects invalid owner provisioning without creating records',
    'serializes concurrent duplicate owner provisioning',
    'preserves owner login across server and PostgreSQL session store recreation',
    'provisions an existing firm owner atomically without reactivating memberships',
    'upgrades 004 without importing or altering existing demo and request data',
    'rolls back migration 005 when a later table conflicts',
    'allows only one concurrent duplicate membership assignment',
    'enforces foreign keys, uniqueness and membership checks at the database boundary',
    'persists memberships across recreated store connections',
  ]],
  ['firm client request contract: postgres', [
    'saves scoped requests, documents, messages and versioned history',
    'validates business rules and preserves history on rejected changes',
    'rejects unauthorized clients and guessed or indirect identifiers',
    'enforces read-only roles and both membership revocations',
    'requires an owner when the trusted context requests owner-only access',
    'serializes competing writes and rejects stale versions',
    'denies access after revocation and allows it again only after explicit reactivation',
  ]],
  ['firm request shared business rules', [
    'validates UUIDs, text and exact version boundaries',
    'allows supported status changes but never completion',
    'validates message document references and document dates',
  ]],
  ['PostgreSQL firm-owned request constraints', [
    'upgrades 005 without importing legacy requests',
    'rolls back migration 006 when an existing later table conflicts',
    'enforces composite ownership, unique IDs and append-only history',
    'rolls back the request, message and version when history insertion fails',
    'waits for a concurrent revocation and denies the subsequent write',
    'holds membership locks until an already-authorized write commits',
  ]],
  ['PostgreSQL authenticated company requests API', [
    'binds a real session to transactional company access and concurrent updates',
    'rolls back API writes when activity insertion fails',
    'rechecks the owner role inside the transaction after the session check',
  ]],
  ['company management contract: postgres', [
    'supports one active business company and preserves archived request history',
    'supports bookkeepers, ownership grants, duplicate prevention and revocation',
    'serializes competing creations and versioned updates',
    'refuses business configuration when existing companies exceed the active limit',
  ]],
  ['PostgreSQL company management constraints', [
    'upgrades 006 without changing company ownership, grants or request history',
    'waits for an archive to commit before denying a request write',
    'enforces company ownership, normalized names and business limits at the database boundary',
    'rolls back company creation when its owner grant fails',
    'rolls back migration 007 on pre-existing duplicate names',
  ]],
]) {
  for (const title of titles) {
    if (!assertions.some((test) => test.status === 'passed'
      && test.ancestorTitles?.includes(suite) && test.title === title)) {
      console.error(`Required PostgreSQL firm foundation test did not pass: ${title}.`)
      process.exit(1)
    }
  }
}

console.log(`Verified ${report.numPassedTests} PostgreSQL storage, migration, review-decision, automation, client request, and firm foundation tests passed with no skips.`)
