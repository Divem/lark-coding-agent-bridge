# lark-channel-bridge

把飞书 / Lark 消息和本地 Claude Code、Codex CLI 或 ChatPage 打通的轻量 bot。用一条命令启动，扫码绑定 PersonalAgent 应用，然后在飞书里和本机编程助手对话，让它读图、处理文件、改代码。

[English README](./README.md)

关于能实现的效果，详情可以阅读[飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)

## 主要功能

- 在飞书私聊直接发消息，或在群里 `@bot`，把任务转给本机 Claude Code、Codex CLI 或 ChatPage。
- **流式卡片**：文本回复和工具调用实时更新在同一张卡片上。
- **COT 过程消息**：可选先发一条过程消息展示 agent 的阶段性文本和工具调用，再单独发送最终答案。
- **会话延续**：每个聊天、话题或文档评论有自己的会话，不会互相串。
- **排队与消息合并**：短时间连续发送的消息会合并处理；任务运行中收到的普通消息会排队到下一轮，`/new`、`/cd`、`/ws use`、`/stop` 这类命令可以中断当前任务。
- **多工作空间**：用 `/cd` 切换当前项目，用 `/ws` 保存和复用常用项目目录。
- **图片 / 文件**：直接发给 bot，bridge 下载到本地后交给本机 agent 处理。
- **卡片按钮**：`/help`、`/ws list`、`/status` 返回可点击的交互卡片。
- **会议智能体**：让 bot 加入飞书会议，结合字幕上下文回答问题，并生成会议纪要。
- **本地 Web 控制台**：在浏览器里管理 profile、回复与访问设置、会议选项和在线 bot。

## 接入 ChatPage

ChatPage profile 把已配置使用者在单聊中发送的文本和富文本交给本机 ChatPage 内置 Agent 的外部委托网关，支持 Unicode emoji 和飞书原生表情。启用流式卡片时可看进度，发送「进度」或 `/status` 可看最近一次 Bridge 任务，`/stop` 会请求 ChatPage 停止。电脑、ChatPage daemon 和目标 Chrome 需要在线，普通 ChatPage 侧栏可以关闭。

1. 在 ChatPage 设置中启用外部工具网关，运行 `ms-chatpage gateway pair --name "Lark ChatPage Bridge" --id lark-chatpage` 配对独立客户端。文本委托需要 `browser:delegate` 和 `browser:metadata`；截图另需 `browser:content`；快捷动作另需 `quick-actions:read` 和 `quick-actions:run`。为测试网页配置允许域名。快捷动作列表与续接时的目标页切换需要 ChatPage 0.123.2 或包含相应网关修复的版本。
2. 在该 Chrome 中打开一个允许域名的网页，执行 `ms-chatpage browser tabs --client lark-chatpage --json` 查标签页 ID；查询标签页时带上设置页复制的 `--instance <id>`，同时确认 `ms-chatpage browser status --client lark-chatpage --json` 中对应实例在线。
3. 在本仓库执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。启动以下命令，用飞书扫码创建或选择适合试跑的机器人，然后在单聊里发文本。

```bash
MS_CHATPAGE_CLIENT=lark-chatpage LARK_CHANNEL_CHATPAGE_TAB_ID=42 LARK_CHANNEL_CHATPAGE_INSTANCE_ID=inst-2-00000000-0000-4000-8000-000000000001 \
  node ./bin/lark-channel-bridge.mjs run --profile chatpage --agent chatpage
```

把 `42` 换成实际标签页 ID。后台服务或多实例场景可在 `~/.lark-channel/config.json` 的对应 profile 对象内保存下面的字段，再启动同一个 profile。把示例 ID 换成目标 Profile 的新版实例 ID。机器人始终需要显式实例绑定，目标离线时会提示。目标标签页关闭或 ID 变化时需重新选择。CLI 不在 PATH 时可设置 `LARK_CHANNEL_CHATPAGE_BIN`。

```json
"chatpage": {
  "clientId": "lark-chatpage",
  "tabId": 42,
  "browserInstanceId": "inst-2-00000000-0000-4000-8000-000000000001",
  "port": 37831
}
```

若希望机器人使用本地项目、命令和 ChatPage 已启用的完整工具集，在 ChatPage 设置的对应客户端授予「完整 ChatPage 委托」。将当前 Bridge Profile 的 `chatpage.mode` 设为 `"full"`，并填写 `chatpage.operatorOpenId`、`clientId` 和 `browserInstanceId`。使用者 ID 取自此飞书应用收到的事件。飞书中用 `/projects` 查看目录，用 `/project <名称或 ID>` 绑定当前会话。新会话默认使用 ChatPage 的默认目录，也可为这个 Bridge Profile 设置 `chatpage.workspaceId`。机器人逐轮以对应客户端查询和停止任务。用 `chatpage.mode: "browser"` 选择浏览器委托。

完整委托可接收图片、文件、音频、视频以及富文本中的附件；需要配套支持 `chatpage_input_asset` 的 ChatPage 扩展、daemon 和 CLI。默认每轮最多 10 件、单件 25 MiB、合计 100 MiB，`attachments.maxFileBytes` 可提高至 ChatPage 的单件 100 MiB 硬上限。任何必要附件失败都会阻止本轮派发。单独的纯文本命令才执行控制；富文本或附件里的 `/new`、`/stop` 作为需求内容。

原件接收与内容理解分别检查：图片需要视觉目标，文本可分页读取，PDF/Office 需要相应原生输入或本机提取器；视频需 ffmpeg/ffprobe，音轨转写还需本机已有的 Whisper 模型。不会自动安装处理器或下载模型；缺能力会明确提示。原生本机 Agent 可用自身文件工具读取受本轮绑定的原件，远程 Runtime 不会收到无效本机路径。当前尚未完成真实飞书桌面/手机验收。

```json
"chatpage": {
  "mode": "full",
  "operatorOpenId": "ou_example",
  "clientId": "lark-chatpage",
  "browserInstanceId": "inst-2-00000000-0000-4000-8000-000000000001"
}
```

首次发送文本会创建 ChatPage 委托会话，后续消息默认续接，Bridge 重启后也会读取原绑定。独立发送 `/New`（大小写均可）或「开启新会话」后，下一条任务会进入新会话，桌面仍可查看旧记录。发送 `/resume` 可查看此单聊里机器人建过的会话，列表按「别名（`/rename`）> 桌面会话标题 > 首个任务摘要」展示会话名，发送 `/resume <编号>` 切回，下一条文本沿用原来的上下文。每轮根据当前授权运行，需要审批时在桌面处理。普通桌面会话与尚未建立绑定的旧版委托不会出现在列表中。

### 在飞书查看桌面历史与完成通知

重载支持会话历史的新扩展并重启 Bridge。在目标 Profile 的 ChatPage 网关设置中，为专用 Bridge 客户端勾选「读取会话历史」。然后在本人机器人单聊发送 `/sessions`，打开会话查看分页消息和进度。点「关注本轮」后，该次桌面执行完成或失败时会主动收到摘要。`/profiles` 和 `/profile <名称>` 可切换查询目标，各 Profile 独立授权。

会话浏览保留 `/resume` 的当前委托会话。关闭侧栏后，在线的电脑、Chrome、daemon 和 Bridge 仍可送达通知。短时断线恢复后会核对原回合终态。关闭该客户端的「读取会话历史」可停止查询和待发通知。

### 同一个机器人切换浏览器 Profile

在目标浏览器启用网关并为机器人的客户端授权，然后在本机运行 `lark-channel-bridge profile attach-browser --profile chatpage`。按网关名称和「本浏览器标识」选择实例，核对切换命令与实际目标后确认。替换已有名称时，用 `--keep-old-as <原目标的新名称>` 保留原浏览器和旧会话的绑定。

保留 `chatpage.browserInstanceId` 和 `chatpage.tabId` 作为 `default`，在同一个 `chatpage` 对象中增加 `browserProfiles`。每个名称对应一个网关实例 ID，`tabId` 可选。各浏览器使用同一个 daemon 和 Bridge 客户端，需要分别在 ChatPage 网关里启用并授权该客户端。

```json
{
  "clientId": "lark-chatpage",
  "browserInstanceId": "inst-2-00000000-0000-4000-8000-000000000001",
  "tabId": 42,
  "browserProfiles": {
    "edge": {
      "browserInstanceId": "inst-2-00000000-0000-4000-8000-000000000002"
    }
  }
}
```

保存配置并重启 Bridge 后，在机器人单聊发送 `/profiles`。回复会显示当前浏览器的网关名称、网关状态、标识末尾和切换命令，例如 `/profile edge`。切换回执和任务卡会显示实际目标。切换后下一条消息开启新会话，已排队或运行中的任务继续使用原 Profile。`/resume <编号>` 会切回该历史会话的 Profile，引用旧回复可以在原 Profile 续聊并保留当前选择。`/new` 沿用当前 Profile。目标离线时任务会提示离线。

完整委托的普通消息默认沿用会话项目。用 `/tabs` 或 `/tab <ID>` 选中的网页只用于下一条文本任务。网页失效且任务尚未开始时，可以在飞书点「重新选网页」或「仅使用项目继续」，在原会话里重试原消息。附加 Profile 使用各自的 ChatPage 默认项目和运行时，可以用 `/projects` 和 `/project` 指定项目。

手机端命令与操作：

- `/task` 查看当前会话的任务卡；运行中的卡片显示步骤和耗时，可请求停止或继续追问。
- `/projects` 或不带参数的 `/project` 打开项目下拉选择卡片，选中后自动切换并发送确认，后续任务使用所选项目。也可使用 `/project <项目名称或 ID>`；同名项目用 ID 区分。
- `/resume` 打开会话下拉选择卡片，选中后切换到对应会话和浏览器 Profile 并发送确认。支持卡片翻页，也可发送 `/resume list <页码>` 或 `/resume <编号>`。
- `/tabs [页码]` 打开网页下拉选择卡片，选中后绑定网页并发送确认，支持卡片翻页；也可发送 `/tab <标签页 ID>`。`/tab default` 清除选择。浏览器委托会持续使用选中的网页，清除后恢复 Bridge 配置的默认标签页。`/shot` 回传目标网页的截图。
- `/actions [页码]` 列出并运行快捷动作；也可发送 `/action <名称或 ID>`。`/pin-action <名称或 ID>` 和 `/unpin-action <名称或 ID>` 管理手机菜单里的固定动作。
- 引用机器人的旧回复发送文本，可续接那条回复所属的会话；`/rename <会话编号> <别名>` 设置列表别名。
- `/resend` 补发尚未取得飞书回执的结果。超过飞书去重时限后，先核对聊天是否缺失，再用 `/resend force` 以新标识补发。

如果升级也涉及 ChatPage 网关，先重载目标 Profile 的新版扩展，再重启 Bridge。更换默认浏览器的实例 ID 后，发送 `/profile default` 选择新实例。更换网关客户端后，发送 `/new` 开启新会话。派发结果不确定时 Bridge 会保留原请求记录，请先核对桌面。最终答案发送失败时，Bridge 会保存结果并在重连或重启后补发。

## 前置条件

- Node.js **>= 20.12.0**
- 本机配置至少一个可用的执行后端：
  - Claude Code：`claude`，安装说明：https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI：`codex`，安装说明：https://developers.openai.com/codex/cli
  - ChatPage：`ms-chatpage` 和已配对的外部网关，见上方接入步骤。
- 一个飞书 / Lark PersonalAgent 应用。首次启动的扫码向导可以帮你创建并绑定。

## 安装

```bash
npm i -g lark-channel-bridge
# 或
pnpm add -g lark-channel-bridge
```

## 首次启动

```bash
lark-channel-bridge run
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 如果终端提示，选择本次要初始化的 agent。
5. 成功后配置写入 `~/.lark-channel/config.json`。

没有指定项目目录也可以启动。bridge 会创建一个 profile 托管的默认工作目录；启动后在飞书里发送 `/cd <path>` 切到实际项目。

如果已经有 PersonalAgent app，可以在初始化时传 `--app-id` 跳过创建应用流程；命令会提示输入 App Secret。

```bash
lark-channel-bridge run --app-id cli_xxx
# 或直接初始化并启动后台服务
lark-channel-bridge start --app-id cli_xxx
```

Lark 国际版应用可加 `--tenant lark`。

## 本地 Web 控制台

启动机器级 supervisor 和 Web 控制台，再在浏览器中打开：

```bash
lark-channel-bridge run --web-ui
# 在另一个终端执行：
lark-channel-bridge ui
```

控制台可以管理本机所有 profile、模型与回复设置、访问控制、会议选项和在线 bot。使用 `lark-channel-bridge ui --print` 只打印地址，不自动打开浏览器。后台运行时使用 `lark-channel-bridge start --web-ui`；管理这个 supervisor 服务时，给 `stop`、`restart`、`status` 或 `unregister` 加上 `--web-ui`。

不带 `--web-ui` 时，`run` 和 `start` 仍以单 profile 无界面模式运行。

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再用系统服务常驻后台：

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

服务层命令必须先全局安装，不能直接用 `npx`。daemon 的 launchd plist / systemd unit / Windows 任务会记录 bridge CLI 的路径；如果这个路径来自 npm 临时缓存，缓存清掉后 daemon 就起不来。`run` 用 `npx` 单次启动没问题。

服务层命令按 profile 注册，每个 profile 有独立服务：

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

平台映射：
- **macOS**：launchd 用户代理 `ai.lark-channel-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `lark-channel-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `LarkChannelBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

### 多 profile：分别运行 Claude 和 Codex

默认情况下，bridge 使用当前激活的 profile；可以通过 `profile use <name>` 切换。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

## 命令速查

### 宿主 CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex|chatpage] [--workspace <path>] [--web-ui] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex|chatpage]
lark-channel-bridge ui [--print]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

```bash
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
lark-channel-bridge profile attach-browser --profile chatpage [--keep-old-as <别名>]
```

对 ChatPage profile，`profile attach-browser` 可以交互式选择并授权一个在线浏览器。替换已有绑定时，`--keep-old-as` 会把原目标及其会话关联保留到另一个名称下。

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### 飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume` | 恢复同 agent、工作目录、权限模式兼容的历史会话 |
| `/status` | 查看 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group` | 移除访问控制条目 |
| `/meeting ...` | 加入、查看、提问、总结或离开飞书会议，见[会议智能体](#会议智能体) |
| `/stop` | 停止当前 run，也可点卡片停止按钮 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 强制 WebSocket 重连 |
| `/doctor [描述]` | 执行低敏诊断 |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

## 回复展示与 COT

`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 先用 COT 消息展示 agent 的过程文本和工具摘要；`详细` 还会展示工具参数和截断后的输出。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

## lark-cli 身份策略

每个 profile 都使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。团队版始终强制使用 `bot-only`。

## 会议智能体

Claude Code 和 Codex profile 可以让 bot 作为真实参会成员加入飞书会议，接收会议字幕、会中消息、成员进退和文档分享事件，结合字幕上下文回答明确的问题并生成纪要。该功能默认关闭，ChatPage profile 不支持 `/meeting` 命令。

### 配置

1. 通过[内测体验群](https://go.larkoffice.com/join-chat/2f4nb0e1-fe00-4f67-bed7-25beaf533fbd)为应用申请「智能体入会」内测权限。该能力由飞书灰度开放。
2. 给应用身份授予以下权限：
   - `vc:meeting.bot.join:write`：入会、离会
   - `vc:meeting.message:write`：发送会中回答
   - `vc:meeting.meetingevent:read`：接收字幕等会中事件
3. 使用长连接事件模式时，订阅 `vc.bot.meeting_invited_v1`、`vc.bot.meeting_activity_v1` 和 `vc.bot.meeting_ended_v1`。
4. 在 Web 控制台开启「会议智能体」（或把 profile 的 `meeting.enabled` 设为 `true`），然后重启 bot。控制台可执行只读权限检查；缺少权限时会提供权限申请页面入口。

### 使用

只有应用 owner 和管理员可以执行 `/meeting` 命令。使用 9 位纯数字会议号入会，不要传会议链接：

```text
/meeting join 123456789
```

在会中消息里发送 `@<bot 当前名字> <问题>`，或使用配置的触发前缀（默认 `@bot`）。语音字幕只作为上下文，不会自行触发 agent；回答可以发到会中、来源 IM 会话或两者。通过 `/meeting ask` 和 `/meeting notes` 发起的请求只回复给命令发送者。

| 命令 | 作用 |
|---|---|
| `/meeting`, `/meeting status` | 查看当前会议会话 |
| `/meeting join <9位会议号>` | 加入会议 |
| `/meeting ask <问题>` | 结合当前字幕上下文私下提问 |
| `/meeting notes [会议号]` | 私下生成简洁纪要 |
| `/meeting transcript [会议号]` | 查看实际提供给 agent 的字幕上下文 |
| `/meeting stop [会议号]` | 中断该会议当前任务 |
| `/meeting leave [会议号]` | 离开会议 |

bot 可以同时跟进多场会议；命令无法确定目标时加上会议号。可选配置包括被邀请时自动入会、字幕缓冲大小、回答位置、触发前缀，以及会议结束后自动把纪要发到来源聊天或应用 owner。自动纪要默认关闭。

## 工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

## 权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

设置 `LARK_CHANNEL_HOME=/path/to/state` 可以迁移整棵本地状态目录。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

## 访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

这是 Claude Code 和 Codex profile 默认的**个人版**。如果要开放给团队使用，可以在 Web 控制台选择**团队版**，或把 profile 的 `mode` 设为 `"team"`：任何人都不受用户或群白名单限制，但管理命令仍仅限 owner 和管理员，lark-cli 也强制只使用应用身份。ChatPage profile 始终使用个人访问规则。

个人版下想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里对**群内所有人**响应 | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看当前 profile 的日志：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## 云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## 常见问题

**bot 没反应 / agent 不回复**：通常是本机 `claude` 或 `codex` CLI 没登录，或者当前会话指向了不存在的工作目录。发 `/status` 看当前状态；`/new` 重开会话往往就好。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：升级到最新版，0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 在 macOS、Ubuntu、Windows 上执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm typecheck` 和 `pnpm build`。

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 许可

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">
