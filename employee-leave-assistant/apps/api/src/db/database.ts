import mysql from 'mysql2/promise'

// Connection settings come from apps/api/.env (see .env.example).
export const DB_NAME = process.env.DB_NAME ?? 'employee_leave_assistant'

export const connectionSettings = {
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
}

// One pool for the whole API. A pool keeps a few connections open and reuses
// them, instead of opening a new connection for every query.
export const pool = mysql.createPool({
  ...connectionSettings,
  database: DB_NAME,
  connectionLimit: 5,
})

// Fail fast at startup with a clear message if MySQL is unreachable.
export async function checkDatabaseConnection(): Promise<void> {
  try {
    await pool.query('SELECT 1 FROM conversations LIMIT 1')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Could not use MySQL database "${DB_NAME}" at ${connectionSettings.host}:${connectionSettings.port}: ${reason}. ` +
        'Check DB_* in apps/api/.env and run: npm run db:migrate',
    )
  }
}

export async function closeDatabase(): Promise<void> {
  await pool.end()
}
