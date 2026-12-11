# agy-git-panel

Antigravity（反重力）原生的 IDE 风格 Git 面板插件与 MCP App。

本项目基于 MIT 协议移植自 [`xbzbing/dsh-git-panel`](https://github.com/xbzbing/dsh-git-panel)（基线版本 `v1.18.0`，commit `7c6b1581eefca2339aaea51c2ec6456cc4ac6458`），保留其核心 Git 执行契约、提交图拓扑、差异对照、文件编辑与安全边界，并针对 Antigravity MCP Apps（`aux_pane` / `global`）进行适配。

## 功能概览

- **Git 总览**：分支 / 标签列表、提交历史图与提交详情，支持创建/切换/合并/删除分支、cherry-pick、revert、reset 与 git-flow。
- **变更记录**：统计条、树形/列表变更浏览、暂存/取消暂存/丢弃、提交与 amend、fetch/pull/push/publish、stash 管理。
- **AI 生成提交信息**：通过隔离的本地 `agy` CLI 异步生成提交信息（无写权限沙箱）；不可用时支持一键发送到当前对话生成。
- **差异对照与行内评论**：统一/并排对照、词级高亮、块间按需展开、图片新旧对比；行内评论直接挂载到 Antigravity 对话上下文或一键发送。
- **文件浏览与编辑**：懒加载目录树、文件预览、CodeMirror 6 原地编辑与原子写盘，支持在 Antigravity 原生侧栏中打开文件。

## 本地开发与安装

```bash
npm install
node build.mjs
npm run typecheck
npm test
```

软链到 Antigravity 插件目录：

```bash
ln -sfn "$(pwd)" ~/.gemini/config/plugins/agy-git-panel
```

## 使用方式

- 右侧边栏点击 **`+` → `Git Panel`**，或点击顶部栏 **`AI 同步`** 一键完成「AI 生成提交 → 拉取并自动解决冲突 → 推送」
- 左侧全局侧栏点击 **`Git Panel`** 图标
- 在任意项目对话中输入 **`/git`** 直接一键 AI 提交、拉取合并冲突并推送（输入 **`/git panel`** 或「打开 Git Panel」弹出右侧面板）

## 致谢

感谢原作者 [@xbzbing](https://github.com/xbzbing) 开源 [`dsh-git-panel`](https://github.com/xbzbing/dsh-git-panel)（MIT License）。
