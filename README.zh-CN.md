# dsh-Omnia

[English](./README.md) · [简体中文](./README.zh-CN.md)

**面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的多 Agent 协同与团队中枢插件。**

在一个原生 DSH 界面里统一接入并调度 **21 个本地 AI Coding Agent** 及任意自定义 **ACP / CLI Agent**，完整保留各引擎的原生登录、原生协议、Prompt 缓存、思考强度与工具能力。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/DSH-0.3.x%20%7C%200.4.x-4d6bfe.svg)](#兼容性)
[![Version](https://img.shields.io/badge/version-0.3.0-green.svg)](#安装)

![Omnia 概览与本地 Token 用量热力图](./assets/screenshots/overview.png)

---

## 核心特性

市面上很多多 Agent 方案会把所有 CLI 压成同一套最小公约数协议，导致丢失缓存、思考强度或原生权限控制。**dsh-Omnia 采用「原生优先 + ACP 扩展」策略**：

- **内置 21 个主流 Agent + 自定义 ACP/CLI**：自动探测 **DSH、Claude Code、Pi、OpenCode、Codex、Antigravity、Gemini CLI、Hermes、Kimi CLI、Qoder CLI、Qwen Code、CodeBuddy、Copilot CLI、Cursor Agent、Kiro CLI、Goose、Cline CLI、Factory Droid、Junie、OpenClaw、Aider**，全部内嵌离线官方图标。
- **头部引擎原生常驻池**：对 **Claude Code**（`--input-format stream-json`）与 **Codex**（`codex app-server` JSON-RPC 2.0）维护常驻会话池，保留原生线程与 Prompt 缓存。
- **原生化团队配置弹框**：直接在输入框团队面板配置领队 + 最多 8 个成员；每个成员支持**搜索选择模型、思考强度、内嵌角色（预设/自定义）**，并支持一键 **「保存为模板」** 下次复用。
- **分工确认门控**：切换团队模式发布任务后，领队先确认分工再并行派活（硬门控防止未确认提前乱改代码）。
- **Git 工作树写隔离**：只读成员共享工作区；可写任务自动隔离在 `omnia/<taskId>` 独立 Git worktree 中，支持审阅 Diff 后再合入或丢弃。
- **跨引擎增量上下文交接**：对话中途可随时切换 Agent 或团队；切回旧引擎时只补发切换期间错过的消息，最大程度保护已有缓存。
- **思考与工具原生可展开**：外部 Agent 的思考过程与工具调用实时投影到 DSH 原生时间线，可展开查看参数与真实输出（不重复执行）。
- **全局安装与自动检查更新**：定期检查系统全局版本，一键全局安装/更新，终端里直接打开也同步是最新版。
- **纯本地 Token 用量热力图**：GitHub 风格 365 天热力图，纯离线只读汇总 **Pi、OpenCode（`opencode.db`）、DSH（`.dsh-usage-ledger.json`）、CodeBuddy、Claude Code、Codex** 及 Omnia 账本，自动去重不双计。
- **账号与频率保护**：跨进程 Provider 串行冷却锁、限流/认证/配额错误零自动重试、不读取不复制任何凭据/Cookie/API Key。

## 界面预览

| 概览与 Token 热力图 | 团队配置弹框（内嵌角色与模板） | Agents 管理与全局更新 |
|---|---|---|
| ![概览](./assets/screenshots/overview.png) | ![团队配置](./assets/screenshots/team-picker.png) | ![Agents 管理](./assets/screenshots/agents.png) |

## 安装

### DSH 桌面端（推荐）

```bash
dsh plugin --profile desktop add github:Twofruitsgrape/dsh-omnia
```

### DSH Web

```bash
dsh plugin --profile web add github:Twofruitsgrape/dsh-omnia
```

安装启用后重启 DeepSeek Harness 即可在左侧栏看到 **Omnia**，在对话输入框左侧看到 Agent / 团队选择器。

## 兼容性

- **DSH 宿主**：`>=0.3.0-rc.1 <0.5.0-0`（已在 **DSH 0.4.0-alpha.1** 实机验证，兼容适配层集中于 `lib/host-compat.mjs`）。
- **Node.js**：`>=20`（推荐 22/24；存在内置 `node:sqlite` 时自动只读解析 OpenCode 历史用量）。
- **平台**：当前主力验证平台为 **Windows Desktop**。
- **自检面板**：DSH 升级后可在 **Omnia → 设置 → 宿主兼容自检** 一眼查看各钩子命中状态。

## 隐私与安全

- **100% 本地运行**：不向任何外部服务器上传提示词、目录路径、日志或用量统计。
- **原生凭据隔离**：沿用各 CLI 自身登录，不保存、不复制、不轮换密钥或 Cookie。
- 第三方品牌图标来源与商标声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 开发与测试

```bash
npm test
```

## 开源协议

[MIT](./LICENSE) © 2026 Twofruitsgrape
