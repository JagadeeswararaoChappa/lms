import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chatWithLeaveAgent, OLLAMA_MODEL } from './agent/leave-agent.ts'
import {
  CONVERSATION_ID_PATTERN,
  createConversation,
  getAllMessages,
  getOwnedConversation,
  getRecentHistory,
  saveExchange,
} from './conversations/conversation-service.ts'
import { checkDatabaseConnection, closeDatabase } from './db/database.ts'
import {
  callTool,
  closeLeaveClient,
  connectToLeaveServer,
  getToolResultText,
  listTools,
} from './mcp/leave-mcp-client.ts'

const PORT = Number(process.env.PORT ?? 3001)
const EMPLOYEE_ID_PATTERN = /^[A-Za-z0-9]{1,20}$/
const MAX_MESSAGE_LENGTH = 1000
const MAX_BODY_BYTES = 10_000

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

// GET /api/mcp/tools
async function handleListTools(response: ServerResponse): Promise<void> {
  const tools = await listTools()
  sendJson(response, 200, {
    tools: tools.map((tool) => ({ name: tool.name, description: tool.description })),
  })
}

// GET /api/leave-balance/:employeeId
async function handleLeaveBalance(response: ServerResponse, employeeId: string): Promise<void> {
  if (!employeeId) {
    sendJson(response, 400, { success: false, error: 'employeeId is required, e.g. /api/leave-balance/EMP001' })
    return
  }
  if (!EMPLOYEE_ID_PATTERN.test(employeeId)) {
    sendJson(response, 400, { success: false, error: 'employeeId must be 1-20 letters or digits' })
    return
  }

  const result = await callTool('get_leave_balance', { employeeId })
  const text = getToolResultText(result)

  // isError means the tool ran but reported a problem (here: unknown employee).
  if (result.isError) {
    sendJson(response, 404, { success: false, employeeId, error: text })
    return
  }

  sendJson(response, 200, { success: true, employeeId, leaveBalance: text })
}

// Reads the request body and parses it as JSON. Returns undefined if it is not valid JSON.
async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > MAX_BODY_BYTES) return undefined
  }
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

// POST /api/agent/chat  { "message": "...", "employeeId": "EMP001", "conversationId"?: "<uuid>" }
async function handleAgentChat(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJsonBody(request)
  if (typeof body !== 'object' || body === null) {
    sendJson(response, 400, { success: false, error: 'Request body must be JSON: { "message": "...", "employeeId": "EMP001" }' })
    return
  }

  const { message, employeeId, conversationId } = body as {
    message?: unknown
    employeeId?: unknown
    conversationId?: unknown
  }

  if (typeof message !== 'string' || !message.trim()) {
    sendJson(response, 400, { success: false, error: 'message is required and must be a non-empty string' })
    return
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    sendJson(response, 400, { success: false, error: `message must be at most ${MAX_MESSAGE_LENGTH} characters` })
    return
  }
  if (typeof employeeId !== 'string' || !EMPLOYEE_ID_PATTERN.test(employeeId)) {
    sendJson(response, 400, { success: false, error: 'employeeId is required and must be 1-20 letters or digits' })
    return
  }

  if (conversationId !== undefined && (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId))) {
    sendJson(response, 400, { success: false, error: 'conversationId must be a UUID returned by this API' })
    return
  }

  // No conversationId: start a new conversation. Otherwise load it, but only if
  // it belongs to this employee (someone else's conversation looks "not found").
  let activeConversationId: string
  if (conversationId === undefined) {
    activeConversationId = (await createConversation(employeeId)).id
  } else {
    const conversation = await getOwnedConversation(conversationId, employeeId)
    if (!conversation) {
      sendJson(response, 404, { success: false, error: 'Conversation not found' })
      return
    }
    activeConversationId = conversation.id
  }

  const history = await getRecentHistory(activeConversationId)

  let reply: string
  try {
    reply = await chatWithLeaveAgent(message.trim(), employeeId, history)
  } catch (error) {
    // Ollama is down, the model is missing or unsuitable, or the loop hit its limit.
    const reason = error instanceof Error ? error.message : String(error)
    console.error('[agent] failed:', reason)
    sendJson(response, 503, { success: false, error: reason })
    return
  }

  // Only successful exchanges are stored, so the history always has question/answer pairs.
  await saveExchange(activeConversationId, message.trim(), reply)
  sendJson(response, 200, { success: true, reply, conversationId: activeConversationId })
}

// GET /api/conversations/:conversationId/messages?employeeId=EMP001
async function handleConversationMessages(response: ServerResponse, conversationId: string, employeeId: string): Promise<void> {
  if (!EMPLOYEE_ID_PATTERN.test(employeeId)) {
    sendJson(response, 400, { success: false, error: 'employeeId query parameter is required and must be 1-20 letters or digits' })
    return
  }
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    sendJson(response, 400, { success: false, error: 'conversationId must be a UUID' })
    return
  }

  const conversation = await getOwnedConversation(conversationId, employeeId)
  if (!conversation) {
    sendJson(response, 404, { success: false, error: 'Conversation not found' })
    return
  }

  const messages = await getAllMessages(conversation.id)
  sendJson(response, 200, { success: true, conversationId: conversation.id, messages })
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost')

  if (request.method === 'GET' && pathname === '/health') {
    sendJson(response, 200, { status: 'ok', service: 'api' })
    return
  }

  if (request.method === 'GET' && pathname === '/api/mcp/tools') {
    await handleListTools(response)
    return
  }

  // Matches /api/leave-balance, /api/leave-balance/ and /api/leave-balance/EMP001
  const leaveBalanceMatch = pathname.match(/^\/api\/leave-balance(?:\/(.*))?$/)
  if (request.method === 'GET' && leaveBalanceMatch) {
    await handleLeaveBalance(response, leaveBalanceMatch[1] ?? '')
    return
  }

  if (request.method === 'POST' && pathname === '/api/agent/chat') {
    await handleAgentChat(request, response)
    return
  }

  const conversationMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/)
  if (request.method === 'GET' && conversationMatch) {
    await handleConversationMessages(response, conversationMatch[1], searchParams.get('employeeId') ?? '')
    return
  }

  sendJson(response, 404, { error: 'Not found' })
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error: unknown) => {
    // Unexpected failures end up here: MCP protocol/connection problems or database errors.
    console.error('Request failed:', error)
    sendJson(response, 500, { success: false, error: 'The request failed on the server. See the API log for details.' })
  })
})

let isShuttingDown = false

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return
  isShuttingDown = true
  console.log(`${signal} received. Shutting down...`)

  // 1. Stop accepting new HTTP requests (waits for in-flight ones to finish).
  await new Promise<void>((resolve) => server.close(() => resolve()))
  // 2. Close the MCP connection; the MCP server child process then exits.
  await closeLeaveClient()
  // 3. Close the MySQL connections.
  await closeDatabase()

  console.log('API stopped.')
}

async function start(): Promise<void> {
  try {
    await checkDatabaseConnection()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    console.error('API not started because the database is unavailable.')
    process.exit(1)
  }
  console.log('Connected to MySQL.')

  try {
    await connectToLeaveServer()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    console.error('API not started because the Leave MCP server is unavailable.')
    process.exit(1)
  }
  console.log('Connected to the Leave MCP server.')

  server.listen(PORT, () => {
    console.log(`API running at http://localhost:${PORT} (agent model: ${OLLAMA_MODEL})`)
  })

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

start()
