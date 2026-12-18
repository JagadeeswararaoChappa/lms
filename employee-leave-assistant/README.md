# Employee Leave Assistant

A small learning project for understanding **MCP (Model Context Protocol)**, **AI agents**, and **LLM tool calling**.

> Current stage: multi-turn conversations stored in MySQL, on top of the React chat UI, MCP server, MCP client and Ollama agent.

## Project structure

```text
employee-leave-assistant/
├── apps/
│   ├── api/                 Node.js backend (REST API, AI agent, MCP client, MySQL)
│   │   └── src/index.ts
│   ├── leave-mcp-server/    Independent MCP server (leave tools)
│   │   └── src/index.ts
│   └── web/                 React + Vite frontend for the Leave Assistant
│       └── src/
├── package.json             npm workspaces + root scripts
└── README.md
```

This is an npm workspaces monorepo. All dependencies are installed once, from the root.

## Requirements

- Node.js **22.18 or newer** (developed with Node 24)
- npm 10+
- MySQL 8 (stores conversations)
- Ollama with `phi3:mini` installed

## Setup

```bash
npm install
cp apps/api/.env.example apps/api/.env   # then set DB_USER / DB_PASSWORD
npm run db:migrate                       # creates the database and tables
```

`apps/api/.env` holds your real settings and is git-ignored. Keep `.env.example` free of secrets: it is committed.

## Running the applications

Run each app in its own terminal, from the project root:

| App              | Command           | What it does                                    |
| ---------------- | ----------------- | ----------------------------------------------- |
| API              | `npm run dev:api` | Starts the Leave MCP server, then the API at http://localhost:3001 |
| Leave MCP server | `npm run dev:mcp` | Starts the MCP server on stdio (waits for a client) |
| Web              | `npm run dev:web` | Starts the React app at http://localhost:5173   |

Check the API is running:

```bash
curl http://localhost:3001/health
# {"status":"ok","service":"api"}
```

## API endpoints

The API contains an MCP client ([apps/api/src/mcp/leave-mcp-client.ts](apps/api/src/mcp/leave-mcp-client.ts)). On startup it launches the Leave MCP server as a child process over stdio and keeps one connection open. You don't need to start the MCP server separately. If the connection fails, the API exits with an error instead of starting.

| Endpoint                                 | What it does                                          |
| ---------------------------------------- | ----------------------------------------------------- |
| `GET /health`                            | Health check                                          |
| `GET /api/mcp/tools`                     | Lists the tools the MCP server offers (`listTools()`) |
| `GET /api/leave-balance/:employeeId`     | Calls the `get_leave_balance` tool (`callTool()`)     |
| `POST /api/agent/chat`                   | Asks the AI agent (see below)                         |
| `GET /api/conversations/:id/messages?employeeId=EMP001` | All messages of a conversation the employee owns |

```bash
curl http://localhost:3001/api/mcp/tools
curl http://localhost:3001/api/leave-balance/EMP001   # 200 { success: true, ... }
curl http://localhost:3001/api/leave-balance/EMP999   # 404 { success: false, error: ... }
```

## AI agent (Ollama)

`POST /api/agent/chat` sends a natural-language question to a local Ollama model. The code is in [apps/api/src/agent/leave-agent.ts](apps/api/src/agent/leave-agent.ts).

The default model, `phi3:mini`, has no native tool calling, so the agent manages tool calls itself. The system prompt lists the tools discovered from the MCP server and asks the model to reply with one JSON object:

```json
{ "action": "call_tool", "tool": "get_leave_balance", "arguments": {} }
{ "action": "final_answer", "message": "You have 12 casual leaves remaining." }
```

The API parses and validates that JSON, checks the tool exists in MCP, validates the arguments, fills in the trusted `employeeId` from the request, calls the tool through the MCP client, and returns the result to the model, at most 3 tool rounds per chat.

A final answer that contains numbers but was given without a tool call in that turn is rejected, and the model is told to call `get_leave_balance`. This stops it from reusing (or inventing) numbers from earlier messages.

```bash
curl -X POST http://localhost:3001/api/agent/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"How many casual leaves do I have?","employeeId":"EMP001"}'
# {"success":true,"reply":"You have 12 casual leaves remaining.","conversationId":"<uuid>"}
```

### Conversation memory (MySQL)

Send the returned `conversationId` with the next message to continue the same conversation:

```bash
curl -X POST http://localhost:3001/api/agent/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"What about sick leave?","employeeId":"EMP001","conversationId":"<uuid>"}'
```

- No `conversationId`: a new conversation is created for that employee.
- With a `conversationId`: it must belong to the same `employeeId`, otherwise the API answers `404 Conversation not found` (it never reveals that someone else's conversation exists).
- The agent receives the latest 10 exchanges (20 messages), oldest first, before the new message.
- Only successful exchanges are saved, as a question/answer pair in one transaction.

Code: [apps/api/src/conversations/conversation-service.ts](apps/api/src/conversations/conversation-service.ts) (all SQL, parameterized) and [apps/api/src/db/database.ts](apps/api/src/db/database.ts) (connection pool).

Tables (see [apps/api/db/migrations](apps/api/db/migrations)):

- `conversations`: `id` (UUID), `employee_id`, `created_at`, `updated_at`
- `messages`: `id` (auto-increment), `conversation_id` (foreign key, `ON DELETE CASCADE`), `role` (`user`/`assistant`), `content`, `created_at`

`npm run db:migrate` applies each `.sql` file in `apps/api/db/migrations` once, in name order, and records it in `schema_migrations`. To change the schema later, add a new numbered file; don't edit an applied one.

Configuration: copy `apps/api/.env.example` to `apps/api/.env`. Node loads it automatically.

| Variable       | Default                  |
| -------------- | ------------------------ |
| `OLLAMA_HOST`  | `http://localhost:11434` |
| `OLLAMA_MODEL` | `phi3:mini`              |
| `DB_HOST`      | `localhost`              |
| `DB_PORT`      | `3306`                   |
| `DB_USER`      | `root`                   |
| `DB_PASSWORD`  | (empty)                  |
| `DB_NAME`      | `employee_leave_assistant` |

The API checks MySQL and the MCP server at startup and exits with an error if either is unavailable.

The model must already be installed (`ollama list`). Models aren't downloaded automatically.

## Web chat (React)

`apps/web` is a simple chat UI ([apps/web/src/App.tsx](apps/web/src/App.tsx)). It sends each question to `POST /api/agent/chat` with `fetch`, using the temporary employee ID `EMP001`, and shows the `reply` (or the `error`) from the API.

The active `conversationId` is kept in the browser's `localStorage`, so a page refresh reloads the conversation from `GET /api/conversations/:id/messages`. **New Chat** forgets it; the next question starts a new conversation.

In development the browser only talks to the Vite server (http://localhost:5173). Vite forwards every `/api/...` request to the API at http://localhost:3001 (see `server.proxy` in [apps/web/vite.config.ts](apps/web/vite.config.ts)), so no CORS setup is needed.

Start both, in two terminals: `npm run dev:api` and `npm run dev:web`, then open http://localhost:5173.

## Leave MCP server

`apps/leave-mcp-server` is an MCP server named `employee-leave-server`. It talks over **stdio** and exposes one tool:

| Tool                | Input                         | Returns                                         |
| ------------------- | ----------------------------- | ----------------------------------------------- |
| `get_leave_balance` | `{ "employeeId": "EMP001" }`  | Casual, sick and privilege leave balance (text) |

Sample employees (in-memory): `EMP001`, `EMP002`.

Because stdout is the MCP channel, the server never uses `console.log`. Logs go to stderr via `console.error`.

### Testing with MCP Inspector

Open the Inspector UI (it starts the server for you):

```bash
npm run inspect -w apps/leave-mcp-server
```

In the browser tab: click **Connect** → **Tools** → **List Tools** → `get_leave_balance` → enter an `employeeId` → **Run Tool**.

Or test from the terminal with the Inspector CLI (run inside `apps/leave-mcp-server`):

```bash
npx @modelcontextprotocol/inspector --cli node src/index.ts --method tools/list
npx @modelcontextprotocol/inspector --cli node src/index.ts --method tools/call --tool-name get_leave_balance --tool-arg employeeId=EMP001
```

## Building

```bash
npm run build
```

This compiles each app:

- `apps/api` and `apps/leave-mcp-server`: `tsc` compiles `src/` to `dist/`. Run the compiled output with `npm run start -w apps/api` (or `-w apps/leave-mcp-server`).
- `apps/web`: type-checks and builds a production bundle into `apps/web/dist/`.

## How the TypeScript apps run in development

The `api` and `leave-mcp-server` dev scripts use `node --watch src/index.ts`. Recent Node versions can run TypeScript files directly by stripping the types, so no extra runner (like `ts-node` or `tsx`) is needed. Because of this, the code sticks to "erasable" TypeScript: no `enum`s or `namespace`s. The `erasableSyntaxOnly` compiler option enforces this.

`tsc` is still used to type-check and produce the `dist/` output.
