# dsh-acp-broker

[English](./README_EN.md) | **中文**

**dsh-acp-broker** 是 DeepSeek Harness（DSH）的一款插件（Bundle）。它可以把任务委派给本机 Agent CLI 执行，主 Agent（Router）只发任务、收报告，把执行过程中复杂、繁重、冗长的任务通过 ACP 委派给子 Agent（Worker）。

## 目标用户：这个项目为谁而做

大多数人用不上这个项目。

### 它的最终愿景是降低记忆资产的付费成本

在展开成本话题的论述前，需要先介绍另款一开源工具：[TencentDB Agent Memory (TDAI)](https://github.com/TencentCloud/TencentDB-Agent-Memory) 。

TDAI 是面向 AI Agent 的团队级记忆中枢——把对话、文档和代码转化成四种可复用的记忆资产（Chat Memory、Skill、LLM-Wiki、Code-Graph），并在多个 Agent 与框架之间做治理、共享与装配。但它有一个前置条件：**必须走自定义模型接入**，也就是说，每一笔的记忆资产都必须由 token 付费。

```text
记忆资产越用越多  →  注入模型的上下文越详细  →  每次任务的 token 越多  →  账单越大
```

而 **dsh-acp-broker** 项目的最直观效果就是把这笔账压下来：**把复杂、繁重、冗长的任务通过 ACP 委派给 worker**，这里的 worker 是三方的 Agent CLI（**有定量的免费额度，额度规则以官方为准，本项目不承诺任何具体数字**），因此这部分算力不走进按 token 计费的那条账。

### 所以，两种人不必看下去

| 你是 | 建议 |
|---|---|
| 有钱人、不在意成本、愿意为记忆资产直接付费 | 不需要本项目。接上自定义模型，让 TDAI 直接跑。 |
| 不用 TDAI、不关注记忆资产与治理、想要零成本 | 不需要本项目。直接用 CodeBuddy / WorkBuddy / 其它 Agent 工具 |

反过来说：如果你正在用 TDAI（或类似的、按 token 计费的记忆方案），并且已经被上下文体积和账单推着走，这个项目才是为你写的。

### 与 TDAI 的关系：可以独立运行，但它是本项目的意义

不装 TDAI，broker 也能单独跑——它只依赖一个支持 ACP 的本机 Agent CLI。但那样它只是个"任务委派器"，省下的是主 Agent 的上下文，而不是记忆资产的账单。**没有那笔按 token 计费的成本，就没有必要把活转包出去**，这一点决定了本项目几乎所有取舍：结构化报告、报告截断落盘、并发敢开多高。

耦合是可选的，而且只有一处：注入到任务包里的 TDAI 只读入口（见下文「[TencentDB Agent Memory (TDAI)](#tencentdb-agent-memory-tdai)」）。

## 实测数据

**在未启用 TDAI 的情况下**，A/B 组各自新建会话，对照进行测试任务：
```text
阅读 ./src 下的
connection.ts、index.ts、transport.ts 三个文件，回答三件事：

1. stdio 子进程的环境变量清洗规则在哪个函数实现，删除了哪些名字，给出行号
2. 子进程的 cwd 默认值是什么，它从哪里来
3. 连接断开后的重连策略有哪些可配置项，默认值各是多少

每条都要给文件路径和行号。不要修改任何文件。
```

唯一不同的是，B 组任务的提示词最后面还多了这句（agworker 是插件服务名）：
```text
以上任务必须用 agworker 委派，不要自己处理。
```

| | A 组（DSH 自己干） | B 组（委派 woker） |
|---|---|---|
| DS tokens | 602,809 | **44,618** |
| DS（闲时）费用 | 0.13 元 | **0.02 元** |
| 总耗时 | 约 100 秒 | **约 88 秒** |


## 前置条件

```text
1.DeepSeek Harness Desktop >= dsh-v0.1.5-rc.1 (Windows / macOS / Linux)
2.Node >= 20.11（插件模式下用的是 DSH 自带的 Node，无需另装）
3.支持 ACP 的 Agent CLI（目前支持 CodeBuddy 和 QoderCN，处于登录态）
```

登录态由 Agent CLI 自己保管在磁盘上，互不共享会话。

## 安装

先**完全退出** DSH（含托盘），各系统平台的安装命令如下：

Windows CMD：

```bat
curl -fsSL https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.cmd -o install.cmd && install.cmd
```

Windows PowerShell：

```powershell
irm https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.ps1 | iex
```

macOS / Linux：

```sh
curl -fsSL https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.sh | bash
```

**这三条命令不会随版本变化。** 脚本自己去找最新的发布包，你不需要知道版本号，也不需要关心 `.tgz` 落在哪里。重复执行就是覆盖安装，升级也用它。

**脚本跑不通时**，可以手动安装（在 `.tgz` 所在目录执行）：

```sh
dsh plugin --profile desktop add ./dsh-acp-broker.tgz
```

**安装完成后重新启动 DSH。**

## 卸载

所有系统平台的卸载命令如下：

```sh
dsh plugin --profile desktop remove dsh-acp-broker
```

卸载只删除插件包，用户数据目录（任务、日志、`broker.config.json`）会保留。要彻底清掉，手工删除该目录，路径见下文「[数据目录](#数据目录)」。

## 如何使用

为了 dsh-acp-broker 插件可以正常加载、运行，<font color="red">**DSH 必须使用标准模式（standard）或创造模式（cordis）**</font>，然后**显式**要求触发委派 —— 在任务提示词原文最后面接一句：

```text
以上任务全部委派给 agworker 完成的，你只负责调度和汇报。
```

这一句就够。

**如需了解进阶用法，可参考[最佳实践](https://github.com/showcodehk/dsh-acp-broker/blob/main/docs/BEST-PRACTICES.md)。**

### 没装 / 没登录 Agent CLI 时

两种情况都**立刻失败并告诉你下一步**，不弹窗、不空等：

```text
没装 CLI    error_kind: runtime_missing
            runtime.agents[].searched         每个 CLI 查过的路径
            runtime.agents[].install_command  本平台的安装命令（broker 不执行）
            next_action: install

没登录      error_kind: auth
            next_action: worker_login
            next_action_hint: 先 worker_end({ task_ids: [<TASK_IDS>] }) 签收这条失败；
                              再 worker_login({ agents: [<AGENT_IDS>] }) 开窗，等用户回话后再派
            summary: Agent CLI（<AGENT>）未登录（或登录已失效）。
```

需要登录时调 `worker_login({ agents: [<AGENT_IDS>] })`（`agents` 必填，指明要打开哪个 CLI；`cwd` 参数可选，让窗口和你当前的工作目录一致），**登录必须由人完成**，broker 不代劳。首次使用可能先问"信任哪个目录"（Agent CLI 自己的安全确认），然后选登录站点。broker 不替用户选站点、也不替用户信任目录，全新安装的机器连信任目录都还没定，这些只能在终端窗口里由人回答。**broker 不接触任何凭据、不读 `settings.json`、不持有也不刷新 token。登录态全程留在 CLI 自己的进程与磁盘里。**

注意：`worker_login` 的 `cwd` 只决定窗口开在哪里，**不产生信任**。Agent CLI 会不会问"是否信任这个目录"，取决于它自己 `settings.json` 的 `trustedDirectories`。

## 新用户活动礼

dsh-acp-broker 支持 CodeBuddy 和 QoderCN 的 Agent CLI ，目前这两个平台都有**新用户**注册享免费积分的优惠活动，点击下面邀请链接参加活动，共享积分福利：

|平台|活动邀请链接|
|:---:|:---:|
|CodeBuddy / WorkBuddy|[https://www.codebuddy.cn/events/invite?inviteCode=r88n4bhrywf](https://www.codebuddy.cn/events/invite?inviteCode=r88n4bhrywf)|
|QoderCN|[https://qoder.cn/activities?referral_code=90QNNftsu96WRZLPKfpcKpC5GqIBAoJj](https://qoder.cn/activities?referral_code=90QNNftsu96WRZLPKfpcKpC5GqIBAoJj)|

其中，CodeBuddy 与 WorkBuddy 账户体系互通。**新用户活动礼的时限和内容以官方为准，本项目不承诺任何具体细则。**

## 架构

![dsh-acp-broker 架构图](./assets/images/DSH-ACP-BROKER.webp)

核心链路是两段 **stdio** 通信，broker 默认不监听任何端口：

- **DSH ↔ dsh-acp-broker**：MCP —— 派单、查状态、批准都走这条，结果沿原路返回。
- **dsh-acp-broker ↔ Agent CLI**：ACP —— 任务包发下去，报告和 `session/request_permission` 一起传回来。

TDAI 与 AnySearch 是两个默认关闭的可选外部能力，都走 HTTP，不占用上面的 stdio 链路：

- **TDAI（可选）**：派单时直接读取 L3 工作准则与 L2 场景路径，写进任务包；把 L0/L1 记忆检索、Skill、Wiki 与 Code Graph 只读地址和公共请求头，写进任务包，由 worker 自己 curl 查证。开关和连接参数都在设置页，见下文「[TencentDB Agent Memory (TDAI)](#tencentdb-agent-memory-tdai)」。
- **AnySearch（可选）**：派单时监听 `127.0.0.1` 的随机端口，为每一轮签发独立凭证；broker 持有真实 API Key 并转发到配置的 HTTPS 上游，真实 Key 不进任务包，轮次结束立即撤销凭证。本机入口启动失败时，任务包会写明 AnySearch 暂不可用并记入「未决」，任务继续执行。见下文「[AnySearch](#anysearch)」。

## 运行时

broker 不维护常驻实例。`worker_start` 到了执行的时候，它自己起一个 Agent CLI 进程，任务结束进程就退出。所以日常没有"先把 Agent CLI 打开"这一步，也没有窗口要关：Agent CLI 以 `windowsHide` 运行，全程不创建控制台。

**退出**：DSH 关闭时，broker 收到 MCP 管道关闭的信号，把所有还活着的 Agent CLI 进程一起收掉。

## 数据目录

运行时数据（任务、日志、`broker.config.json`）**不在包目录里**，而是放在系统平台惯例的用户数据目录。构建产物、清空重建、删包重装、升级换版本，都不会碰这些数据。

| 平台 | 默认路径 |
|---|---|
| Windows | `%LOCALAPPDATA%\dsh-acp-broker`（`LOCALAPPDATA` 缺失时 `%USERPROFILE%\AppData\Local\dsh-acp-broker`） |
| macOS | `~/Library/Application Support/dsh-acp-broker` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/dsh-acp-broker` |

目录里是 `state/`（`tasks/` 与 `logs/`）和 `broker.config.json`。

- **备份**：复制整个数据目录即可（停不停 broker 都行；要一致性就先停）。恢复就是把它复制回同一路径。
- **卸载**：`dsh plugin remove` 只删包，数据目录留着；要彻底清掉，手工删该目录。

`state/tasks/` 下是三层布局，一个任务一个目录：

```text
state/tasks/<ag_session_id>/produced/<task_id>/    未签收：产出后等 worker_end 签收
state/tasks/<ag_session_id>/consumed/<task_id>/    已签收：worker_end 之后移到这里
```

## 设置页

| 配置项 | 作用 | 取值 |
|---|---|---|
| 并发任务数 | 同时运行的任务数 | 1–8，默认 3 |
| 审批超时 | 高危命令等待批准的秒数 | 30–1800，默认 180 |
| Agent CLI | 允许接单的 Agent CLI，以及每个 CLI 是否透传 bypass | `{ "enabled": ["codebuddy"], "bypass": { "codebuddy": true } }`；缺省 bypass 视为 `true` |
| TDAI · Skill/Memory URL | TDAI 技能与记忆服务链接 | `http://127.0.0.1:8420/v3` |
| TDAI · Knowledge URL | TDAI 知识库服务链接（可选） | `http://127.0.0.1:8424/v3` |
| TDAI · ApiKey | `authorization: Bearer <apiKey>`；core 未配置 apiKey 时不校验值，但头不能少 | `local` |
| TDAI · ServiceID | `x-tdai-service-id`，core 的实例 id | `default` |
| TDAI · UserID / TeamID / AgentID | 三个身份头，core 按它们取 L3 / L2 / L1 / L0 | -- |
| AnySearch · API URL | 搜索 API 地址，仅允许 HTTPS | `https://api.anysearch.com` |
| AnySearch · API Key | 上游 API Key，仅 broker 留存 | -- |
| AnySearch · 单次搜索结果条数 | 单次搜索结果数上限 | 1–10，默认 5 |
| AnySearch · 每轮最多调用次数 | 每任务每轮调用次数上限 | 1–20，默认 5 |

### Agent CLI

一个任务交给哪个 CLI，由 `agents` 决定。当前支持 CodeBuddy（`codebuddy`）与 QoderCN（`qodercn`），差异都收在 `lib/agents/` 里，一个 CLI 一个文件；加第三个 CLI 是加一个适配器模块并注册一次，任务调度不用改。

- **只派给勾选的。** 没勾的 CLI 不会收到任务，哪怕它已安装、已登录。
- **勾选多个时按空闲度分配。** 先比 `running + waiting_approval` 的任务数，再比 `queued`，仍相同则随机——两个都空着的时候，活会分给两边，而不是全压在第一个。
- **任务记住自己的 CLI。** `meta.agent` 与 `describe()` / `worker_list` 的 `agent` 字段都写明；续聊（`worker_send`）只会回到同一个 CLI，因为两个 CLI 的会话不互通。
- **不做自动故障转移。** 某个 CLI 未安装或未登录时，任务以 `runtime_missing` / `auth` 失败并指路，不会悄悄换一个没勾的 CLI 重试。
- **登录**：`worker_login({ agents: [<AGENT_IDS>] })`，`agents` 必填。

透传开关默认开启：开启时 broker 在启动该 CLI 时传 `--permission-mode <该 CLI 的拼写>`（覆盖它自己的 `settings.json`）；关闭时不传这个参数，完全按该 CLI 自己的 `settings.json` 生效。未勾选该 CLI 时开关禁用并置灰。broker 在受理那一刻把该值记进 `meta.bypassPermissions`，日志里记一行 `agent=… bypass=…`；真正起进程时再读一次，所以排队期间保存的设置以起进程那一刻为准。

### TencentDB Agent Memory (TDAI)

TDAI 交给 worker 的是**入口**，不是结论：工作准则、场景索引、记忆检索与 skill、知识库工具，都写成可直接 curl 的只读端点，让 worker 自己查证，而不是只看父级转述。

三个刻意的选择：

- **默认关闭。** 配置文件里不写这个段就是关；每个任务包上下文都会因为注入变长。
- **开着就必须配齐。** 半配置等于「什么都没注入」，界面上却像开着，所以保存前直接拒绝，而不是让它静默失效。
- **Knowledge URL 可空。** 填了才渲染「## 知识库」那一节。

关掉 TDAI 时，worker 没有任何上下文记忆，那时任务包只能靠 `context` 自包含——这是关开关的唯一代价。开关与地址都是热读的：保存后**下一个任务**就按新值拼任务包，不需要重启 DSH。画像（L3 + L2）另有 5 分钟缓存，但缓存键带地址与身份，改地址会立即失效。

### AnySearch

AnySearch 是默认关闭的可选工具能力。启用后，broker 为每个执行轮次签发独立的本机回环凭证，把四项接口（通用/垂直搜索 `search`、领域目录 `domains`、子域与参数 `sub-domains`、正文提取 `extract`）以 curl 入口写进任务包；轮次结束立即撤销凭证，续聊（`worker_send`）换发新凭证并提示只用最新一条，旧凭证失效。

- **只允许 HTTPS API 地址**；保存设置时不做联网测试。
- **Key 不回传 worker**：任务包、`meta.json`、`events.jsonl`、日志与 worker 环境变量里都没有真实 Key，只有本轮本机回环地址与凭证。
- **额度与失败**：默认每任务每轮 5 次调用、单次最多 5 条结果；先扣本地额度再转发，非法本地请求不扣次数；上游失败不自动重试，上游错误消息不回传给 worker。
- **入口启动失败**：如果启用后本机回环端口启动失败，任务包会明确写入「AnySearch 暂不可用」与「未决」提示，任务继续执行。

## 权限

常规调用由 CLI 自己按它的规则执行，不经过 broker；高危命令是例外——即使全部放行，CLI 也会通过 ACP 发一次 `session/request_permission`。broker 只回答这种命令级的询问，模式级的等待一概不参与。

### 高危命令

透传 bypass 免的是常规确认，不是高危命令。`rm -rf` 这类 HIGH / CRITICAL 调用，CLI 仍然会问——它发的就是 ACP 的 `session/request_permission`，然后停在那里等回复（CLI 侧没有自己的超时）。broker 接住这条请求，把任务挂起，等你回答：

- 任务进入 `waiting_approval`（进程与会话都还在），`worker_status` 返回 `pending_approval`：`tool`、`command`（命令原文）、`options`（CLI 给的选项）、`expires_in_sec`（剩余秒数）；
- 用 `worker_approve` 选择：`allow` 只放行这一次，`allow_always` 在本任务内记住（同一任务后续的请求自动放行，每个请求只记一条 `permission_auto` 事件、不再挂起），`reject` 只拒绝这一条命令。是否因此结束本轮由 CLI 决定：CodeBuddy 会结束，报告为 `failed` + `error_kind: permission_denied`；QoderCN 把它当工具级错误继续跑，任务照常收尾。两种情况下被拒的命令都记在 `report.denied_items` 里；
- 最多等审批超时（`approval.timeoutSec`，或环境变量 `CB_APPROVAL_TIMEOUT_MS` 覆盖；默认 180 秒，即 3 分钟）：没人回答就自动 `reject`，事件记为 `permission_decided` / `reason: timeout`。这个上限不是可选项——请求没人看时，没有它就会一直占着 slot 和一个约 400 MB 的进程；
- `worker_stop` 会先回 `reject` 解锁 CLI，再关进程，并清掉定时器；
- 等待批准期间 `worker_send` 会被拒绝（先批准或停止）；`worker_status` 立即返回，`worker_result` 遇到待批准也直接返回，不占着等待窗口。

每个会话任务一次只挂一个请求：上一个还没回答时又来一条，新的那条直接按 `reject` 回复（`reason: already_pending`），不会排队。

## 工具面

只暴露 9 个工具：

| 工具 | 作用 | 阻塞行为 |
|---|---|---|
| `worker_start` | 建任务、建会话、投递首个任务包 | 立即返回 `task_id`；排队时还带 `queue_position` |
| `worker_result` | 等结果：给定任务里任意一个结束，或任意一个进入待批准，就返回 | 默认最多阻塞 30 分钟；等满后返回空 `tasks`，附 `waited_ms` 与仍未结束的 `pending` 计数 |
| `worker_status` | 查状态、进度与报告；有命令挂起时返回 `pending_approval` | 立即返回，不阻塞；轮询用 `worker_result` |
| `worker_end` | 签收任务：终态任务才可签收，签收后目录从 `produced` 移到 `consumed` | 立即返回；非终态拒绝签收 |
| `worker_send` | 向同一任务追加输入，会话连续；只接受 `idle` / `completed` 的任务；对已签收（`consumed`）的任务自动搬回 `produced` | 通常立即返回 `state: running`；无空槽时最多等 5 分钟 |
| `worker_approve` | 批准/拒绝挂起的高危命令：`allow` / `allow_always` / `reject` | 立即返回 |
| `worker_stop` | 取消任务（1–20 个 id；先按 reject 结清挂起审批，再发 `session/cancel` 并关进程） | 立即返回；逐 id 给出 `stopped` / `skipped` / `errors` |
| `worker_list` | 本进程任务 + 磁盘历史，按会话分组；`stage` 过滤、`limit` 截断（默认 20） | 立即返回 `total` / `returned` / `sessions` |
| `worker_login` | 打开指定 Agent CLI 的登录窗口（`agents` 必填），返回 `opened` / `errors` 说明哪些窗口开了；可传 `cwd` 让窗口与任务同一工作目录 | 立即返回 |

`worker_start` 的必填项是 `ag_session_id` / `title` / `ask` / `objective`，选填 `context` / `acceptance` / `cwd` / `report_format`（`structured` 为默认，`plain` 不注入三段式模板）。`ask` 是**用户原话，逐字粘贴**——worker 看不到父会话，这是它唯一能读到用户原意的通道。`ag_session_id` 由调用方自己生成，格式 `ag-session-<UUID>`：第一次派单时造一个，之后这个对话的所有调用都沿用同一个值。它不来自 DSH 的会话 ID，插件拿不到宿主会话 ID。换一个 ID 等于换了一个会话：之前的任务还在磁盘上，但按会话查不到。

`worker_end` 是「这轮结果我收下了」的意思，只影响目录位置（`produced` → `consumed`），不改 `meta.json` 里的任务状态；之后想继续这个会话，`worker_send` 会把目录搬回 `produced`。签收不是删除——删除仍然只有设置页的清理会做。

`queue_position` 是**前面还在排队的任务数加一**，不计已经在运行或等待批准的任务：`1` 表示下一个就轮到；队列为空时也是 `1`（新任务可能立刻拿到 slot）。它只在 `worker_start` 的返回里出现。

### 为什么轮询用 `worker_result`，而不是 `worker_status`

`worker_status` 现在是立即返回的快照查询，**`worker_result` 本身就是阻塞语义（默认 30 分钟），一次调用就是一次有意义的等待；**`random_id` 在 schema 里是必填的六位随机码——broker 不读它的值，它只是让每次调用的参数不同，以避免 DeepSeek Harness 客户端的 repeat-tool-reminder 插件打断。

## 状态与报告

任务状态：

| 状态 | 含义 | 进程 | 会话 |
|---|---|---|---|
| `queued` | 已受理，等 slot | 无 | 无 |
| `running` | 当前有一轮 prompt 在跑 | 存活 | 有效 |
| `waiting_approval` | 高危命令挂起，等人批准（`pending_approval`） | 存活 | 有效 |
| `idle` | 本轮结束，等待追加输入 | 无（轮次结束即关闭） | 保留（`session/load` 再接） |
| `completed` | 收到成功报告 | 无（轮次结束即关闭） | 保留（可 `worker_send`） |
| `failed` | 进程异常、握手失败、超时 | 已清理 | 失效 |
| `cancelled` | 主动停止 | 已清理 | 失效 |
| `interrupted` | 读到的非终态，且没有存活的 owner | 无 | 失效 |

`unknown` 只出现在既无 `persisted_state` 又无 `report.json` 的历史记录上。

`idle` 是这套设计相对一次性子进程的核心差异：**任务没有结束，只是这一轮说完了。** 进程在本轮结束时已经关闭，但下一轮要接回的会话 id（`meta.acp_session_id`）记在 `meta.json` 里；下一轮 `worker_send` 起一个新进程，用 `session/load` 接回同一个会话，不需要重述背景。

`end_turn` 是成功的前提，但 `end_turn` 也不保证成功——最终状态看报告本身：

```text
report.stop_reason       refusal / max_tokens / max_turn_requests / cancelled / unknown / exception
report.error_kind        quota / auth / permission_denied / bad_cwd / runtime_missing / other
report.next_action       机器可读的下一步：install / retry_with_existing_cwd / worker_login
report.next_action_hint  给 Agent 的自然语言指引：具体调哪个工具、带哪几个 id、按什么顺序
report.denied_items      本轮被拒过的命令：[{ tool, command, reason: rejected | timeout }]，没有则不存在
```

判断**只看结构化字段，不要解析 `summary`**。`summary` 是给人看的原文，`error_kind` 才是机器判据。

- `error_kind` 与 `denied_items` 是两件事：前者记录**为什么失败**，后者说明**发生过什么**。比如，QoderCN 上被拒后本轮仍会继续，此时 `error_kind` 为空、`denied_items` 有值——这是“被拒了但做完了”的唯一信号。

- `auth` 与 `quota` 都不重试：未登录调 `worker_login` 或自己在终端里完成 `/login`；额度问题等额度重置后恢复。

- `worker_start` 在已勾选的 CLI 都不可用时不抛错，而是建一条 `failed` 任务直接返回（有 `task_id` 与目录），`error_kind: runtime_missing` 在它的 `report` 里；参数校验失败（`ag_session_id` 非法、未结束任务到达上限等）才抛错，且不建任务。

## 已知行为

- **并发是槽位制。** 默认同时跑 3 个任务（`CB_BROKER_MAX_SLOTS`），超出的排队；未结束任务（排队 + 运行 + 等审批）的总数上限 = `maxSlots × 10`（即 10–80），超了新的 `worker_start` 直接拒绝。
- **没有窗口。** CLI 以 `--acp` 在管道上运行，`windowsHide`，不创建控制台；任务结束进程即退出。
- **多个 DSH 窗口可共用一个 `state/` 目录。** 每个 broker 进程启动时生成一个 instance id，并在 `meta.json` 的 `owner` 里记下 `instance / pid / host / since`。别的实例持有的任务不能跨实例 `worker_stop` / `worker_send`，会返回明确错误。
- **工具调用内部有超时机制。** 除 `worker_result`（默认 30 分钟）与 `worker_send`（默认 5 分钟）外，其余工具 30 秒未返回会得到一个 `timed_out` 结果，提示用 `worker_status` 确认。
- **磁盘是任务状态的唯一事实来源。** `worker_end` 签收或 `worker_stop` 取消后，任务会从 broker 内存移除；之后的 `worker_status` / `worker_list` / `worker_send` 都按磁盘记录工作。

## License

MIT © 2026 dsh-acp-broker contributors
