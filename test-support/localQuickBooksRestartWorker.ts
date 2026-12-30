import { PostgresLocalClientManagementStore } from '../server/localClientManagement.js'
import { LocalQuickBooksService } from '../server/localQuickBooks.js'
import { windowsUserTokenProtection, type LocalQuickBooksTokenProtection } from '../server/localQuickBooksTokenProtection.js'

async function main() {
  const { TEST_LEDGER_URL, TEST_MANAGER_URL, TEST_SECRET, TEST_FIRM, TEST_USER, TEST_COMPANY } = process.env
  if (!TEST_LEDGER_URL || !TEST_MANAGER_URL || !TEST_SECRET || !TEST_FIRM || !TEST_USER || !TEST_COMPANY) throw new Error('Missing fixture.')
  const manager = new PostgresLocalClientManagementStore(TEST_MANAGER_URL)
  const mockProtection: LocalQuickBooksTokenProtection = {
    protect: async (bytes) => Buffer.from(bytes.toString('base64')),
    unprotect: async (bytes) => Buffer.from(bytes.toString(), 'base64'),
  }
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin !== 'https://sandbox-quickbooks.api.intuit.com'
      || url.pathname !== '/v3/company/111/query'
      || new Headers(init?.headers).get('authorization') !== 'Bearer fictional-access-a') throw new Error('Unexpected mocked request.')
    return Response.json({ QueryResponse: { Account: [{ Id: 'persisted-in-new-process' }] } })
  }
  const service = new LocalQuickBooksService(TEST_LEDGER_URL, Buffer.from(TEST_SECRET, 'hex'), manager,
    process.platform === 'win32' ? windowsUserTokenProtection : mockProtection,
    { clientId: 'fictional-client', clientSecret: 'fictional-secret' }, fakeFetch)
  try {
    const actor = { firmId: TEST_FIRM, userId: TEST_USER, issuer: 'https://issuer.example.invalid', subject: 'fictional-owner' }
    const status = await service.status(actor, TEST_COMPANY)
    const page = await service.query(actor, TEST_COMPANY, 'Account', 1)
    const draft = await service.reviewDraft(actor, TEST_COMPANY, 'bank-1')
    const periods = await service.reconciliationHistory(actor, TEST_COMPANY, 'bank-1')
    const reviews = await service.statementReviewHistory(actor, TEST_COMPANY, '2026-01')
    const statements = await service.statementImports(actor, TEST_COMPANY, 'bank-1')
    process.stdout.write(JSON.stringify({ status, record: page.items[0]?.id, draft,
      periods: periods.events.length, reviewActions: reviews.history.map((item) => item.action), imports: statements.imports.length,
      matchEvents: statements.matches.length }))
  } finally {
    await service.close()
    await manager.close()
  }
}

main().catch(() => {
  console.error('Fictional restart verification failed; details suppressed.')
  process.exitCode = 1
})
