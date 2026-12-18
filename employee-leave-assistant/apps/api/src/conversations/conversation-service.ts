import { randomUUID } from 'node:crypto'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { pool } from '../db/database.ts'

// All conversation SQL lives here. Every query uses ? placeholders, so values
// are sent separately from the SQL text and can never change the query itself.

export type MessageRole = 'user' | 'assistant'

export type Conversation = {
  id: string
  employeeId: string
  createdAt: Date
  updatedAt: Date
}

export type StoredMessage = {
  role: MessageRole
  content: string
  createdAt: Date
}

// How much history the agent sees: the latest 10 exchanges (user + assistant).
const HISTORY_EXCHANGES = 10

export const CONVERSATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function createConversation(employeeId: string): Promise<Conversation> {
  const id = randomUUID()
  await pool.execute('INSERT INTO conversations (id, employee_id) VALUES (?, ?)', [id, employeeId])
  const conversation = await getConversation(id)
  if (!conversation) throw new Error(`Conversation ${id} was not saved`)
  return conversation
}

export async function getConversation(id: string): Promise<Conversation | undefined> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT id, employee_id, created_at, updated_at FROM conversations WHERE id = ?',
    [id],
  )
  const row = rows[0]
  if (!row) return undefined
  return { id: row.id, employeeId: row.employee_id, createdAt: row.created_at, updatedAt: row.updated_at }
}

// Returns the conversation only if it exists AND belongs to this employee.
// Callers treat "someone else's" exactly like "not found", so the API never
// reveals that another employee's conversation exists.
export async function getOwnedConversation(id: string, employeeId: string): Promise<Conversation | undefined> {
  const conversation = await getConversation(id)
  if (!conversation || conversation.employeeId !== employeeId) return undefined
  return conversation
}

// Saves one question and its answer together: either both are stored or neither.
export async function saveExchange(conversationId: string, userMessage: string, assistantReply: string): Promise<void> {
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    await connection.execute<ResultSetHeader>(
      'INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?), (?, ?, ?)',
      [conversationId, 'user', userMessage, conversationId, 'assistant', assistantReply],
    )
    await connection.execute('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [conversationId])
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}

// The latest 10 exchanges, oldest first, for the agent's context.
export async function getRecentHistory(conversationId: string): Promise<StoredMessage[]> {
  // Take the newest rows (DESC + LIMIT), then flip them back into chronological order.
  // The LIMIT is a fixed number from our code, so it is safe to put in the SQL text.
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT role, content, created_at FROM messages
     WHERE conversation_id = ?
     ORDER BY id DESC
     LIMIT ${HISTORY_EXCHANGES * 2}`,
    [conversationId],
  )
  return rows.reverse().map(toStoredMessage)
}

// Every message of a conversation, oldest first (used to restore the chat in the browser).
export async function getAllMessages(conversationId: string): Promise<StoredMessage[]> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id',
    [conversationId],
  )
  return rows.map(toStoredMessage)
}

function toStoredMessage(row: RowDataPacket): StoredMessage {
  return { role: row.role, content: row.content, createdAt: row.created_at }
}
