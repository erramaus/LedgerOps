import type { Pool } from 'pg'
import { assertMigrationsCurrent } from './migrations.js'
import { assertPostgresSessionTableReady } from './sessionStore.js'

export async function assertProductionDatabaseReady(pool: Pool) {
  await assertMigrationsCurrent(pool)
  await assertPostgresSessionTableReady(pool)
}
