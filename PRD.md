# PRD: agy-deck — Antigravity Mission Control Dashboard (MVP)

## 1. 项目概述与目标

### 1.1 背景与目标

构建一个轻量级、本地运行的 **Antigravity 多会话指挥台（Mission Control Dashboard）**。当开发者同时运行多个 `agy` 会话时，通过统一的本地 Web 界面实现全局态势感知、异常审批拦截、Git 冲突预警、代码集中审阅与一键上下文交接（Handoff）。

### 1.2 核心非目标（Non-Goals for MVP）

- **不做第二个 IDE**：不提供完整代码编辑器，仅提供 Diff 预览与快捷指令下发。
- **不做云端多租户**：纯本地运行（`127.0.0.1`），无登录鉴权，无外部数据库依赖。
- **不解析终端 PTY 原始字符流**：所有状态采集均通过 Antigravity 原生 `statusLine`、本地文件、`hooks.json` 及 Headless CLI 完成。

## 2. 技术栈与项目目录结构

### 2.1 技术栈约定

- **Monorepo 管理**：`pnpm` workspace（或 Bun workspaces）
- **Backend Daemon (`packages/daemon`)**：TypeScript + Node.js (v20+) / Bun + **Hono** + **ws** + **SQLite (`better-sqlite3`)** + `chokidar`
- **Frontend Web (`packages/web`)**：React 19 + Vite + TypeScript + **Tailwind CSS** + **Zustand** + `lucide-react` + `diff2html`（或 `@monaco-editor/react` DiffEditor）
- **Shared Types (`packages/shared`)**：前后端与 Hook 脚本共享的 TypeScript 类型定义与 Zod 校验 Schema
- **CLI/Hook Scripts (`packages/hooks`)**：独立编译的轻量可执行脚本（确保单次执行耗时 `< 30ms`）

### 2.2 推荐目录结构

```text
agy-deck/
├── packages/
│   ├── shared/          # 共享类型 (Session, Approval, WS Events)
│   ├── hooks/           # statusLine 上报脚本 & PreToolUse 阻塞审批脚本
│   ├── daemon/          # 本地控制面服务 (HTTP API + WS + Git 探测 + SQLite)
│   └── web/             # React Dashboard 前端
├── PRD.md
└── package.json
```

## 3. 核心数据模型（`packages/shared`）

请严格按以下核心接口定义系统数据结构：

```typescript
export type SessionStatus = 'running' | 'blocked' | 'idle' | 'done' | 'error' | 'archived';

export interface SessionState {
  id: string; // Antigravity conversation_id / session_id
  title: string; // 任务摘要或首条 prompt
  cwd: string; // 工作目录绝对路径
  repoRoot?: string; // Git 仓库根目录
  branch?: string; // 当前 Git 分支
  isWorktree: boolean; // 是否处于独立 Git Worktree
  status: SessionStatus;
  currentAction: string; // 实时原子动作，如 "Running pytest..." / "Editing auth.ts"
  contextUsagePct: number; // 0 - 100，Context Window 占用百分比
  tokenCount?: number;
  dirtyFiles: string[]; // 当前未提交的修改文件列表
  conflictWithSessionIds: string[]; // 与哪些活跃会话存在脏文件重叠
  parentSessionId?: string; // 若由 Handoff 生成，记录父会话 ID
  updatedAt: number; // Unix timestamp (ms)
}

export interface ApprovalRequest {
  id: string; // UUID
  sessionId: string;
  cwd: string;
  toolName: string; // 如 "run_command", "write_to_file"
  toolInput: Record<string, unknown>; // 工具调用参数（如具体 shell 命令）
  status: 'pending' | 'approved' | 'rejected' | 'timeout';
  reason?: string; // 拒绝时用户填写的纠偏指令
  createdAt: number;
}
```

## 4. 核心模块功能需求

### 模块 A：采集与拦截脚本（`packages/hooks`）

1. **`status-reporter`（挂载至 `~/.gemini/antigravity-cli/settings.json` 的 `statusLine`）**
   - 从 stdin 读取 Antigravity 推送的状态 JSON。
   - 异步非阻塞向 `http://127.0.0.1:4099/api/ingest/status` 发送 POST 请求（设置 200ms 超时，Daemon 未启动时静默失败，绝不阻塞主终端）。
   - 向 stdout 正常输出简洁的终端状态栏文本。
2. **`approval-gate`（挂载至 `hooks.json` 的 `PreToolUse`）**
   - 从 stdin 读取待执行的工具名与参数 JSON。
   - 向 `http://127.0.0.1:4099/api/approvals/wait` 发起长连接 POST 请求（超时时间 5 分钟）。
   - 收到 Daemon 返回的决策后，按 Antigravity Hook 规范向 stdout 输出 JSON（`{"decision": "allow"}` 或 `{"decision": "deny", "reason": "..."}`）并退出。
   - *降级策略*：若 Daemon 未运行（连接被拒），默认放行或交还终端原审批流，避免卡死 CLI。

### 模块 B：本地控制面守护进程（`packages/daemon`）

默认监听 `127.0.0.1:4099`。

1. **状态聚合与持久化**
   - 内存中维护实时 `Map<string, SessionState>`。
   - 启动时读取 `~/.gemini/antigravity-cli/cache/projects.json` 与本地 SQLite，恢复历史会话与 Handoff 谱系。
   - 若某 `running` 会话超过 15 秒未收到新心跳，自动降级为 `idle`。
2. **阻塞式审批挂起机制**
   - 收到 `/api/approvals/wait` 请求时，创建 `ApprovalRequest` 与一个挂起的 Promise（存入内存 `pendingResolvers` Map），将对应会话状态置为 `blocked`，并通过 WebSocket 广播 `APPROVAL_CREATED`。
   - 收到前端 `/api/approvals/:id/decide` 请求时，触发对应 resolver 返回结果给挂起的 HTTP 连接，释放 Hook 进程，并将记录写入 SQLite。
3. **Git Worktree 探测与冲突检测**
   - 定时任务（每 5 秒）或收到状态更新时，对活跃会话的 `cwd` 执行 `git rev-parse --show-toplevel`、`git status --porcelain`、`git worktree list --porcelain`。
   - 计算所有非 `archived` 会话的 `dirtyFiles` 交集，自动填充 `conflictWithSessionIds`。
4. **CLI 动作执行器**
   - **Diff 获取**：执行 `git diff`（含 untracked files 列表）返回给前端。
   - **Quick Reply / 审阅打回**：调用 `agy --conversation <id> -p "<message>"` 唤醒对应会话。
   - **一键 Handoff**：调用 `agy --conversation <old_id> -p "<结构化总结提示词>" --output-format json` 获取交接摘要，随后在目标目录启动新会话并写入 `parentSessionId`。

### 模块 C：Web Dashboard 前端（`packages/web`）

1. **全局布局（四区结构）**
   - **顶部全局栏**：展示实时计数徽章（Running / Blocked / Review）、WebSocket 连接状态、`+ New Session` 按钮。
   - **左侧极简导航**：3 个视图切换——Mission Control、Review Inbox、Repos & Worktrees。
   - **主工作区** + **右侧滑出抽屉（Inspector Drawer，宽 45%）**。
2. **Mission Control 视图**
   - **置顶 Attention Queue**：仅在存在 pending 审批或 error 会话时渲染。卡片直接展示高危工具名与完整命令内容，提供 **Approve** 和 **Reject（带快捷输入框）** 按钮，支持键盘快捷键（如 Enter 批准）。
   - **Session Board（状态泳道）**：按 Running、Blocked、Idle / Done 分列（支持切换为按 Repo 分组）。
   - **会话卡片**：展示任务标题、分支/Worktree 徽章、冲突预警红标、实时 `currentAction`、Context 占用进度条（>75% 变黄，>90% 变红并高亮 Handoff 按钮）、快捷操作栏（Diff、Handoff、Archive）。
3. **Inspector Drawer（右侧抽屉）**
   - 点击卡片展开，含 3 个 Tab：Live Activity（最近状态流与审批记录）、Code Diff（当前工作区 Diff 渲染）、Quick Reply（向该会话直接发送纠偏指令）。
4. **Review Inbox 视图**
   - 左侧列出所有有未提交改动（`dirtyFiles.length > 0`）的会话，右侧全屏渲染 Unified Diff。
   - 支持输入审阅意见并点击 **Send Back to Agent**（自动调用 Quick Reply 唤醒会话）。

## 5. 核心 API 与 WebSocket 契约

### HTTP Endpoints

| Method | Path | 说明 |
| :--- | :--- | :--- |
| POST | `/api/ingest/status` | 接收 `status-reporter` 推送的实时状态 |
| POST | `/api/approvals/wait` | 供 `approval-gate` 调用的长连接阻塞接口 |
| POST | `/api/approvals/:id/decide` | 前端提交审批决定 `{ decision: 'allow' \| 'deny', reason?: string }` |
| GET | `/api/sessions` | 获取当前所有会话列表与待审批队列 |
| GET | `/api/sessions/:id/diff` | 获取指定会话的 `git diff` 与脏文件列表 |
| POST | `/api/sessions/:id/reply` | 向指定会话发送指令 `{ message: string }` |
| POST | `/api/sessions/:id/handoff` | 触发一键交接总结并创建新会话 |
| POST | `/api/sessions/:id/archive` | 归档会话 |

### WebSocket Events (`ws://127.0.0.1:4099/ws`)

- `INIT_STATE`：连接建立时推送全量 `{ sessions, approvals }`
- `SESSION_UPSERT`：单个会话状态或冲突信息更新
- `APPROVAL_CREATED` / `APPROVAL_RESOLVED`：审批队列实时变更

## 6. 分阶段实施路线与验收标准（给 Agent 的执行指令）

请严格按以下 4 个阶段顺序开发，每完成一个阶段先进行自测并汇报结果，再进入下一阶段：

### Phase 1：基础骨架与状态采集闭环

- 初始化 Monorepo、`packages/shared` 类型定义、`packages/daemon` 基础 Hono + WS 服务与 SQLite 表结构。
- 实现 `packages/hooks/status-reporter` 及一键安装/配置说明脚本（输出需写入 `settings.json` 的配置片段）。
- **验收标准**：通过 `curl` 模拟 `status-reporter` 上报 JSON，Daemon 内存状态正确更新且通过 WebSocket 广播 `SESSION_UPSERT`。

### Phase 2：阻塞式审批流与 Git 冲突探测

- 实现 `/api/approvals/wait` 挂起逻辑与 `/api/approvals/:id/decide` 唤醒逻辑，及 `packages/hooks/approval-gate` 脚本。
- 实现 Git Worktree/脏文件扫描与跨会话冲突计算模块。
- **验收标准**：运行 `approval-gate` 模拟脚本时进程正确挂起；调用 `decide` 接口后，脚本在 100ms 内输出合法 JSON 并正常退出。

### Phase 3：Web Dashboard 核心界面（Mission Control）

- 搭建 `packages/web`（React + Vite + Tailwind + Zustand），接入 WebSocket 实时状态同步。
- 实现顶部状态栏、置顶 Attention Queue（支持 Approve / Reject）、Session Board 泳道卡片（含 Context 进度条与冲突徽章）及右侧 Inspector Drawer。
- **验收标准**：前端无报错编译，Mock 数据或真实 Daemon 推流下，审批卡片可实时弹出并一键消除。

### Phase 4：Review Inbox 与一键 Handoff

- 接入 `/api/sessions/:id/diff`、`/api/sessions/:id/reply` 与 `/api/sessions/:id/handoff`。
- 完成 Review Inbox 视图（Diff 渲染 + Send Back 打回）与卡片上的 Handoff 弹窗确认流。
- **验收标准**：能在本地仓库真实修改文件后，在 Review Inbox 看到完整 Diff 并成功触发 `agy` 回复命令。

## 7. 开发约束与规范

- **错误隔离**：Daemon 调用外部 `git` 或 `agy` 子进程时必须使用 `execFile`（避免 Shell 注入）并设置合理超时。
- **开发便利性**：在 `packages/daemon` 中提供一个 `POST /api/debug/mock` 接口，方便前端开发时一键注入 3 个模拟会话（含 1 个冲突、1 个待审批）进行 UI 调试。
