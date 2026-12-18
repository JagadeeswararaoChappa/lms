import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod/v4'
import { leaveBalances } from './data/leave-data.ts'

// IMPORTANT: stdout is the MCP communication channel.
// Never use console.log here. Use console.error for logging (it goes to stderr).

function createLeaveServer(): McpServer {
  const server = new McpServer({ name: 'employee-leave-server', version: '1.0.0' })

  server.registerTool(
    'get_leave_balance',
    {
      title: 'Get Leave Balance',
      description:
        'Get the remaining leave balance (casual, sick and privilege leave) for an employee by their employee ID.',
      inputSchema: z.object({
        employeeId: z
          .string()
          .trim()
          .min(1, 'employeeId must not be empty')
          .describe('The employee ID, for example EMP001'),
      }),
    },
    async ({ employeeId }) => {
      const balance = leaveBalances[employeeId.toUpperCase()]

      if (!balance) {
        return {
          content: [{ type: 'text', text: `No employee found with ID "${employeeId}".` }],
          isError: true,
        }
      }

      const text = [
        `Leave balance for ${employeeId.toUpperCase()}:`,
        `- Casual Leave: ${balance.casualLeave}`,
        `- Sick Leave: ${balance.sickLeave}`,
        `- Privilege Leave: ${balance.privilegeLeave}`,
      ].join('\n')

      return { content: [{ type: 'text', text }] }
    },
  )

  return server
}

// serveStdio reads MCP requests from stdin and writes responses to stdout.
// It keeps the process running until the client closes the connection.
const handle = serveStdio(createLeaveServer)
console.error('employee-leave-server is running on stdio')

process.on('SIGINT', async () => {
  await handle.close()
  process.exit(0)
})
