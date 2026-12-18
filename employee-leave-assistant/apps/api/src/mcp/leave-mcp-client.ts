import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

// Resolve the MCP server's entry file relative to THIS file (not the terminal's
// current folder). This file lives in apps/api/src/mcp (or apps/api/dist/mcp
// after a build), so three levels up is the apps/ folder in both cases.
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const leaveServerPath = path.resolve(currentDir, '../../../leave-mcp-server/src/index.ts')

// The single MCP client connection shared by the whole API.
let client: Client | undefined

export async function connectToLeaveServer(): Promise<void> {
  // The transport starts the MCP server as a child process: `node <leaveServerPath>`.
  // MCP messages then travel over the child's stdin/stdout.
  // The server's stderr (its logs) is shown in this terminal.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [leaveServerPath],
  })

  const newClient = new Client({ name: 'employee-leave-api', version: '1.0.0' })

  // If the MCP server stops later (e.g. it crashes), forget the connection.
  newClient.onclose = () => {
    if (client === newClient) {
      client = undefined
      console.error('Connection to the Leave MCP server was closed.')
    }
  }

  try {
    await newClient.connect(transport)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not connect to the Leave MCP server (${leaveServerPath}): ${reason}`)
  }

  client = newClient
}

function getClient(): Client {
  if (!client) {
    throw new Error('Not connected to the Leave MCP server.')
  }
  return client
}

export async function listTools() {
  const result = await getClient().listTools()
  return result.tools
}

export async function callTool(name: string, args: Record<string, unknown>) {
  return getClient().callTool({ name, arguments: args })
}

// A tool result is a list of content blocks. Join the text blocks into one string.
export function getToolResultText(result: Awaited<ReturnType<typeof callTool>>): string {
  return result.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

export async function closeLeaveClient(): Promise<void> {
  const connectedClient = client
  client = undefined
  // Closing the client closes the child's stdin, which tells the MCP server to exit.
  await connectedClient?.close()
}
