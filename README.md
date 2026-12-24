# dsh-Omnia

[English](./README.md) · [简体中文](./README.zh-CN.md)

**Multi-Agent Collaboration & Team Hub for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).**

Orchestrate **21 local AI coding agents** — plus any custom **ACP** or CLI agent — inside one native DSH interface while preserving each agent's own login, native protocol, prompt cache, reasoning effort, and tools.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/DSH-0.3.x%20%7C%200.4.x-4d6bfe.svg)](#compatibility)
[![Version](https://img.shields.io/badge/version-0.3.0-green.svg)](#install)

![Omnia Overview & Local Token Usage Heatmap](./assets/screenshots/overview.png)

---

## Why dsh-Omnia?

Most multi-agent wrappers flatten every CLI into one lowest-common-denominator protocol, losing prompt cache, reasoning controls, sandbox/permission modes, or risking account flags. **dsh-Omnia takes a native-first hybrid approach**:

- **21 Built-in Local Agents + Custom ACP/CLI**: Auto-detects **DSH, Claude Code, Pi, OpenCode, Codex, Antigravity, Gemini CLI, Hermes, Kimi CLI, Qoder CLI, Qwen Code, CodeBuddy, Copilot CLI, Cursor Agent, Kiro CLI, Goose, Cline CLI, Factory Droid, Junie, OpenClaw, and Aider**, all with embedded offline official brand marks.
- **Native Protocol Persistence**: Keeps warm persistent pools for **Claude Code** (`--input-format stream-json`) and **Codex** (`codex app-server` JSON-RPC 2.0) to preserve thread context and prompt caching without spawning redundant cold processes.
- **True Multi-Agent Team Mode**: Configure a Lead Agent + up to 8 member agents directly inside the composer popover. Each member keeps its own **Agent, searchable Model picker, Thinking/Effort level, and inline Role** (presets or custom). Save reusable team templates in one click.
- **Human-in-the-Loop Planning Gate**: In team mode, the lead confirms role assignments with you before dispatching parallel workers (`DISPATCH_GATE`), preventing runaway unintended edits.
- **Git Worktree Write Isolation**: Read-only members share the workspace; write tasks execute in isolated Git worktrees (`omnia/<taskId>` branches). Inspect diffs and explicitly approve merge or discard before anything touches your main branch.
- **Delta Cross-Engine Handoff**: Switch agents mid-conversation at any time. Switching back resumes the original thread and replays only missed messages so earlier prompt cache stays intact.
- **Native Timeline Projection**: Streams live reasoning/thinking summaries and expandable tool-call cards directly into DSH's native chat timeline — no duplicate execution.
- **Global Install & Auto Update Check**: Checks system global versions (6h TTL cache) and installs/updates directly in the system environment so running the CLI outside DSH uses the same latest version.
- **Pure-Local Token Usage Heatmap**: GitHub-style 365-day heatmap combining Omnia's local ledger with strictly read-only offline backfill from **Pi, OpenCode (`opencode.db`), DSH (`.dsh-usage-ledger.json`), CodeBuddy, Claude Code, and Codex**. Zero network uploads, zero double-counting.
- **Account Safety Guard**: Cross-process serialized provider lockfile + default cooldown, zero auto-retries on rate-limit/auth/quota errors, never reads or copies credentials/cookies/API keys.

## Screenshots

| Overview & Token Heatmap | Team Picker (Inline Roles & Templates) | Agents & Global Updates |
|---|---|---|
| ![Overview](./assets/screenshots/overview.png) | ![Team Picker](./assets/screenshots/team-picker.png) | ![Agents](./assets/screenshots/agents.png) |

## Install

### DSH Desktop (Recommended)

```bash
dsh plugin --profile desktop add github:Twofruitsgrape/dsh-omnia
```

### DSH Web

```bash
dsh plugin --profile web add github:Twofruitsgrape/dsh-omnia
```

Restart DeepSeek Harness (or press `Ctrl + R` for UI-only reloads). Open **Omnia** from the left sidebar to inspect detected agents, updates, teams, tasks, and local usage analytics.

## Compatibility

- **DSH Host**: `>=0.3.0-rc.1 <0.5.0-0` (verified on **DSH 0.4.0-alpha.1** with compatibility fallback layer in `lib/host-compat.mjs`).
- **Node.js**: `>=20` (Node 22/24 recommended; uses built-in `node:sqlite` in read-only mode when available for OpenCode history backfill).
- **Platform**: Primary verified platform is **Windows Desktop**. Core adapters run cross-platform.
- **Self-check**: Open **Omnia → Settings → 宿主兼容自检** after any DSH update to verify host hook alignment.

## Privacy & Security

- Runs **100% locally**. Omnia never uploads prompts, workspace paths, logs, or token metrics to external servers.
- Uses each CLI's own native authentication — Omnia does not store, copy, or rotate API keys, tokens, or browser cookies.
- Enforces per-provider serialization and cooldown locks (`%DSH_HOME%/omnia/locks/`, configurable via `OMNIA_PROVIDER_MIN_GAP_MS`).
- Third-party brand icon attributions are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Development & Tests

```bash
npm test
```

## License

[MIT](./LICENSE) © 2026 Twofruitsgrape
