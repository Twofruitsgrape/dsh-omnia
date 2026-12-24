#!/usr/bin/env node
/**
 * Per-run stdio MCP bridge for an Omnia lead agent.
 * The runtime starts this file with a random capability token in its environment.
 * It exposes only team-coordination tools; filesystem work remains in the worker.
 */
import readline from 'node:readline'

const URL_BASE = process.env.OMNIA_INTERNAL_URL
const TOKEN = process.env.OMNIA_INTERNAL_TOKEN
const RUN_ID = process.env.OMNIA_RUN_ID

const tools = [
  {
    name: 'omnia_team_list',
    description: 'List the workers configured for this Omnia team, their engine, model, read/write capability and id.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'omnia_dispatch',
    description: 'Dispatch a concrete task to one configured Omnia worker. Returns immediately with a task id; the worker runs in parallel. Write tasks are placed in isolated Git worktrees.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'Worker id or name from omnia_team_list.' },
        task: { type: 'string', description: 'Self-contained task brief including expected deliverable.' },
        mode: { type: 'string', enum: ['read', 'write'], description: 'Optional mode; omitted uses the worker default. Read-only workers reject write.' },
      },
      required: ['worker', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'omnia_task_status',
    description: 'Read status and result summaries of tasks in this run. Set wait=true to wait until the selected tasks reach a terminal state.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional specific task id.' },
        wait: { type: 'boolean', description: 'Wait for queued/running tasks to settle before returning.' },
        timeoutSeconds: { type: 'number', description: 'Maximum wait, 1 to 1800 seconds.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'omnia_wait',
    description: 'Wait until all currently dispatched tasks in this lead turn settle, then return their statuses and results.',
    inputSchema: {
      type: 'object',
      properties: { timeoutSeconds: { type: 'number', description: 'Maximum wait, 1 to 1800 seconds.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'omnia_message',
    description: 'Send an additional instruction to a worker task. If the task is running, the instruction is queued and processed as a follow-up native turn; if finished, it resumes the same native session.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        message: { type: 'string', description: 'Additional instruction or follow-up question.' },
      },
      required: ['taskId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'omnia_cancel',
    description: 'Cancel a queued or running worker task.',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
]

let nextId = 1
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function callTool(name, args) {
  if (!URL_BASE || !TOKEN || !RUN_ID) throw new Error('Omnia bridge capability is incomplete')
  const response = await fetch(`${URL_BASE}/tool`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-omnia-token': TOKEN },
    body: JSON.stringify({ runId: RUN_ID, tool: name, args: args || {} }),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || !payload) throw new Error(payload?.error || `Omnia bridge HTTP ${response.status}`)
  if (payload.error) throw new Error(payload.error)
  return { content: [{ type: 'text', text: payload.text || JSON.stringify(payload.data ?? payload) }], isError: false }
}

async function handle(message) {
  const { id, method, params } = message
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'omnia-team-bridge', version: '0.1.0' } } })
    return
  }
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools } }); return }
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments)
      send({ jsonrpc: '2.0', id, result })
    } catch (error) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(error.message || error) }], isError: true } })
    }
    return
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let message
  try { message = JSON.parse(line) } catch { return }
  void handle(message).catch((error) => {
    if (message?.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error.message || error) } })
  })
})
