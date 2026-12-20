# Relay

[English](README.md) · [简体中文](README.zh-CN.md)

Relay 让你通过浏览器继续在 Mac 上使用编程 Agent。它可以同时运行 Codex 和
Claude Code 任务，在同一个任务里切换两者，并让它们共享项目记忆。当前仓库包含
本地开源 Agent 和浏览器页面；托管版 Relay Cloud 控制平面单独维护，不包含在此源码发布中。

## 界面预览

![Relay 页面：任务执行日志与 Codex 对话](cn.jpg)

## 仓库结构

```text
apps/
  web/             当前的本地优先浏览器产品
packages/
  agent/           面向 macOS 的开源 Relay Agent
  protocol/        开放协议类型、版本管理和客户端 SDK
  shared/          共享领域类型和工具
deploy/
  launchd/         macOS LaunchAgent 安装脚本和指南
  homebrew/        本地 Homebrew Formula 安装脚本和服务指南
docs/
  architecture.md  产品、信任边界和发布计划
```

更改 Agent 信任边界前，请先阅读[架构文档](docs/architecture.md)。

## 安全模型

Relay 可以启动会读取和修改本地代码仓库的编程 Agent。默认情况下，同一局域网内的
设备可以访问服务，并需要输入访问令牌；令牌保存在 `~/.relay-web/auth-token`。
请只在可信局域网中使用，绝不要将 3000 端口暴露到公网或配置路由器端口转发。
自动批准为可选功能，默认关闭；开启后请检查设置，并查看各会话中记录的活动。

## 本地运行

本地 Relay Agent 目前面向 macOS。请安装 Node.js 22.13 或更新版本，以及至少一个
Agent CLI，并在本地终端完成登录：

- **Codex CLI**：运行 `codex login` 登录。
- **Claude Code** 2.1.289 或更新版本：运行一次 `claude` 并登录。Relay 始终使用
  本机安装的 Claude Code；未安装、版本过旧或未登录时，Claude 任务会被拦下，并
  提示前往概览页处理。在 macOS 上，概览页的「安装 Relay 独立版」会将 Claude Code
  安装到 `$RELAY_DATA_DIR/bin/claude`，默认路径为 `~/.relay-web/bin/claude`。
  Relay 会先核对官方 SHA-256、macOS 签名和版本，全部通过后才切换。
  Relay 仅为自己启动的 Claude 进程关闭自动更新，请在概览页手动更新。
  终端原有安装保持不变，显式指定的 `CLAUDE_BIN` 优先。可在 Agent 账号中复制登录命令。

Relay 使用现有的 CLI 登录状态，不会保存 Codex 或 Claude 的凭据。

```sh
cp .env.example .env
npm ci
npm run dev:all
```

这个命令会同时启动前后端；按 Ctrl+C 会一起停止。前端地址是
`http://localhost:5173`。首次打开时，在 Relay 界面中选择一个本地 Git 仓库。
浏览器要求访问令牌时，在终端运行 `cat ~/.relay-web/auth-token` 查看。

## 项目终端

在 Mac 上以 `RELAY_WEB_TERMINAL=1 npm run dev:backend` 启动 Agent，然后在项目页点 **打开终端**。终端从当前项目目录启动，使用 macOS 用户的 shell 和权限。可以直接输入 `codex` 或 `claude`，前提是 CLI 已安装且可从 shell 找到。点 **返回任务**、切换项目或断开连接都会结束这次终端会话。

Homebrew 或 LaunchAgent 安装需要在 Agent 的服务环境里设置 `RELAY_WEB_TERMINAL=1` 并重启服务。启用终端后，即使 Agent 只监听本机，浏览器也需要 Relay 访问令牌。只在受信网络上使用终端。

## 开发

```sh
npm run check
npm run build
```

Relay 状态默认保存在目标仓库之外。Codex 仍负责管理自己的会话历史。

## 安装为 macOS 服务

需要 macOS、Homebrew，以及按上文登录好的 Codex CLI 和/或 Claude Code。每个版本都会
为 macOS 15 和 26 上的 Apple Silicon 与 Intel 发布预编译 bottle，正常安装可直接下载
Relay，无需在本机构建。若从源码安装，或当前 macOS/架构没有对应 bottle，则需要兼容的
Command Line Tools。

先将源码仓库添加为 tap，再安装并启动服务：

```sh
brew tap bobtthp/relay https://github.com/bobtthp/relay.git
brew install bobtthp/relay/relay
brew services start bobtthp/relay/relay
```

安装后，在 Mac 上打开 `http://127.0.0.1:3000`，或在同一可信局域网的设备上打开
`http://<Mac局域网IP>:3000`。按安装提示输入访问令牌，也可以运行
`cat ~/.relay-web/auth-token` 再次查看。不要将 3000 端口暴露到公网或配置路由器端口转发。
使用以下命令管理后台服务：

```sh
brew services stop bobtthp/relay/relay
brew services restart bobtthp/relay/relay
brew services list
```

升级到最新版本：

```sh
brew update && brew upgrade --formula bobtthp/relay/relay
```

卸载 Relay 但保留本地任务数据：

```sh
brew services stop bobtthp/relay/relay
brew uninstall bobtthp/relay/relay
```

源码仓库本身托管 tap 公式。维护者从本地源码安装可参考 [Homebrew 本地安装指南](deploy/homebrew/README.md)；
另一种安装方式见 [LaunchAgent 指南](deploy/launchd/README.md)，它使用本机已有的
Node.js，不需要 Homebrew 来安装或管理 Relay。

## 使用手机或 iPad 远程操作

Relay 页面适配手机和 iPad 的 Safari。Relay 和 Codex CLI 仍在 Mac 上运行，
手机或 iPad 连接这台 Mac 后即可查看任务并发送指令。

如需私密远程访问，请在 Mac 和移动设备上安装并登录 Tailscale，再使用
Tailscale Serve 通过 HTTPS 访问 Relay，并在 Relay 页面输入访问令牌。
通过 tailnet ACL 限制可访问成员；不要将 3000 端口暴露到公网或配置路由器端口转发。详见
[私密远程访问指南](deploy/launchd/README.md#private-remote-access)。

## Codex 与 Claude Code 任务

新建任务时选择 Agent、模型和推理级别。Claude 任务和 Codex 使用同样的审批卡片和
自动批准设置，包括命令、带差异的文件修改以及 Claude 的提问。顶栏会显示当前任务所用
Agent 的 5 小时和 7 天额度。

### 多个本地 Agent 账号

在 **Agent 设置 → 账号** 中添加 Codex 或 Claude 账号，复制登录命令并在终端完成登录。
创建新任务时可以直接选择账号；不同任务可以同时使用不同账号运行。任务空闲时，也可以
在任务控制栏切换账号，Relay 会保留每个账号的会话并在下一条消息中继续当前任务。
Relay 只保存账号名称和隔离的配置目录，不会把 CLI 凭据写入配置文件。同一任务的多个账号
仍按顺序接手，不会并行写入同一个工作树。

### 在同一任务中切换 Agent

当一个 Agent 额度用完，或者你想换另一个时，在任务空闲时使用模型选择左侧的
**Codex / Claude** 切换按钮（任务失败时也会出现切换按钮）。两个 Agent 各自保留会话，
切换回来会接着原来的会话继续。时间线中的每条回复都会标明是哪个 Agent 写的。

接手的 Agent 会收到 Relay 根据记录整理的交接内容：最近的对话、改动过的文件、执行过
的命令和失败记录，以及当前的 `git status`。即使上一个 Agent 已经无法回应，也能完成
交接。在“设置 → 切换 Agent”中打开 **让 Agent 记录进度检查点**（默认关闭）后，
Agent 还会在工作中维护一份简短的进度笔记，并附在交接内容里；这会额外消耗 token。
任务信息栏会显示交接所用的估算 token。

Relay 按 Agent 和账号保存原生会话、模型、检查点状态和已读事件位置。交接内容最多约
1,600 个 token，优先保留未读区间的首条请求、最新要求、检查点和失败信息。接手方成功
完成一轮后才会清除待交接标记。失败或中断后再次发送消息时，可能重复收到部分交接内容。
Codex 必须重建会话时，历史回放的文本预算约为 12,000 个 token。这些限制不截断当前消息。

展开任务页的 **项目规则** 可以查看已确认加载的文件。Relay 会用 Codex 的会话启动记录
核对仓库根目录的规则文件，并记录 Claude 主动报告的项目内规则路径。展开 **项目文件当前版本**
中的文件名，可以读取磁盘上的 Markdown 原文。面板也会在有快照时比较当前哈希与会话启动时的版本。
没有可核对记录的会话会显示 **尚无加载证据**。点击 **刷新文件** 可重新读取磁盘上的内容。
任务空闲时，点击 **让 Agent 重载规则**，下一条消息会通过新会话读取规则，原任务和聊天记录仍可在 Relay 中查看。

## 共享项目记忆

Codex 和 Claude 可以为每个项目共享一份长期记忆，用来保存以后的会话也需要的约定、
决策、注意事项和偏好。在侧边栏的 **共享记忆** 中为项目开启。

- Claude Code 的自动记忆会写入该项目的记忆目录。Codex 在新会话启动时收到使用规则和索引。
  已有会话首次启用共享记忆时会补发一次。Relay 按任务标题关键词和更新时间选择索引条目，
  预算约 800 个 token。索引变化后，已有会话只收到简短提醒。Claude 的原生自动记忆独立管理。
- Relay 从 Markdown 条目重建 `MEMORY.md`，索引上限为 200 行、16,000 个 UTF-8 字节。
  未列出的条目仍保留在目录中。记忆用英文记录，作为参考资料使用。任务进度由检查点保存。
- 在记忆页可以编辑和删除条目。每条记忆都会显示作者，变更记录会保存每一次修改。
- 可以导入该项目已有的 Claude Code 记忆。导入只会复制（原文件保持不动），并且可以回滚。
- 记忆变多后，点击 **生成整理建议**，由 Claude 或 Codex 在一次不使用工具的调用中提出
  合并重复、删除过时条目的建议。只有你确认应用后才会修改，被删除的条目会归档。
  如果涉及的条目从生成开始到应用前发生变化，Relay 会拒绝应用，请重新生成建议。
- 记忆页会显示记忆带来的额外 token（估算），包括每个任务的数值和占任务总 token 的比例。

## DeepSeek

如需在 Codex 任务中使用 DeepSeek 模型，在设置中填写 DeepSeek API Key，模型列表就会
出现 `deepseek-flash` 和 `deepseek-v4-pro`。Key 只保存在本机，Relay 会自动配置
provider，不需要修改 `~/.codex/config.toml`。

## 自定义模型 Provider

打开 **Agent 设置 → 自定义模型 Provider**，可以添加运行在本机、局域网或远程
服务上的模型。填写任意 HTTP 或 HTTPS Base URL、模型 ID 和可选 API Key 后，
该模型会出现在 Codex 的模型选择器中。远程服务建议使用 HTTPS，避免 Key 明文
传输。Relay 仍使用 Codex 处理工具调用、审批和沙箱，推理请求则发往配置的端点。
端点必须在 `/responses` 实现 Responses API；仅兼容 Chat Completions 的服务无法使用。

在同一卡片中开启 **提交前委派回归给此 Provider** 后，Agent 发起 `git commit` 时会先
经过门禁。Relay 优先运行仓库共用的 `ci-local` 入口，否则运行标准的 check、test、
build 和 UI 安装测试，再由配置的模型审核有界结果。命令失败、模型结论无效、模型端点
不可用或回归期间工作区快照变化，都会阻止提交请求。

## 网络代理

Relay 服务在后台运行，不会继承终端里的代理环境变量。如果你的网络需要通过代理才能
访问 Agent 的 API，请在 **设置 → 网络代理** 中设置（Relay 会提供 macOS 系统代理作为
选项）。不设置的话，Claude 请求可能会以 `403 Request not allowed` 失败。

## 执行日志

在任务中打开「日志」，可在「连续输出」和「逐条日志」之间切换。首次打开默认连续输出，
浏览器会记住选择。连续输出保留换行、缩进、常见 ANSI 颜色和文件增删高亮，显示命令和退出码。
可切换自动换行，或复制当前已显示的筛选结果。逐条日志可单独展开和复制。

两种视图都支持搜索、按类型筛选和实时更新。向上滚动可暂停自动跟随，点击「回到最新」恢复。
默认显示最近 100 条匹配日志，点击「显示更早的日志」可继续查看。

## HTML 和图片预览

在 Agent 回复中，点击项目文件链接或用反引号标出的路径（如 `reports/index.html`、`assets/hero.png`）
即可预览和下载。回复和 Markdown 文档中的项目图片可直接点开，在适应窗口与原始尺寸间切换。
支持浏览器可解码的 PNG、APNG、JPEG、GIF、WebP、AVIF、SVG、BMP 和 ICO。

HTML / HTM 可切换静态预览和源码。预览在沙箱中显示，禁用脚本和外部请求。
支持相对于页面的项目内样式表、图片和 CSS 背景图。每次预览最多读取 40 个本地资源引用，
合计 16 MiB。依赖 JavaScript 或远程资源的页面可能显示不完整。

## 任务 API

设置独立的 `RELAY_API_TOKEN` 后，可通过 `/api/v1` 使用[异步任务 API](docs/task-api.md)。
客户端可提交自定义指令、输入、输出结构和 PNG 附件，查询任务结果与用量，或取消任务。默认关闭。

## 生图接口

使用 Relay 鉴权向 `POST /api/images/generations` 发送 JSON，例如 `{"prompt":"清晨的海港，水彩插画"}`。
Relay 通过已登录的 Codex 账号生成一张图片，返回 `data[0].b64_json` 和 `data[0].mime_type`。
可选传入 `accountId`、`model` 或 `projectId`。指定项目时，图片也会存入项目临时图片库并返回 `image.previewUrl`。
生成最长等待 5 分钟。异步提交、幂等重试和鉴权下载请参阅 [异步生图接口协议](docs/image-api.md)。

## 任务上下文与自动压缩

任务标题下方显示最近一次上报的已用 token、当前窗口和占用比例。≈ 表示估算，缺少的读数用
“待上报”或“—”表示。切换 Agent 或账号时，读数随原生会话切换。这里显示当前占用，
累计消耗仍由各自的会话统计记录。

Relay 默认对新旧任务开启自动压缩。正常一轮成功结束后，如果本轮用量达到窗口的 80%，
Relay 会调用 Agent 的压缩功能。已配置的 Claude 提前压缩比例和 Codex 自定义模型的
压缩阈值优先。等待审批、失败、中断、已发生压缩或缺少必要读数时会跳过。
压缩可能使用额度并丢失细节。每个任务可以独立关闭 Relay 自动压缩，仍可手动压缩，
Agent 自身的压缩机制也会继续生效。

## Claude 上下文管理

在 **Agent 设置 → Claude 上下文管理** 中，可选填上下文窗口（token）和提前压缩比例（1–100%）。
设置适用于所有 Claude 账号及自定义 Provider，下次发送消息生效；清空后沿用 Claude 或继承的环境配置。
连接 Ollama 时，例如实际窗口为 64K，可填写 `65536`，压缩比例先试 `50`。
此设置不会修改 Ollama 的实际窗口，请用 `ollama ps` 检查 `CONTEXT`；已有超大会话建议先整理进度再新建任务。
压缩可能丢失历史细节，且需要本机 Claude Code 支持对应环境变量。

## 自定义 Relay

点击页面右上角的设置按钮，可以调整阅读字号和界面语言。你也可以开启任务
完成提示音，在清脆、铃声和电子音之间选择，调节音量并试听。DeepSeek API Key、
自定义模型 Provider 与回归委派、网络代理和交接检查点也在设置中。自动批准为可选功能，默认关闭；开启前请先阅读
设置中的说明。

## 数据存放位置

首次打开旧项目时，Relay 在事务中导入任务和事件，核对数量后提交。原始 `state.json` 保持不变，
新记录只写入 SQLite。升级前请停止旧后端，避免两个版本同时写入。备份时先停止 Relay，再复制
整个项目数据目录，包括存在的 `-wal` 和 `-shm` 文件。回退到旧版只能看到迁移时的快照。

重启后，未完成任务标为已中断，旧审批失效。检查当前工作区后发送消息继续。历史按每页最多
1,000 条事件读取，滚动到顶部或点击“加载更早的消息”可查看之前的记录。

所有数据都保存在本机的 `~/.relay-web/`（或 `$RELAY_DATA_DIR`）下：

```text
auth-token               浏览器访问令牌
provider-settings.json   Provider Key、自定义模型/回归、网络代理、检查点（权限 600）
projects/<hash>/
  tasks.sqlite           项目任务、归档、会话信息和事件
  state.json             旧版本数据，迁移后保留
  memory/                共享项目记忆（MEMORY.md 由 Relay 重建）
  memory-audit.jsonl     记忆变更记录
  checkpoints/           交接用的各任务进度笔记
```

Codex 和 Claude Code 各自的会话历史分别保存在 `~/.codex` 和 `~/.claude`。

## 状态

已实现：

- Codex 与 Claude Code 任务：流式消息、审批、中断、会话恢复、历史记录和 token 用量；
  本地 Codex 会话发现和跨任务活动流。
- 在 Codex 与 Claude 之间切换任务并自动交接，以及可选的进度检查点。
- 两个 Agent 共享的项目记忆，支持导入 Claude 记忆、整理记忆、变更记录和 token 估算。
- Codex 任务可使用 DeepSeek 模型，支持网络代理设置，并显示 Codex 与 Claude 的额度窗口。
- 会话时间线会将连续的执行进度合并到同一张卡片，并在新内容到达时自动滚动，
  让最新回复保持在视野中。
- 每个任务的模型和推理强度由 Agent 保存；其他连接到该 Agent 的设备打开任务时，
  会恢复对应设置。
- 可选的任务完成提示音，支持三种音效、音量调节和试听。
- 适配手机的浏览器界面，包括移动导航抽屉和窄屏布局。
- 命令、文件修改和权限审批；MCP 表单与 URL 确认；Codex 用户输入问题。
- 可选的自动批准功能，默认关闭，并由 Agent 保存设置供已连接设备共享。开启后，
  Relay 会自动批准命令请求、有可审阅差异的文件修改，以及仅对当前轮生效的权限。
  MCP URL、表单和 Codex 提问仍需手动处理。Relay 不会自动打开 MCP URL；不支持的
  表单结构只能拒绝。
- 本地任务缓存，以及 macOS 服务安装方式：`deploy/launchd/` 中的
  LaunchAgent 和 `deploy/homebrew/` 中的 Homebrew Formula/服务。

计划中：抽离独立的本地 Relay Agent、设备配对、托管控制平面、SSH 设备注册和
加密凭据存储。

## 许可证

[MIT](LICENSE)
