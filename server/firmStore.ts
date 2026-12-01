import { randomUUID } from 'node:crypto'
import pg from 'pg'

export type FirmRole = 'owner' | 'bookkeeper' | 'client_viewer'
export type MembershipStatus = 'active' | 'revoked'
export type Firm = { id: string; name: string }
export type FirmUser = { id: string; issuer: string; subject: string }
export type FirmClient = { id: string; firmId: string; name: string }
export type FirmMembership = { firmId: string; userId: string; role: FirmRole; status: MembershipStatus }
export type ClientMembership = { firmId: string; clientId: string; userId: string; status: MembershipStatus }
export type AccountType = 'business' | 'bookkeeper'
export type ManagedCompany = FirmClient & { archived: boolean; version: number }
export type ManagementContext = { firmId: string; userId: string }

export class CompanyConflictError extends Error {
  constructor() { super('Company operation conflicts with current account or company state.') }
}

export interface FirmStore {
  readonly durable: boolean
  createFirm(name: string): Promise<Firm>
  createUser(issuer: string, subject: string): Promise<FirmUser>
  findUser(issuer: string, subject: string): Promise<FirmUser | null>
  activeFirmMemberships(issuer: string, subject: string): Promise<FirmMembership[]>
  createClient(firmId: string, name: string): Promise<FirmClient>
  getClient(firmId: string, clientId: string): Promise<FirmClient | null>
  addFirmMember(firmId: string, userId: string, role: FirmRole): Promise<FirmMembership>
  setFirmMemberStatus(firmId: string, userId: string, status: MembershipStatus): Promise<void>
  addClientMember(firmId: string, clientId: string, userId: string): Promise<ClientMembership>
  setClientMemberStatus(firmId: string, clientId: string, userId: string, status: MembershipStatus): Promise<void>
  activeClientMembership(firmId: string, clientId: string, userId: string): Promise<FirmMembership | null>
  close(): Promise<void>
}

function name(value: string) {
  if (typeof value !== 'string' || value.length > 200 || !value.trim()) throw new Error('A valid name is required.')
  return value.trim()
}
export function validateOidcIdentity(value: string, limit: number) {
  if (typeof value !== 'string' || !value || value.length > limit || value !== value.trim()) throw new Error('A valid OIDC identity is required.')
  return value
}
function checkRole(role: FirmRole) {
  if (!['owner', 'bookkeeper', 'client_viewer'].includes(role)) throw new Error('Invalid firm role.')
}
function checkStatus(status: MembershipStatus) {
  if (status !== 'active' && status !== 'revoked') throw new Error('Invalid membership status.')
}
const pair = (...ids: string[]) => JSON.stringify(ids)

export class CompanyAccessError extends Error {
  constructor() { super('Active client membership and sufficient permission are required.') }
}

export class MemoryFirmStore implements FirmStore {
  readonly durable = false
  private firms = new Map<string, Firm>()
  private users = new Map<string, FirmUser>()
  private clients = new Map<string, FirmClient>()
  private firmMembers = new Map<string, FirmMembership>()
  private clientMembers = new Map<string, ClientMembership>()
  private accountTypes = new Map<string, AccountType>()
  private companyState = new Map<string, { archived: boolean; version: number }>()

  private owner(context: ManagementContext) {
    const membership = this.firmMembers.get(pair(context.firmId, context.userId))
    if (membership?.status !== 'active' || membership.role !== 'owner' || !this.firms.has(context.firmId)) throw new CompanyAccessError()
  }
  private managed(client: FirmClient): ManagedCompany {
    return { ...client, ...this.companyState.get(client.id)! }
  }
  private checkUnique(firmId: string, value: string, except?: string) {
    if ([...this.clients.values()].some((item) => item.firmId === firmId && item.id !== except && item.name.trim().toLowerCase() === value.toLowerCase())) throw new CompanyConflictError()
  }
  async setAccountType(context: ManagementContext, type: AccountType) {
    this.owner(context)
    if (type !== 'business' && type !== 'bookkeeper') throw new Error('Invalid account type.')
    const current = this.accountTypes.get(context.firmId)
    if (current && current !== type) throw new CompanyConflictError()
    if (type === 'business' && [...this.clients.values()].filter((item) => item.firmId === context.firmId && !this.companyState.get(item.id)!.archived).length > 1) throw new CompanyConflictError()
    this.accountTypes.set(context.firmId, type)
    return type
  }
  async listCompanies(context: ManagementContext) {
    this.owner(context)
    return { accountType: this.accountTypes.get(context.firmId) ?? null, companies: [...this.clients.values()]
      .filter((client) => client.firmId === context.firmId && this.clientMembers.get(pair(context.firmId, client.id, context.userId))?.status === 'active')
      .map((client) => this.managed(client)) }
  }
  async getCompany(context: ManagementContext, id: string) {
    this.owner(context)
    return this.withClientAccess(context.firmId, id, context.userId, false, () => this.managed(this.clients.get(id)!), true)
  }
  async createCompany(context: ManagementContext, value: string) {
    this.owner(context)
    const normalized = name(value)
    if (!this.accountTypes.has(context.firmId)) throw new CompanyConflictError()
    this.checkUnique(context.firmId, normalized)
    if (this.accountTypes.get(context.firmId) === 'business' && [...this.clients.values()].some((item) => item.firmId === context.firmId && !this.companyState.get(item.id)!.archived)) throw new CompanyConflictError()
    const client = { id: randomUUID(), firmId: context.firmId, name: normalized }
    this.clients.set(client.id, client)
    this.companyState.set(client.id, { archived: false, version: 1 })
    this.clientMembers.set(pair(context.firmId, client.id, context.userId), { ...context, clientId: client.id, status: 'active' })
    return this.managed(client)
  }
  async changeCompany(context: ManagementContext, id: string, version: number, change: { name: string } | { archive: true }) {
    this.owner(context)
    return this.withClientAccess(context.firmId, id, context.userId, true, () => {
      const client = this.clients.get(id)!
      const state = this.companyState.get(id)!
      if (!Number.isSafeInteger(version) || version < 1 || version >= 2147483647 || state.version !== version) throw new CompanyConflictError()
      if ('name' in change) {
        const value = name(change.name)
        this.checkUnique(context.firmId, value, id)
        client.name = value
      } else state.archived = true
      state.version++
      return this.managed(client)
    }, true)
  }

  async createFirm(value: string) {
    const firm = { id: randomUUID(), name: name(value) }
    this.firms.set(firm.id, firm)
    return { ...firm }
  }
  async createUser(issuer: string, subject: string) {
    validateOidcIdentity(issuer, 2048); validateOidcIdentity(subject, 255)
    if ([...this.users.values()].some((user) => user.issuer === issuer && user.subject === subject)) throw new Error('OIDC identity already exists.')
    const user = { id: randomUUID(), issuer, subject }
    this.users.set(user.id, user)
    return { ...user }
  }
  async findUser(issuer: string, subject: string) {
    validateOidcIdentity(issuer, 2048); validateOidcIdentity(subject, 255)
    const user = [...this.users.values()].find((item) => item.issuer === issuer && item.subject === subject)
    return user ? { ...user } : null
  }
  async activeFirmMemberships(issuer: string, subject: string) {
    const user = await this.findUser(issuer, subject)
    if (!user) return []
    return [...this.firmMembers.values()]
      .filter((member) => member.userId === user.id && member.status === 'active')
      .map((member) => ({ ...member }))
  }
  async createClient(firmId: string, value: string) {
    const client = { id: randomUUID(), firmId, name: name(value) }
    if (!this.firms.has(firmId)) throw new Error('Firm not found.')
    this.checkUnique(firmId, client.name)
    if (this.accountTypes.get(firmId) === 'business' && [...this.clients.values()].some((item) => item.firmId === firmId && !this.companyState.get(item.id)!.archived)) throw new CompanyConflictError()
    this.clients.set(client.id, client)
    this.companyState.set(client.id, { archived: false, version: 1 })
    return { ...client }
  }
  async getClient(firmId: string, clientId: string) {
    const client = this.clients.get(clientId)
    return client?.firmId === firmId ? { ...client } : null
  }
  async addFirmMember(firmId: string, userId: string, role: FirmRole) {
    checkRole(role)
    if (!this.firms.has(firmId) || !this.users.has(userId)) throw new Error('Firm or user not found.')
    const key = pair(firmId, userId)
    if (this.firmMembers.has(key)) throw new Error('Firm membership already exists.')
    const member: FirmMembership = { firmId, userId, role, status: 'active' }
    this.firmMembers.set(key, member)
    return { ...member }
  }
  async setFirmMemberStatus(firmId: string, userId: string, status: MembershipStatus) {
    checkStatus(status)
    const member = this.firmMembers.get(pair(firmId, userId))
    if (!member) throw new Error('Firm membership not found.')
    member.status = status
  }
  async addClientMember(firmId: string, clientId: string, userId: string) {
    if (this.clients.get(clientId)?.firmId !== firmId || !this.firmMembers.has(pair(firmId, userId))) throw new Error('Client or firm membership not found in this firm.')
    const key = pair(firmId, clientId, userId)
    if (this.clientMembers.has(key)) throw new Error('Client membership already exists.')
    const member: ClientMembership = { firmId, clientId, userId, status: 'active' }
    this.clientMembers.set(key, member)
    return { ...member }
  }
  async setClientMemberStatus(firmId: string, clientId: string, userId: string, status: MembershipStatus) {
    checkStatus(status)
    const member = this.clientMembers.get(pair(firmId, clientId, userId))
    if (!member) throw new Error('Client membership not found.')
    member.status = status
  }
  async activeClientMembership(firmId: string, clientId: string, userId: string) {
    const firm = this.firmMembers.get(pair(firmId, userId))
    const client = this.clientMembers.get(pair(firmId, clientId, userId))
    return firm?.status === 'active' && client?.status === 'active' && this.clients.get(clientId)?.firmId === firmId ? { ...firm } : null
  }
  withClientAccess<T>(firmId: string, clientId: string, userId: string, write: boolean, work: () => T, requireOwner = false): T {
    const firm = this.firmMembers.get(pair(firmId, userId))
    const client = this.clientMembers.get(pair(firmId, clientId, userId))
    if (firm?.status !== 'active' || client?.status !== 'active' || this.clients.get(clientId)?.firmId !== firmId
      || !['owner', 'bookkeeper', 'client_viewer'].includes(firm.role) || (requireOwner && firm.role !== 'owner') || (write && (firm.role === 'client_viewer' || this.companyState.get(clientId)?.archived))) throw new CompanyAccessError()
    return work()
  }
  async close() {}
}

export class PostgresFirmStore implements FirmStore {
  readonly durable = true
  private pool: pg.Pool
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.pool.on('error', (error) => console.error('[firm store] idle connection error:', error.message))
  }
  private async manage<T>(context: ManagementContext, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM firms WHERE id=$1 FOR UPDATE', [context.firmId])
      const owner = await client.query("SELECT firm_id FROM firm_memberships WHERE firm_id=$1 AND user_id=$2 AND role='owner' AND status='active' FOR SHARE", [context.firmId, context.userId])
      if (!owner.rowCount) throw new CompanyAccessError()
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Company transaction failed and rollback was not confirmed.')
      }
      if (error instanceof Error && 'code' in error && (error.code === '23505' || error.code === '23514')) throw new CompanyConflictError()
      throw error
    } finally { client.release() }
  }
  async setAccountType(context: ManagementContext, type: AccountType) {
    if (type !== 'business' && type !== 'bookkeeper') throw new Error('Invalid account type.')
    return this.manage(context, async (client) => {
      const result = await client.query<{ account_type: AccountType }>("UPDATE firms SET account_type=$2 WHERE id=$1 AND (account_type IS NULL OR account_type=$2) RETURNING account_type", [context.firmId, type])
      if (!result.rowCount) throw new CompanyConflictError()
      return result.rows[0].account_type
    })
  }
  async listCompanies(context: ManagementContext) {
    return this.manage(context, async (client) => {
      const firm = await client.query<{ account_type: AccountType | null }>('SELECT account_type FROM firms WHERE id=$1 FOR SHARE', [context.firmId])
      const rows = await client.query<ManagedCompany>(
        `SELECT c.id,c.firm_id AS "firmId",c.name,c.archived,c.version FROM firm_clients c
         JOIN client_memberships cm ON cm.firm_id=c.firm_id AND cm.client_id=c.id AND cm.user_id=$2 AND cm.status='active'
         WHERE c.firm_id=$1 ORDER BY c.name,c.id FOR SHARE OF c,cm`, [context.firmId, context.userId])
      return { accountType: firm.rows[0].account_type, companies: rows.rows }
    })
  }
  async getCompany(context: ManagementContext, id: string) {
    return this.manage(context, (client) => this.findManagedCompany(client, context, id, false))
  }
  private async findManagedCompany(client: pg.PoolClient, context: ManagementContext, id: string, write: boolean) {
    const result = await client.query<ManagedCompany>(
      `SELECT c.id,c.firm_id AS "firmId",c.name,c.archived,c.version FROM firm_clients c
       JOIN client_memberships cm ON cm.firm_id=c.firm_id AND cm.client_id=c.id AND cm.user_id=$3 AND cm.status='active'
       WHERE c.firm_id=$1 AND c.id=$2 AND (NOT $4::boolean OR NOT c.archived) FOR SHARE OF c,cm`, [context.firmId, id, context.userId, write])
    if (!result.rowCount) throw new CompanyAccessError()
    return result.rows[0]
  }
  async createCompany(context: ManagementContext, value: string) {
    const companyName = name(value)
    return this.manage(context, async (client) => {
      const firm = await client.query<{ account_type: AccountType | null }>('SELECT account_type FROM firms WHERE id=$1 FOR UPDATE', [context.firmId])
      if (!firm.rows[0]?.account_type) throw new CompanyConflictError()
      const result = await client.query<ManagedCompany>('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3) RETURNING id,firm_id AS "firmId",name,archived,version', [randomUUID(), context.firmId, companyName])
      await client.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [context.firmId, result.rows[0].id, context.userId])
      return result.rows[0]
    })
  }
  async changeCompany(context: ManagementContext, id: string, version: number, change: { name: string } | { archive: true }) {
    if (!Number.isSafeInteger(version) || version < 1 || version >= 2147483647) throw new CompanyConflictError()
    const newName = 'name' in change ? name(change.name) : undefined
    return this.manage(context, async (client) => {
      // Take an exclusive company lock before checking its version to serialize competing writers.
      const result = await client.query<ManagedCompany>(
        `SELECT c.id,c.firm_id AS "firmId",c.name,c.archived,c.version FROM firm_clients c
         JOIN client_memberships cm ON cm.firm_id=c.firm_id AND cm.client_id=c.id AND cm.user_id=$3 AND cm.status='active'
         WHERE c.firm_id=$1 AND c.id=$2 AND NOT c.archived FOR UPDATE OF c FOR SHARE OF cm`, [context.firmId, id, context.userId])
      if (!result.rowCount) throw new CompanyAccessError()
      if (result.rows[0].version !== version) throw new CompanyConflictError()
      const updated = await client.query<ManagedCompany>(
        'UPDATE firm_clients SET name=$3,archived=$4,version=version+1 WHERE firm_id=$1 AND id=$2 RETURNING id,firm_id AS "firmId",name,archived,version',
        [context.firmId, id, newName ?? result.rows[0].name, 'archive' in change])
      return updated.rows[0]
    })
  }
  async createFirm(value: string) {
    const firm = { id: randomUUID(), name: name(value) }
    await this.pool.query('INSERT INTO firms (id, name) VALUES ($1, $2)', [firm.id, firm.name])
    return firm
  }
  async createUser(issuer: string, subject: string) {
    validateOidcIdentity(issuer, 2048); validateOidcIdentity(subject, 255)
    const user = { id: randomUUID(), issuer, subject }
    await this.pool.query('INSERT INTO firm_users (id, oidc_issuer, oidc_subject) VALUES ($1, $2, $3)', [user.id, issuer, subject])
    return user
  }
  async findUser(issuer: string, subject: string) {
    validateOidcIdentity(issuer, 2048); validateOidcIdentity(subject, 255)
    const result = await this.pool.query<{ id: string; oidc_issuer: string; oidc_subject: string }>('SELECT id, oidc_issuer, oidc_subject FROM firm_users WHERE oidc_issuer=$1 AND oidc_subject=$2', [issuer, subject])
    const row = result.rows[0]
    return row ? { id: row.id, issuer: row.oidc_issuer, subject: row.oidc_subject } : null
  }
  async activeFirmMemberships(issuer: string, subject: string) {
    validateOidcIdentity(issuer, 2048); validateOidcIdentity(subject, 255)
    const result = await this.pool.query<{ firm_id: string; user_id: string; role: FirmRole }>(
      `SELECT fm.firm_id, fm.user_id, fm.role FROM firm_users u
       JOIN firm_memberships fm ON fm.user_id=u.id
       WHERE u.oidc_issuer=$1 AND u.oidc_subject=$2 AND fm.status='active'
       LIMIT 2`, [issuer, subject],
    )
    return result.rows.map((row) => ({ firmId: row.firm_id, userId: row.user_id, role: row.role, status: 'active' as const }))
  }
  async createClient(firmId: string, value: string) {
    const client = { id: randomUUID(), firmId, name: name(value) }
    const connection = await this.pool.connect()
    try {
      await connection.query('BEGIN')
      await connection.query('SELECT id FROM firms WHERE id=$1 FOR UPDATE', [firmId])
      await connection.query('INSERT INTO firm_clients (id, firm_id, name) VALUES ($1, $2, $3)', [client.id, firmId, client.name])
      await connection.query('COMMIT')
      return client
    } catch (error) {
      try { await connection.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Client creation failed and rollback was not confirmed.')
      }
      throw error
    } finally { connection.release() }
  }
  async getClient(firmId: string, clientId: string) {
    const result = await this.pool.query<{ id: string; firm_id: string; name: string }>('SELECT id, firm_id, name FROM firm_clients WHERE firm_id=$1 AND id=$2', [firmId, clientId])
    const row = result.rows[0]
    return row ? { id: row.id, firmId: row.firm_id, name: row.name } : null
  }
  async addFirmMember(firmId: string, userId: string, role: FirmRole) {
    checkRole(role)
    await this.pool.query("INSERT INTO firm_memberships (firm_id, user_id, role, status) VALUES ($1, $2, $3, 'active')", [firmId, userId, role])
    return { firmId, userId, role, status: 'active' as const }
  }
  async setFirmMemberStatus(firmId: string, userId: string, status: MembershipStatus) {
    checkStatus(status)
    const result = await this.pool.query('UPDATE firm_memberships SET status=$3 WHERE firm_id=$1 AND user_id=$2', [firmId, userId, status])
    if (result.rowCount !== 1) throw new Error('Firm membership not found.')
  }
  async addClientMember(firmId: string, clientId: string, userId: string) {
    await this.pool.query("INSERT INTO client_memberships (firm_id, client_id, user_id, status) VALUES ($1, $2, $3, 'active')", [firmId, clientId, userId])
    return { firmId, clientId, userId, status: 'active' as const }
  }
  async setClientMemberStatus(firmId: string, clientId: string, userId: string, status: MembershipStatus) {
    checkStatus(status)
    const result = await this.pool.query('UPDATE client_memberships SET status=$4 WHERE firm_id=$1 AND client_id=$2 AND user_id=$3', [firmId, clientId, userId, status])
    if (result.rowCount !== 1) throw new Error('Client membership not found.')
  }
  async activeClientMembership(firmId: string, clientId: string, userId: string) {
    const result = await this.pool.query<{ role: FirmRole }>(
      `SELECT fm.role FROM firm_memberships fm
       JOIN client_memberships cm ON cm.firm_id=fm.firm_id AND cm.user_id=fm.user_id
       WHERE fm.firm_id=$1 AND cm.client_id=$2 AND fm.user_id=$3 AND fm.status='active' AND cm.status='active'`,
      [firmId, clientId, userId],
    )
    return result.rows[0] ? { firmId, userId, role: result.rows[0].role, status: 'active' as const } : null
  }
  async close() { await this.pool.end() }
}
