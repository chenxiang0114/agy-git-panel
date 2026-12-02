当用户提到「打开 Git Panel」「打开 Git 面板」或触发 `/git` 时，立即调用 `agy-git-panel_git-panel` 的 `git_panel_open` 工具并显式传入当前会话工作区的绝对路径 `workspace`（无活跃工作区时传 `{}`），让 Antigravity 直接在右侧边栏弹出。
