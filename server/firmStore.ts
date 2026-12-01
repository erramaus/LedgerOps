import { randomUUID } from 'node:crypto'
import pg from 'pg'

export type FirmRole = 'owner' | 'bookkeeper' | 'client_viewer'
export type MembershipStatus = 'active' | 'revoked'
export type Firm = { id: string; name: string }
export type FirmUser = { id: string; issuer: string; subject: string }
export type FirmClient = { id: string; firmId: string; name: string }
export type FirmMembership = { firmId: string; userId: string; role: FirmRole; status: MembershipStatus }
export type ClientMembership = { firmId: string; clientId: string; userId: string; status: MembershipStatus }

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
    this.clients.set(client.id, client)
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
      || !['owner', 'bookkeeper', 'client_viewer'].includes(firm.role) || (requireOwner && firm.role !== 'owner') || (write && firm.role === 'client_viewer')) throw new CompanyAccessError()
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
    await this.pool.query('INSERT INTO firm_clients (id, firm_id, name) VALUES ($1, $2, $3)', [client.id, firmId, client.name])
    return client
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
