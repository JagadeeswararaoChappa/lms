import { useEffect, useRef, useState, type FormEvent } from 'react'

// Temporary until authentication exists: every request is made as this employee.
const EMPLOYEE_ID = 'EMP001'

// The active conversation is remembered in the browser so a refresh can restore it.
const CONVERSATION_STORAGE_KEY = 'leaveAssistant.conversationId'

type ChatMessage = {
  role: 'user' | 'assistant'
  text: string
}

// Shapes returned by the API (see apps/api/src/index.ts).
type ApiError = { success: false; error: string }
type ChatResponse = { success: true; reply: string; conversationId: string } | ApiError
type MessagesResponse = { success: true; messages: { role: ChatMessage['role']; content: string }[] } | ApiError

// Calls the API and returns its JSON body, or throws an Error with a readable message.
// `failurePrefix` says what was being attempted, e.g. "The assistant could not answer".
async function callApi<T extends { success: boolean }>(url: string, failurePrefix: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.')
  }

  // If the API is down, the Vite proxy answers with an error page instead of JSON.
  let data: T | ApiError | undefined
  try {
    data = (await response.json()) as T | ApiError
  } catch {
    data = undefined
  }

  if (!data) {
    throw new Error(`The API is not available (HTTP ${response.status}). Is it running on port 3001?`)
  }
  if (!response.ok || !data.success) {
    const reason = 'error' in data ? data.error : `HTTP ${response.status}`
    throw new ApiRequestError(`${failurePrefix}: ${reason}`, response.status)
  }
  return data as T
}

class ApiRequestError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

// Sends one question to the existing AI agent and returns its reply.
async function askAgent(message: string, conversationId: string | null) {
  const data = await callApi<Extract<ChatResponse, { success: true }>>('/api/agent/chat', 'The assistant could not answer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, employeeId: EMPLOYEE_ID, conversationId: conversationId ?? undefined }),
  })
  return { reply: data.reply, conversationId: data.conversationId }
}

// Loads every message of a saved conversation.
async function loadConversation(conversationId: string): Promise<ChatMessage[]> {
  const url = `/api/conversations/${encodeURIComponent(conversationId)}/messages?employeeId=${EMPLOYEE_ID}`
  const data = await callApi<Extract<MessagesResponse, { success: true }>>(url, 'Could not restore your conversation')
  return data.messages.map((message) => ({ role: message.role, text: message.content }))
}

function App() {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState('')
  const [conversationId, setConversationId] = useState<string | null>(() =>
    localStorage.getItem(CONVERSATION_STORAGE_KEY),
  )
  // True only while the saved conversation is being loaded after a page refresh.
  const [isRestoring, setIsRestoring] = useState(conversationId !== null)
  const listEndRef = useRef<HTMLDivElement>(null)
  const isBusy = isLoading || isRestoring

  // On first load, bring back the conversation saved in this browser (if any).
  useEffect(() => {
    const savedId = localStorage.getItem(CONVERSATION_STORAGE_KEY)
    if (!savedId) return

    let cancelled = false // React StrictMode runs effects twice in development
    loadConversation(savedId)
      .then((savedMessages) => {
        if (!cancelled) setMessages(savedMessages)
      })
      .catch((restoreError: unknown) => {
        if (cancelled) return
        if (restoreError instanceof ApiRequestError && restoreError.status === 404) {
          // The conversation no longer exists (or isn't ours): just start fresh.
          forgetConversation()
        } else {
          setError(restoreError instanceof Error ? restoreError.message : String(restoreError))
        }
      })
      .finally(() => {
        if (!cancelled) setIsRestoring(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Keep the newest message in view.
  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, isLoading])

  function rememberConversation(id: string) {
    setConversationId(id)
    localStorage.setItem(CONVERSATION_STORAGE_KEY, id)
  }

  function forgetConversation() {
    setConversationId(null)
    localStorage.removeItem(CONVERSATION_STORAGE_KEY)
  }

  // New Chat: the next question is sent without a conversationId, so the API starts a new one.
  function handleNewChat() {
    forgetConversation()
    setMessages([])
    setError('')
    setInput('')
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    const question = input.trim()
    if (!question || isBusy) return // blocks empty and duplicate submissions

    setMessages((previous) => [...previous, { role: 'user', text: question }])
    setInput('')
    setError('')
    setIsLoading(true)

    try {
      const result = await askAgent(question, conversationId)
      rememberConversation(result.conversationId)
      setMessages((previous) => [...previous, { role: 'assistant', text: result.reply }])
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="app">
      <header className="header">
        <h1>Employee Leave Assistant</h1>
        <div className="header-actions">
          <span className="employee">Signed in as {EMPLOYEE_ID}</span>
          <button type="button" className="new-chat" onClick={handleNewChat} disabled={isBusy}>
            New Chat
          </button>
        </div>
      </header>

      <main className="messages">
        <p className="welcome">
          Hi! Ask me about your leave, for example "How many casual leaves do I have?"
        </p>

        {messages.map((message, index) => (
          <div key={index} className={`message ${message.role}`}>
            {message.text}
          </div>
        ))}

        {isRestoring && <div className="message assistant loading">Loading your conversation…</div>}
        {isLoading && <div className="message assistant loading">Thinking…</div>}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div ref={listEndRef} />
      </main>

      {/* A form gives us "Enter to send" for free. */}
      <form className="composer" onSubmit={handleSubmit}>
        <input
          type="text"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Type your question…"
          maxLength={1000}
          aria-label="Your question"
          autoFocus
        />
        <button type="submit" disabled={isBusy || !input.trim()}>
          {isLoading ? 'Sending…' : 'Send'}
        </button>
      </form>
    </div>
  )
}

export default App
