# agy-git-panel 设计文档

## 1. 目标与背景

基于 MIT 协议，将 [`xbzbing/dsh-git-panel`](https://github.com/xbzbing/dsh-git-panel)（基线版本 `v1.18.0`，commit `7c6b1581eefca2339aaea51c2ec6456cc4ac6458`）高保真移植为 **Antigravity（反重力）** 原生插件与 MCP App，命名为 `agy-git-panel`。

- **本地仓库路径**：`/Users/chenbiao/Documents/MyCode/agy-git-panel`
- **插件安装方式**：软链接到 `~/.gemini/config/plugins/agy-git-panel`
- **目标个人远端**：`https://github.com/chenxiang0114/agy-git-panel`（仅在用户后续明确要求推送时推送；**严禁**推送到 `ihzxy` 组织）

## 2. 目标、非目标与反目标

### 目标
- **方案 A 高保真移植**：保留上游核心 `src/host/*`（git 命令契约、解析、提交图拓扑、安全校验、文件读写、AI prompt 构造）与 `src/client/*`（总览、变更提交/amend、词级 Diff 与行内评论、文件树与 CodeMirror 6 编辑、图片对比、多仓库/worktree、窄屏布局），在其外围构建 `src/agy/` 适配层。
- **双入口挂载**：通过单模型工具 `git_panel_open` 挂载右侧边栏（`aux_pane`）和左侧全局侧栏（`global`），标题均为 `Git Panel`，支持 `{}` 空参数打开。
- **最小模型上下文开销**：对模型仅暴露 1 个工具 `git_panel_open`；其余全部数据查询与写操作均设为 `visibility: ["app"]` 的 app-only 工具。
- **完整保留核心交互**：
  - 总览（分支、标签、提交图、提交详情、分支/标签/合并/cherry-pick/revert/reset/git-flow 操作）。
  - 变更记录（暂存/未暂存/未跟踪树形与列表视图、暂存/取消暂存/丢弃、提交/amend/提交并推送、stash、fetch/pull/push/publish/设置上游）。
  - 差异对照（统一/并排对照、词级高亮、块间展开、图片对比）与 **Diff 行内评论**（对接 Antigravity `app.updateModelContext()` + 一键发送 `app.sendMessage()`）。
  - 文件浏览（懒加载目录树、预览、CodeMirror 6 原地编辑与原子写盘；打开文件优先调用 `com.google.antigravity/toggle-aux-pane` 在反重力原生侧栏打开，失败时回退系统打开）。
  - 右键菜单：通过轻量 React `ContextMenusService` shim 完整保留原版全部 10 类 `gitPanel.*` 右键菜单。
  - **AI Commit Message**：优先通过本地 `agy` CLI 异步静默生成并回填提交框；未登录或不可用时降级提供「发送到当前对话生成」按钮。
  - **顶部工作区栏与 ⚙️ 设置弹窗**：提供工作区切换/手动输入/跟随状态指示，以及覆盖原版全部 `GitPanelConfig` 的设置弹窗，并持久化至 `${PLUGIN_DATA}/state.json`。
  - **主题自适应**：通过 `theme-bridge.css` 将原版 14 个 `--dsw-*` CSS 变量映射到 Antigravity 的 `styles.variables`，响应 `onhostcontextchanged` 实时切换明暗主题。

### 非目标
- 输入框左侧分支胶囊（`conversation.input.left` / `GitPill`）：Antigravity 无对应输入框插槽。
- DSH Cordis / typert / `window.__ModuleLoader__` 热替换运行时。
- 发布到 npm 或推送到 `ihzxy` 组织。

### 反目标
- 从零重写 git 解析、提交图拓扑或路径安全校验（丢弃上游 18 个版本的边界打磨）。
- 在 MCP App iframe 中依赖 `localStorage` 持久化偏好（iframe 关闭或重载即失效）。
- 在 MCP 启动握手阶段主动调用 `roots/list`（避免卡死 `initialize -> initialized -> tools/list`）。
- 超过 Antigravity 限制（`ui://` HTML `>= 10 MiB`、轨迹返回 `>= 1 MiB`、单 App 并发 `> 4` 个 `tools/call`）。

## 3. 约束与边界

- **MIT 合规**：保留上游 `LICENSE` 中的 `Copyright (c) 2026 xbzbing`，补充衍生版权声明，在 `README.md` 致谢并注明上游基线版本 `xbzbing/dsh-git-panel` `v1.18.0`。
- **Antigravity MCP App 硬约束**：
  - `ui://agy-git-panel/app.html` MIME 必须为 `text/html;profile=mcp-app`，单文件自包含 HTML `< 10 MiB`，默认 CSP（`default-src 'none'`）零外链。
  - 单 App 并发 `tools/call` 上限为 4；客户端 `rpc-bridge.ts` 限制并发 `<= 3`（留 1 槽位余量），且交互写操作优先于后台轮询。
  - Antigravity 不发送 `ui/resource-teardown`；UI 偏好与配置改动需在 300ms 防抖后通过 `app_save_state` 主动落盘。
  - `git_panel_open` 返回值留存于对话轨迹，必须 `< 1 MiB`（仅返回 `{ workspace, workspaceSource, recentWorkspaces, config, uiPrefs, initialTab, agyCliAvailable }`）。
  - `global` 视图无对话上下文（`hostCapabilities` 缺少 `message` / `updateModelContext`，`toggle-aux-pane` 返回 `isError: true`），UI 须按能力门控对应按钮。
- **运行环境**：Node.js `>=22.19`（本机 `v22.22.0`），本地 `agy` CLI `/opt/homebrew/bin/agy`。

## 4. 架构与关键工程决策

### 4.1 方案选择
- **选定方案 A**：保留上游 `src/host/*`（排除 DSH 专用 `src/host/index.ts`）与 `src/client/*`（通过 esbuild alias 替换 `@deepseek-ai/dsh-client-ui-primitives`、`localStorage` 及 chunk 加载器），上游文件修改最小化并记录在 `UPSTREAM_DIFF.md`。

### 4.2 四项关键工程决策

1. **多面板工作区隔离与自动跟随**
   - 每个已挂载面板实例（`aux_pane`、`global` 或多窗口）在前端独立维护当前 `workspace` 与 `pinned` 状态，并在每次 `app_snapshot` / `app_query` / `app_run` / `app_open_file` / `app_write_file` / `app_suggest_start` 调用时**显式传入 `workspace`**；服务端 Git 端点对活跃工作区保持无状态，互不串台。
   - 新打开面板按优先级解析默认工作区：
     1. 显式传入的 `workspace` 参数（来源 `explicit`）；
     2. 懒查询 MCP `roots/list`（仅在需要时按需请求，1000ms 超时保护，来源 `roots`）；
     3. Hook 记录的 `${PLUGIN_DATA}/active-workspace.json`（来源 `hook`）；
     4. `${PLUGIN_DATA}/state.json` 的 `recentWorkspaces[0]`（来源 `recent`）；
     5. 空态（来源 `none`），由面板内工作区选择器引导用户选择。
   - 未手动钉住（`pinned = false`）时，面板随 `followSessionCheckout` 配置在轮询周期内检查最新活跃工作区并自动跟随；用户手动切换或钉住后保持当前工作区。
   - **路径安全拦截**：自动解析阶段拒绝 `/`、用户主目录 `~`（`os.homedir()`）及插件安装目录（如 `~/.gemini/config/plugins/*`），防止误扫全盘。

2. **AI Commit 采用异步任务模型**
   - MCP `tools/call` 为请求-响应模式，拆分为 `app_suggest_start`、`app_suggest_poll`、`app_suggest_cancel` 三个 app-only 工具，由 `rpc-bridge.ts` 对上层无缝封装为原版 `GitPanelRemote.suggest(req, signal)` 接口。
   - 任务状态机：`SuggestJobStatus = 'running' | 'done' | 'error' | 'cancelled'`。
   - 避免单次生成耗时 10~45 秒触发宿主超时或占满 3 个并发槽位，且用户在提交前取消时可通过 `AbortSignal` 触发 `app_suggest_cancel` 立即终止子进程。

3. **本地 `agy` CLI 强安全隔离**
   - 调用参数固定为：`agy --mode plan --sandbox --disable-slash-commands --effort low --print-timeout 45s --output-format stream-json`（**严禁**传入 `--dangerously-skip-permissions`），工作目录锁定在新建的空临时目录（`os.tmpdir()/agy-git-panel-suggest-*`），确保无权也无需改写任何仓库文件。
   - 子进程环境注入 `AGY_GIT_PANEL_SUGGEST=1`：`bin/mcp-server.mjs` 与 `bin/hook-workspace.mjs` 检测到该环境变量后立即空跑退出（不注册工具/不写状态），彻底杜绝递归拉起。
   - `agy models` 结果在内存缓存 60s；若 `agy` 不存在、未登录或执行失败，返回 `{ ok: false, error: { code: 'llm-unavailable', message }, promptPreview }`，前端在存在 `message` 能力时展示一键「发送到当前对话生成」。

4. **Diff 行内评论与打开文件**
   - Diff 行内评论通过 `agy-ctx.ts` 实现 `sessions.scope().get('conversation').input.for().insertQuote()`，内部累计评论列表并同步调用 `app.updateModelContext()` 将引用挂载为下一条消息上下文；同时提供「立即发送到对话」（`app.sendMessage()`）和「清空」。
   - 打开文件优先调用 `com.google.antigravity/toggle-aux-pane`（`{ tabType: 'fileView', uri: 'file://...' }`），返回 `isError` 或 `-32601` 时自动回退到 `app_open_file`（系统默认打开器）。

5. **单文件打包体积控制**
   - CodeMirror 6 与 `yaml` 直接打包内联进 `dist/app.html`，保证文件编辑开箱即用。
   - Mermaid 仅在包含后总 `dist/app.html <= 6 MiB` 时内联；若超限则自动降级为语法高亮代码块展示（保证总 HTML 稳稳低于 10 MiB 上限）。

## 5. 目录结构与 MCP 工具清单

### 5.1 目录结构
```text
/Users/chenbiao/Documents/MyCode/agy-git-panel/
├── plugin.json
├── mcp_config.json
├── hooks.json
├── assets/logo.svg
├── LICENSE
├── README.md
├── UPSTREAM_DIFF.md
├── package.json
├── tsconfig.json
├── build.mjs
├── bin/
│   ├── mcp-server.mjs
│   └── hook-workspace.mjs
├── src/
│   ├── host/                  # 上游 host 核心模块（v1.18.0）
│   ├── client/                # 上游 client React 组件与算法（v1.18.0）
│   └── agy/
│       ├── host/
│       │   ├── subprocess.ts
│       │   ├── state-store.ts
│       │   ├── workspace.ts
│       │   ├── agy-llm.ts
│       │   └── server.ts
│       └── client/
│           ├── theme-bridge.css
│           ├── storage-shim.ts
│           ├── primitives-shim.tsx
│           ├── context-menu.tsx
│           ├── rpc-bridge.ts
│           ├── agy-ctx.ts
│           ├── WorkspaceBar.tsx
│           ├── SettingsModal.tsx
│           └── entry.tsx
└── test/
    └── agy/
        ├── host-core.test.mjs
        ├── client-shims.test.mjs
        ├── mcp-server.test.mjs
        ├── bundle.test.mjs
        └── ui-smoke.test.mjs
```

### 5.2 MCP 工具与资源清单
- **Resource**：`ui://agy-git-panel/app.html`（MIME `text/html;profile=mcp-app`，支持 `AGY_GIT_PANEL_HTML` 环境变量覆盖以便本地热调试）。
- **Model 工具（1 个）**：`git_panel_open`（绑定 `aux_pane` 与 `global` 入口，title 为 `Git Panel`）。
- **App-only 工具（13 个，`_meta: { ui: { visibility: ["app"] } }`）**：
  - Git 核心 6 个：`app_snapshot`、`app_query`、`app_run`、`app_version`、`app_open_file`、`app_write_file`
  - AI Commit 3 个：`app_suggest_start`、`app_suggest_poll`、`app_suggest_cancel`
  - 宿主状态与工作区 4 个：`app_get_state`、`app_save_state`、`app_set_workspace`、`app_list_models`

## 6. 验证策略
- **单元测试（`node --test`）**：覆盖 `SubprocessLike`、`StateStore`（含损坏恢复与原子写入）、`WorkspaceResolver`（优先级、roots/list 1s 超时、危险路径拦截）、`AgyLlm`（mock stream-json、递归守卫、不可用降级）、Client shims、MCP server stdio 全链路与 `dist/app.html` 体积/CSP 校验。
- **Playwright 无头浏览器冒烟测试**：加载 `dist/app.html` 对接 mock MCP Host，验证总览/变更/文件页签渲染、工作区切换、设置弹窗保存、Diff 行内评论、`global` 视图能力门控与明暗主题切换。
- **Antigravity 实机联调**：软链 `~/.gemini/config/plugins/agy-git-panel`，调用 `RefreshMcpServers` 刷新并以 `GetAllPlugins` 确认插件就绪。
