/**
 * Curated local catalog of popular coding & general agents added alongside the
 * original 10 first-party engines. Zero network calls: everything here is
 * bundled locally and probed via system PATH (`where.exe` / `which`).
 *
 * - `protocol: 'acp'`      -> native Agent Client Protocol (JSON-RPC stdio) via lib/acp.mjs
 * - `protocol: 'template'` -> non-interactive CLI template via runCustomAgent
 */

export const CURATED_EXTRA_AGENTS = [
  {
    id: 'qwen',
    name: 'Qwen Code',
    label: 'Alibaba Qwen Code CLI',
    color: '#615ced',
    binary: 'qwen',
    protocol: 'acp',
    acpArgs: ['--acp'],
    loginCommand: 'qwen',
    nodeShim: ['@qwen-code', 'qwen-code', 'dist', 'cli.js'],
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    label: 'Tencent CodeBuddy Code',
    color: '#00a4ff',
    binary: 'codebuddy',
    protocol: 'acp',
    acpArgs: ['--acp'],
    loginCommand: 'codebuddy',
    nodeShim: ['@tencent-ai', 'codebuddy-code', 'dist', 'cli.js'],
  },
  {
    id: 'copilot',
    name: 'Copilot CLI',
    label: 'GitHub Copilot CLI',
    color: '#6e7681',
    binary: 'copilot',
    protocol: 'acp',
    acpArgs: ['--acp', '--stdio'],
    loginCommand: 'copilot',
    nodeShim: ['@github', 'copilot', 'index.js'],
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    label: 'Cursor CLI Agent',
    color: '#111827',
    binary: 'cursor-agent',
    protocol: 'acp',
    acpArgs: ['acp'],
    loginCommand: 'cursor-agent login',
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    label: 'AWS Kiro CLI',
    color: '#ff9900',
    binary: 'kiro-cli',
    protocol: 'acp',
    acpArgs: ['acp'],
    loginCommand: 'kiro-cli login',
  },
  {
    id: 'goose',
    name: 'Goose',
    label: 'Block Goose Agent',
    color: '#0f766e',
    binary: 'goose',
    protocol: 'acp',
    acpArgs: ['acp'],
    loginCommand: 'goose configure',
  },
  {
    id: 'cline',
    name: 'Cline CLI',
    label: 'Cline Autonomous CLI',
    color: '#f59e0b',
    binary: 'cline',
    protocol: 'acp',
    acpArgs: ['--acp'],
    loginCommand: 'cline auth',
    nodeShim: ['cline', 'dist', 'cli.mjs'],
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    label: 'Factory AI Droid CLI',
    color: '#ef4444',
    binary: 'droid',
    protocol: 'acp',
    acpArgs: ['exec', '--output-format', 'acp'],
    loginCommand: 'droid',
  },
  {
    id: 'junie',
    name: 'Junie',
    label: 'JetBrains Junie CLI',
    color: '#21d789',
    binary: 'junie',
    protocol: 'acp',
    acpArgs: ['--acp=true'],
    loginCommand: 'junie',
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    label: 'OpenClaw Personal Agent',
    color: '#dc2626',
    binary: 'openclaw',
    protocol: 'acp',
    acpArgs: ['acp'],
    loginCommand: 'openclaw status',
  },
  {
    id: 'aider',
    name: 'Aider',
    label: 'Aider Git Pair Programmer',
    color: '#14b8a6',
    binary: 'aider',
    protocol: 'template',
    templateArgs: '--message {prompt} --yes-always --no-pretty',
    loginCommand: 'aider',
  },
]

export const CURATED_AGENT_MAP = Object.fromEntries(CURATED_EXTRA_AGENTS.map((entry) => [entry.id, entry]))
export const CURATED_AGENT_IDS = CURATED_EXTRA_AGENTS.map((entry) => entry.id)
export const CURATED_ACP_IDS = CURATED_EXTRA_AGENTS.filter((entry) => entry.protocol === 'acp').map((entry) => entry.id)
export const CURATED_TEMPLATE_IDS = CURATED_EXTRA_AGENTS.filter((entry) => entry.protocol === 'template').map((entry) => entry.id)

export function curatedAgentMetaEntries() {
  return Object.fromEntries(CURATED_EXTRA_AGENTS.map((entry) => [
    entry.id,
    {
      id: entry.id,
      name: entry.name,
      label: entry.label,
      color: entry.color,
      binary: entry.binary,
      installable: false,
      protocol: entry.protocol,
      ...(entry.acpArgs ? { acpArgs: [...entry.acpArgs] } : {}),
      ...(entry.templateArgs ? { templateArgs: entry.templateArgs } : {}),
      ...(entry.loginCommand ? { loginCommand: entry.loginCommand } : {}),
      ...(entry.nodeShim ? { nodeShim: [...entry.nodeShim] } : {}),
    },
  ]))
}
