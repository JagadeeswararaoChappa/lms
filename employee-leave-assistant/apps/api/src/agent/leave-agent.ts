import { Ollama, type Message } from 'ollama'
import { callTool, getToolResultText, listTools } from '../mcp/leave-mcp-client.ts'

// Application-managed tool calling:
// phi3:mini has no native tool calling, so we ask it to reply with a small JSON
// "decision" object. Our code reads that decision, checks it, and (if it asks for
// a tool) calls the tool through MCP itself. The model never executes anything.

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? 'http://localhost:11434'
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'phi3:mini'

const MAX_TOOL_ROUNDS = 3 // max tool requests handled per chat
const MAX_INVALID_REPLIES = 2 // give up after this many unusable model replies

// Arguments the application fills in itself. The model never sees or controls them.
const TRUSTED_ARGUMENTS = ['employeeId']

const ollama = new Ollama({ host: OLLAMA_HOST })

type McpTool = Awaited<ReturnType<typeof listTools>>[number]

type AgentDecision =
  | { action: 'call_tool'; tool: string; arguments: Record<string, unknown> }
  | { action: 'final_answer'; message: string }

// JSON Schema passed to Ollama's `format` option. Ollama then constrains the
// model's output to a JSON object of this shape (we still validate it ourselves).
const DECISION_FORMAT = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['call_tool', 'final_answer'] },
    tool: { type: 'string' },
    arguments: { type: 'object' },
    message: { type: 'string' },
  },
  required: ['action'],
}

// One earlier message of the conversation, as stored in the database.
export type HistoryMessage = { role: 'user' | 'assistant'; content: string }

export async function chatWithLeaveAgent(
  message: string,
  employeeId: string,
  history: HistoryMessage[] = [],
): Promise<string> {
  await checkOllamaIsReady()

  // Discover tools from the MCP server and describe them in the system prompt.
  const mcpTools = await listTools()
  const messages: Message[] = [
    { role: 'system', content: buildSystemPrompt(mcpTools) },
    ...history.map(toModelMessage),
    { role: 'user', content: message },
  ]

  let toolRounds = 0
  let invalidReplies = 0

  // The agent loop: ask the model, act on its decision, repeat.
  while (true) {
    const rawReply = await askOllama(messages)
    messages.push({ role: 'assistant', content: rawReply })

    let decision: AgentDecision
    try {
      decision = parseDecision(rawReply)
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error)
      invalidReplies++
      console.log(`[agent] invalid model reply (${problem}): ${rawReply}`)
      if (invalidReplies >= MAX_INVALID_REPLIES) {
        throw new Error(`The model did not produce a valid response: ${problem}`)
      }
      messages.push({ role: 'user', content: `Your last reply was invalid: ${problem}. Reply with ONLY one JSON object in the required format.` })
      continue
    }

    // Business-data guard: an answer with numbers in it must be based on a tool
    // result from THIS turn, never on numbers remembered from earlier messages.
    if (decision.action === 'final_answer' && toolRounds === 0 && /\d/.test(decision.message)) {
      invalidReplies++
      console.log(`[agent] rejected final answer with numbers but no tool call: ${JSON.stringify(decision.message)}`)
      if (invalidReplies >= MAX_INVALID_REPLIES) {
        throw new Error('The model kept answering with leave numbers without calling a tool.')
      }
      messages.push({
        role: 'user',
        content: `Do not use numbers from earlier messages. Call get_leave_balance now to get the current balance, then answer this question: "${message}"`,
      })
      continue
    }

    if (decision.action === 'final_answer') {
      console.log(`[agent] final answer after ${toolRounds} tool round(s)`)
      return decision.message
    }

    if (toolRounds >= MAX_TOOL_ROUNDS) {
      throw new Error(`The agent stopped after ${MAX_TOOL_ROUNDS} tool rounds without a final answer.`)
    }
    toolRounds++

    const toolResult = await runToolRequest(decision.tool, decision.arguments, mcpTools, employeeId)
    messages.push({
      role: 'user',
      // Repeat the actual question: after several extra messages, a small model
      // otherwise loses track of which question it is answering.
      content: `${toolResult}\n\nNow reply with ONLY one JSON object: call another tool if really needed, or give the final_answer to this question: "${message}"`,
    })
  }
}

// Earlier assistant answers are stored as plain text, but in this chat the model
// always speaks JSON. Re-wrapping them as final_answer objects keeps the
// conversation consistent with the format the model must use.
function toModelMessage(historyMessage: HistoryMessage): Message {
  if (historyMessage.role === 'assistant') {
    return { role: 'assistant', content: JSON.stringify({ action: 'final_answer', message: historyMessage.content }) }
  }
  return { role: 'user', content: historyMessage.content }
}

// Fail fast with a clear message if Ollama is down or the model is missing.
async function checkOllamaIsReady(): Promise<void> {
  let installedModels: string[]
  try {
    const { models } = await ollama.list()
    installedModels = models.map((model) => model.name)
  } catch {
    throw new Error(`Ollama is not reachable at ${OLLAMA_HOST}. Start Ollama and try again.`)
  }

  const isInstalled =
    installedModels.includes(OLLAMA_MODEL) || installedModels.includes(`${OLLAMA_MODEL}:latest`)
  if (!isInstalled) {
    throw new Error(`Ollama model "${OLLAMA_MODEL}" is not installed. Install it with: ollama pull ${OLLAMA_MODEL}`)
  }
}

// Describe each MCP tool to the model, leaving out the arguments the application fills in.
function describeTool(tool: McpTool): string {
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string }>
  const modelArguments = Object.entries(properties)
    .filter(([name]) => !TRUSTED_ARGUMENTS.includes(name))
    .map(([name, property]) => `"${name}" (${property.type ?? 'any'}): ${property.description ?? ''}`)

  const argumentsText = modelArguments.length > 0 ? modelArguments.join('; ') : 'none, use {}'
  return `- ${tool.name}: ${tool.description ?? ''} Arguments: ${argumentsText}`
}

function buildSystemPrompt(mcpTools: McpTool[]): string {
  return `You are the Employee Leave Assistant. Reply with ONLY one JSON object, nothing else.

To use a tool:   {"action":"call_tool","tool":"<tool name>","arguments":{}}
To answer:       {"action":"final_answer","message":"<answer for the user>"}

Available tools:
${mcpTools.map(describeTool).join('\n')}

Rules:
- The application has already identified the current employee. Never put an employee ID in arguments.
- You can only access the current employee's own leave. If the user asks about any other employee, do not call a tool; reply with a final_answer saying you can only show their own leave balance.
- For any question about leave balances, call get_leave_balance first. Never guess numbers.
- Earlier messages in this conversation only help you understand what the user means (for example, "what about sick leave?" after a casual leave question means the user's sick leave balance).
- Never take leave numbers from earlier messages. For every question about leave, call get_leave_balance again and use the new result.
- After you receive a tool result, answer using only that result.
- If a tool result is an error, explain the problem to the user.
- For greetings or general questions, reply with final_answer directly.`
}

async function askOllama(messages: Message[]): Promise<string> {
  try {
    const response = await ollama.chat({
      model: OLLAMA_MODEL,
      messages,
      format: DECISION_FORMAT,
      options: { temperature: 0 }, // as predictable as possible
      stream: false,
    })
    return response.message.content
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Ollama request failed (model "${OLLAMA_MODEL}"): ${reason}`)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Turns the model's raw text into a checked decision. Throws if it is unusable.
function parseDecision(rawReply: string): AgentDecision {
  let data: unknown
  try {
    data = JSON.parse(rawReply)
  } catch {
    throw new Error('reply is not valid JSON')
  }
  if (!isPlainObject(data)) {
    throw new Error('reply must be a JSON object')
  }

  if (data.action === 'final_answer') {
    if (typeof data.message !== 'string' || !data.message.trim()) {
      throw new Error('final_answer needs a non-empty "message"')
    }
    return { action: 'final_answer', message: data.message.trim() }
  }

  if (data.action === 'call_tool') {
    if (typeof data.tool !== 'string' || !data.tool) {
      throw new Error('call_tool needs a "tool" name')
    }
    const args = data.arguments ?? {}
    if (!isPlainObject(args)) {
      throw new Error('"arguments" must be a JSON object')
    }
    return { action: 'call_tool', tool: data.tool, arguments: args }
  }

  throw new Error('"action" must be "call_tool" or "final_answer"')
}

// Checks one tool request from the model, runs it through MCP if allowed, and
// returns text for the model. Every outcome says clearly whether the tool ran.
async function runToolRequest(
  toolName: string,
  modelArgs: Record<string, unknown>,
  mcpTools: McpTool[],
  employeeId: string,
): Promise<string> {
  console.log(`[agent] model requested tool ${toolName}(${JSON.stringify(modelArgs)})`)

  // Only tools discovered through MCP can run. The name is only used for lookup.
  const tool = mcpTools.find((t) => t.name === toolName)
  if (!tool) {
    console.log(`[agent] refused unknown tool "${toolName}"`)
    const available = mcpTools.map((t) => t.name).join(', ')
    return `TOOL NOT EXECUTED: there is no tool named "${toolName}". Available tools: ${available}.`
  }

  // Drop anything the model said about trusted arguments, then fill them in ourselves.
  const args: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(modelArgs)) {
    if (TRUSTED_ARGUMENTS.includes(name)) {
      console.log(`[agent] ignored "${name}" supplied by the model: ${JSON.stringify(value)}`)
    } else {
      args[name] = value
    }
  }
  if (tool.inputSchema.properties && 'employeeId' in tool.inputSchema.properties) {
    args.employeeId = employeeId
  }

  const argumentsProblem = findArgumentsProblem(tool, args)
  if (argumentsProblem) {
    console.log(`[agent] refused ${toolName}: ${argumentsProblem}`)
    return `TOOL NOT EXECUTED: invalid arguments for ${toolName}: ${argumentsProblem}.`
  }

  try {
    console.log(`[agent] calling MCP tool ${toolName}(${JSON.stringify(args)})`)
    const result = await callTool(toolName, args)
    const text = getToolResultText(result)
    console.log(`[agent] MCP tool ${toolName} ${result.isError ? 'returned an error' : 'returned'}: ${JSON.stringify(text)}`)
    return result.isError ? `TOOL ERROR from ${toolName}: ${text}` : `TOOL RESULT from ${toolName}:\n${text}`
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `TOOL ERROR: the call to ${toolName} failed: ${reason}`
  }
}

// A simple check of the arguments against the tool's JSON Schema: required
// arguments, no unknown arguments, and basic types. (The MCP server also
// validates its input fully with Zod.)
function findArgumentsProblem(tool: McpTool, args: Record<string, unknown>): string | undefined {
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>

  for (const name of tool.inputSchema.required ?? []) {
    if (!(name in args)) return `missing required argument "${name}"`
  }

  for (const [name, value] of Object.entries(args)) {
    const property = properties[name]
    if (!property) return `unknown argument "${name}"`
    if (property.type && !matchesJsonType(value, property.type)) {
      return `argument "${name}" must be of type ${property.type}`
    }
  }
  return undefined
}

function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number'
    case 'integer':
      return Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    default:
      return true
  }
}
