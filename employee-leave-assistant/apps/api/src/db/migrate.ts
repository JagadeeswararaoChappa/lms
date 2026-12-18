// Applies the SQL files in apps/api/db/migrations, in name order, once each.
// Run with: npm run db:migrate
//
// Applied file names are recorded in the schema_migrations table, so running
// this again only applies new files. Never edit a file that was already applied;
// add a new numbered file instead.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import mysql, { type RowDataPacket } from 'mysql2/promise'
import { connectionSettings, DB_NAME } from './database.ts'

// This file is in apps/api/src/db (or apps/api/dist/db after a build).
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(currentDir, '../../db/migrations')

async function migrate(): Promise<void> {
  // A database name can't be a query parameter, so only allow safe characters.
  if (!/^[A-Za-z0-9_]+$/.test(DB_NAME)) {
    throw new Error(`DB_NAME "${DB_NAME}" may only contain letters, digits and underscores`)
  }

  // multipleStatements lets one SQL file contain several statements.
  // Only this script uses it; the API's pool does not.
  const connection = await mysql.createConnection({ ...connectionSettings, multipleStatements: true })

  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
    )
    await connection.query(`USE \`${DB_NAME}\``)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       VARCHAR(255) NOT NULL PRIMARY KEY,
        applied_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      )`)

    const [rows] = await connection.query<RowDataPacket[]>('SELECT name FROM schema_migrations')
    const applied = new Set(rows.map((row) => row.name as string))

    const files = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort()
    let count = 0

    for (const file of files) {
      if (applied.has(file)) continue
      console.log(`Applying ${file}...`)
      const sql = await readFile(path.join(migrationsDir, file), 'utf8')
      await connection.query(sql)
      await connection.execute('INSERT INTO schema_migrations (name) VALUES (?)', [file])
      count++
    }

    console.log(count > 0 ? `Applied ${count} migration(s) to "${DB_NAME}".` : `"${DB_NAME}" is up to date.`)
  } finally {
    await connection.end()
  }
}

migrate().catch((error: unknown) => {
  console.error('Migration failed:', error instanceof Error ? error.message : error)
  process.exit(1)
})
