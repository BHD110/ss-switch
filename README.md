<p align="center">
  <img src="./ss-switch-readme-banner-v2.png" alt="SS Switch · Session Switch" width="840">
</p>

# ss switch (Session Switch)

> 跨平台 AI 编程会话（上下文）无缝迁移工具。打破工具壁垒，带着记忆在不同的 Harness 之间自由横跳。

##  为什么需要 ss switch？

作为重度 AI 开发者，你一定遇到过这样的崩溃时刻：
在工具 A 里辛辛苦苦调教了半天，把项目背景、架构方案和 Bug 细节全部“喂”给模型，正准备冲刺完成时——**Rate Limit** 弹出来了，额度用尽。

如果想换到另一个有额度的工具 B 继续，就必须把长篇大论重新复制粘贴一遍，不仅极其痛苦，还经常丢失上下文心流。

**ss switch** 应运而生。它将你的对话记忆与具体的 AI 编程客户端（Harness）解耦，让你实现零冷启动、无缝续聊。


##  核心功能

- **一键迁移：** 在当前工具点击复制，选择目标 Harness，点击开始即可完成上下文注入。
- **零冷启动：** 新 Harness 完美继承之前的记忆，无需重新输入背景信息，直接接着上一句继续干活。
- **多平台支持：** 目前已支持主流 AI 编程客户端，更多平台持续接入中。

### 当前支持的 Harness
- Qoder
- ZCode
- Codex
- WorkBuddy
- Claude Code（支持与其余四个客户端双向复制）

---

<table align="center" aria-label="SS Switch 产品界面">
  <tr>
    <td><img src="./docs/readme/session-qoder.png" alt="Qoder 会话列表和详情" width="300"></td>
    <td><img src="./docs/readme/session-codex.png" alt="Codex 会话列表和详情" width="300"></td>
  </tr>
  <tr>
    <td><img src="./docs/readme/copy-session.png" alt="复制分支的目标客户端和写入选项" width="300"></td>
    <td><img src="./docs/readme/migration-history.png" alt="迁移历史与分叉提示" width="300"></td>
  </tr>
</table>

##  核心价值与使用场景

### 1. 突破额度限制，告别中断
当某个客户端的额度耗尽时，无需等待冷却，也无需被迫额外充值。直接用 `ss switch` 切换到另一个有额度的工具，保证开发心流不中断。

### 2. 极致“薅羊毛”
各大 AI 编程客户端/Harness 经常推出免费额度或促销活动。通过 `ss switch`，你可以把全网的免费额度串联起来利用，实现零成本白嫖高阶 AI 能力。

### 3. “架构师 + 包工头”的高低搭配工作流
* **顶层设计阶段：** 先在能力最强、最聪明的模型/Harness 里梳理架构、写技术方案、定好设计图。
* **批量实现阶段：** 用 `ss switch` 把带上下文的会话一键切到更便宜、量更大的模型/Harness 中，让它照着方案疯狂写代码、搬砖。
* 既保证了产品质量，又大幅降低了整体使用成本。

---

<details>
<summary>商业合作请加微信</summary>

<p><img src="./docs/readme/wechat-qr.jpg" alt="商业合作微信二维码" width="280"></p>

</details>

## 快速开始

要求：Windows、Node ≥ 24、pnpm 10。

```bash
pnpm install
pnpm build
pnpm start          # 以开发方式启动（读取真实本地数据）
```

打包好的程序：目录版 `release/win-unpacked/ss switch.exe`，免安装版 `release/ss-switch-<版本号>-x64.exe`，安装版 `release/ss-switch-<版本号>-x64-setup.exe`。重新打包：

```bash
pnpm package:win
pnpm package:portable
pnpm package:installer  # 需要本机安装 Inno Setup 6
```

在 GitHub 仓库的 **Actions → Build Windows release → Run workflow** 中填写 `x.y.z` 格式版本号。默认只构建，两个 exe 可在该次运行的 Artifacts 中下载；勾选 **Publish a GitHub Release** 后，工作流还会创建 `v<版本号>` 标签和 Release 并附上两个 exe。已存在的同名标签不会被覆盖。构建过程中临时设置桌面包版本号，不会提交版本变更。

首次启动会扫描各 Agent 的本地数据，缓存在 `%APPDATA%\ss switch\bridge.db`。之后点“刷新”重新扫描。

## 使用方式

1. 左侧选择 Agent（或“全部会话”），点击中间的项目展开会话，右侧预览时间线。右上角的设置可以切换语言、隐藏已归档会话或隐藏 Qoder 智能体对话。
2. 只需要关闭**目标**应用；源应用可以继续开着。
   - 目标 Agent 自动选另一个可写的 Agent，也可以手动切换；
   - 默认“新建副本”；
   - 需要导回并替换原会话时选“覆盖已有会话”，从列表中选择 Bridge 导入过的会话。
3. 确认前会显示轮次、内容条数、工具调用数、保真度、丢弃项、备份说明和阻断原因。
4. 写入成功后可以“复制打开命令”，到目标 CLI 里 `resume`；也可以在重启目标桌面应用后从列表打开。
5. “历史”里查看每次导入、备份目录、撤销和分叉提示。

写入 Qoder、ZCode、Codex 或 WorkBuddy 前，都要先完全退出对应的目标桌面应用。原因见“安全边界”。

Claude Code 目标使用本机 `claude` 2.1 系列的项目会话格式。新建副本会生成独立会话，在项目目录执行 `claude --resume <id>` 可继续。覆盖已有会话需要关闭目标会话。工具调用、工具结果和思考记录以历史文本保留，二进制附件不随会话导入。

如果目标暂时不能关闭，可以在确认页勾选“仍然写入（需重启目标应用）”：只对“新建副本”开放，立即写库并校验，重启目标后可见；覆盖模式不允许这样写。

## 数据位置

| 内容              | 路径                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| Bridge 索引与缓存 | `%APPDATA%\ss switch\bridge.db`                                                                      |
| 导入备份          | `%APPDATA%\ss switch\backups\<tx>\`                                                                  |
| Qoder 会话        | `~/.qoder-cn/projects/<slug>/<session>.jsonl` + `%APPDATA%\com.qodercn.app.stable\main.sqlite`       |
| ZCode 会话        | `~/.zcode/cli/db/db.sqlite` + `~/.zcode/v2/tasks-index.sqlite`                                       |
| Codex 会话        | `~/.codex/sessions/` 和 `~/.codex/archived_sessions/` 下的 `.jsonl`、`.jsonl.zst` 会话记录 |
| WorkBuddy 会话    | `~/.workbuddy/workbuddy.db` + `~/.workbuddy/projects/**/*.jsonl`                                     |
| Claude Code 会话  | `~/.claude/projects/<project>/<session>.jsonl`，配置根目录也可由 `CLAUDE_CONFIG_DIR` 指定 |

## 目录结构

```
apps/bridge-desktop   Electron 主进程、preload、bootstrap、electron-builder 配置
apps/bridge-web       React 19 + Vite 界面
packages/contracts    共享类型与 IPC 通道
packages/bridge-store Bridge 自有 SQLite（索引/缓存/lineage/tx/divergence）
packages/hosts        五个 Agent 各自的会话读取器和写入器
packages/migrate      备份、导入计划、事务、撤销、分叉检测
packages/verify       写入后断言
scripts               m0 / e2e / doctor / probe / 打包辅助
```

## 开发命令

```bash
pnpm typecheck     # 所有包
pnpm lint          # Biome
pnpm build         # 主进程 + 渲染层
pnpm package:win       # Windows 目录版（release/win-unpacked）
pnpm package:portable  # 单文件免安装版（release/ss-switch-*.exe）
pnpm package:installer   # Inno Setup 安装版（需要 Inno Setup 6）
```

## 商业合作请加微信

<img src="./docs/readme/wechat-qr.jpg" alt="商业合作微信二维码" width="280">
