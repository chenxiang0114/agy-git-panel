---
name: git
description: 在右侧边栏直接打开当前项目仓库的 Git Panel（支持分支、提交图、变更提交、Diff 行内评论与文件浏览）。
---

当用户触发 `/git` 或要求打开 Git 面板时，立即调用 `agy-git-panel_git-panel` 的 `git_panel_open` 工具：

- 如果当前会话存在活跃工作区，**必须显式传入其绝对路径**作为 `workspace` 参数；
- 如果当前没有活跃工作区，则传 `{}`。

调用完成后，只用一句简短中文告诉用户已为你打开右侧 `Git Panel`，不要输出多余解释。
