import connectPgSimple from 'connect-pg-simple'
import session from 'express-session'
import pg from 'pg'

export type PostgresSessionStoreOptions = {
  createTableIfMissing?: boolean
  pool?: pg.Pool
}

export function createPostgresSessionStore(
  databaseUrl: string,
  options: PostgresSessionStoreOptions = {},
): session.Store {
  const pool = options.pool ?? new pg.Pool({ connectionString: databaseUrl })
  pool.on('error', (error) => console.error('[session store] idle connection error:', error.message))
  const PostgresStore = connectPgSimple(session)
  return new PostgresStore({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: options.createTableIfMissing ?? true,
  })
}

export async function assertPostgresSessionTableReady(pool: Pick<pg.Pool, 'query'>) {
  await pool.query('SELECT sid, sess, expire FROM user_sessions LIMIT 0')
}
