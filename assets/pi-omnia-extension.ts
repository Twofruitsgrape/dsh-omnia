/**
 * Per-run Pi extension injected by dsh-Omnia for a team lead turn.
 * No global Pi settings are modified. Capability values come from the child env.
 */
export default function omniaPiExtension(pi: any) {
  const base = process.env.OMNIA_INTERNAL_URL
  const token = process.env.OMNIA_INTERNAL_TOKEN
  const runId = process.env.OMNIA_RUN_ID

  async function call(tool: string, args: Record<string, unknown>) {
    if (!base || !token || !runId) throw new Error('Omnia bridge capability is incomplete')
    const response = await fetch(`${base}/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-omnia-token': token },
      body: JSON.stringify({ runId, tool, args }),
    })
    const payload: any = await response.json().catch(() => null)
    if (!response.ok || !payload) throw new Error(payload?.error || `Omnia bridge HTTP ${response.status}`)
    if (payload.error) throw new Error(payload.error)
    return payload
  }

  function register(name: string, label: string, description: string, parameters: any) {
    pi.registerTool({
      name,
      label,
      description,
      promptSnippet: description,
      promptGuidelines: [`Use ${name} for Omnia team coordination. It is the real bridge to other native agent workers; describe-only delegation does not execute.`],
      parameters,
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          const payload = await call(name, params || {})
          return { content: [{ type: 'text', text: payload.text || JSON.stringify(payload.data ?? payload) }], details: { ok: true } }
        } catch (error: any) {
          return { content: [{ type: 'text', text: `Omnia error: ${error?.message || error}` }], details: { ok: false }, isError: true }
        }
      },
    })
  }

  register('omnia_team_list', 'Omnia roster', 'List configured Omnia workers with id, engine, model and read/write mode.', { type: 'object', properties: {}, additionalProperties: false })
  register('omnia_dispatch', 'Omnia dispatch', 'Dispatch a task to a configured Omnia worker; returns a task id immediately and runs in parallel. Write tasks use isolated Git worktrees.', {
    type: 'object',
    properties: {
      worker: { type: 'string', description: 'Worker id or name from omnia_team_list.' },
      task: { type: 'string', description: 'Self-contained brief and expected deliverable.' },
      mode: { type: 'string', enum: ['read', 'write'] },
    },
    required: ['worker', 'task'],
    additionalProperties: false,
  })
  register('omnia_task_status', 'Omnia task status', 'Read task statuses and results. Set wait=true to wait for tasks to settle.', {
    type: 'object',
    properties: { taskId: { type: 'string' }, wait: { type: 'boolean' }, timeoutSeconds: { type: 'number' } },
    additionalProperties: false,
  })
  register('omnia_wait', 'Omnia wait', 'Wait for all dispatched tasks in this lead turn, then return results.', {
    type: 'object', properties: { timeoutSeconds: { type: 'number' } }, additionalProperties: false,
  })
  register('omnia_message', 'Omnia message', 'Queue a follow-up for a running task or resume a finished worker session with a focused instruction.', {
    type: 'object', properties: { taskId: { type: 'string' }, message: { type: 'string' } }, required: ['taskId', 'message'], additionalProperties: false,
  })
  register('omnia_cancel', 'Omnia cancel', 'Cancel a queued or running task.', {
    type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false,
  })
}
