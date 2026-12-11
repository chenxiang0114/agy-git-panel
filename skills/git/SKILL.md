---
name: git
description: 一键 AI 生成提交内容、拉取远端更新并自动合并冲突后推送（支持 `/git` 快捷触发），也支持用 `/git panel` 或「打开 Git Panel」弹出右侧面板。
---

根据用户的指令路由到以下两种模式之一：

## 模式一：打开 Git Panel 面板
当用户明确说 `/git panel`、`/git open`、「打开 Git Panel」或「打开 Git 面板」时，立即调用 `agy-git-panel_git-panel` 的 `git_panel_open` 工具：
- 如果当前会话存在活跃工作区，**必须显式传入其绝对路径**作为 `workspace` 参数；
- 如果当前没有活跃工作区，则传 `{}`。

调用完成后，只用一句简短中文告知已打开右侧 `Git Panel`。

## 模式二：一键 AI 提交 → 拉取合并冲突 → 推送（`/git` 默认模式）
当用户直接输入 `/git` 或 `/git <补充说明>`（未要求只打开面板）时，对当前活跃工作区按以下顺序直接执行：

1. **检查仓库与敏感文件拦截**：
   - 运行 `git status --porcelain=v1 -b`（以及 `git symbolic-ref --quiet --short HEAD`）。
   - 若处于 `detached HEAD`，停下来提示用户先切到具体分支，不要盲目提交。
   - 若仓库已处于 `MERGE_HEAD` / `REBASE_HEAD` / `CHERRY_PICK_HEAD` 状态，先查看冲突文件并处理或向用户确认，再继续。
   - **敏感文件拦截**：检查未提交变更里是否包含未忽略的敏感文件（`.env`、`.env.*`（不含 `.example` / `.sample` / `.template` / `.dist` / `.schema`）、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa`、`id_ed25519`、`credentials.json`、`secrets.*`）。一旦发现，立即停下列出文件向用户确认，**绝不自动 `git add -A` 提交**。
2. **AI 生成提交内容并提交**（工作区有未提交变更时）：
   - 读取 `git log -n 8 --oneline` 匹配当前仓库的提交风格与语言（如中文 Conventional Commits），结合 `git diff --stat`、关键 diff 内容及用户的 `/git <补充说明>` 生成准确精炼的 commit message。
   - 执行 `git add -A` 与 `git commit -m "<提交信息>"`（若用户明确要求只提交部分文件则按指定范围暂存）。若工作区原本干净，则跳过本步直接进入拉取。
3. **先拉取远端更新并自动合并冲突**：
   - 检查上游分支 `git rev-parse --symbolic-full-name @{upstream}`；若无上游则探测主远端（优先 `origin`，否则唯一远端）并检查 `refs/remotes/<remote>/<branch>` 是否存在。
   - 执行 `git fetch --prune <remote>`。
   - 若本地落后远端（`git rev-list --count HEAD..<targetRef>` > 0），执行 `git merge --ff --no-edit <targetRef>`。
   - 若发生合并冲突：
     - 查看 `git status --porcelain=v1` 与 `git diff --name-only --diff-filter=U`；
     - 对文本/代码冲突（`UU` / `AA`）：结合本地提交意图与远端提交记录（`git log --oneline -n 5 MERGE_HEAD`）读取完整冲突文件上下文，语义融合保留双方有效改动，彻底清除 `<<<<<<<` / `=======` / `>>>>>>>` 标记，用 `git diff --check` 确认无残留后执行 `git add -- <files>` 与 `git commit --no-edit`；
     - 对二进制文件或删除/修改语义冲突（`UD` / `DU` / `DD`）：不盲目覆盖，停下向用户清晰展示两边差异请求决策。
4. **推送到远端**（严禁 `--force`）：
   - 若有上游且 `ahead > 0`：执行 `git push`；若无上游：执行 `git push -u <remote> HEAD`。
   - 若遇远端并发新提交导致的非快进拒绝，最多自动重试一次「`fetch` → `merge` → 自动冲突解决 → `push`」。
5. **简明汇报**：用清晰清单汇报当前分支、commit hash 与提交信息、拉取提交数、自动解决的冲突文件（若有）及推送结果。
