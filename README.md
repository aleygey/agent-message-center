# Agent Message Center

Agent Message Center 是一个独立的消息与事件平台。它连接运行在本机或远程机器上的 Agent，把外部事件转换为 Session 消息，并统一记录 Agent 的消息、运行状态和工具事件。

当前代码包含：

- Web 消息中心与蓝白管理界面；
- 本机/远程 Runner，自动启动和维护 Adapter Plugin；
- OpenCode、Codex、Claude Code Adapter；
- HTTP/Webhook、MCP、Schedule Connector；
- CloudEvents 风格事件入口与 SSE 订阅；
- 简单的“事件 → Session 消息”自动化；
- Adapter/Connector Plugin SDK；
- D1 持久化、投递租约、幂等和运行日志。

## 快速开始

要求：Node.js `>=22.13.0`、Bun，以及至少一种已安装并登录的 Agent 工具。

```bash
bun install
bun run start:local
```

打开 `http://127.0.0.1:3000`。本地 Runner 会自动注册；在 Agent 页面点击“添加 Agent”，选择 OpenCode、Codex 或 Claude Code，填写工作目录即可。

命令行直连模式：

```bash
bun run center --opencode --workspace /absolute/path/to/project
bun run center --codex --workspace /absolute/path/to/project
bun run center --claude --workspace /absolute/path/to/project
bun run center --all --workspace /absolute/path/to/project
```

`bun run desktop` 会启动消息中心、本地 Runner，并打开系统浏览器，可在 Windows、Ubuntu 和 macOS 的项目目录中使用。

## 使用流程

1. Runner 注册运行机器；
2. 用户在前端创建 Agent Instance；
3. Runner 下载配置并启动对应 Adapter Plugin；
4. Adapter 启动或连接原生 Agent，注册 Session；
5. Web、HTTP、MCP 或 Connector 向 Session 发送消息或发布事件；
6. Adapter 领取 Delivery，调用原生 Agent，并发布 Observation 与 Outcome；
7. 前端通过消息时间线和事件流查看状态与结果。

## 远程 Runner

全局安装当前项目的命令入口：

```bash
npm install -g /absolute/path/to/agent-msg-center
```

在 Ubuntu、Windows 或 macOS Agent 机器上完成配对：

```bash
amc-runner pair \
  --center http://MESSAGE_CENTER_HOST:3000 \
  --token YOUR_API_KEY

amc-runner start
```

Ubuntu 可生成 systemd unit：

```bash
amc-runner service-unit
```

Runner 只需访问消息中心。由 Runner 启动的 OpenCode Server 默认监听 `127.0.0.1`，无需向局域网暴露。

如果消息中心本身运行在 Ubuntu，并由 Windows 浏览器访问：

```bash
AGENT_MSG_CENTER_API_KEY=replace-with-a-random-secret \
bun run center --runner --listen 0.0.0.0 --port 3000
```

随后访问 `http://Ubuntu-IP:3000`，在前端设置中填写同一个 API Key。`--listen` 支持 `127.0.0.1`、`0.0.0.0`、`::1` 和 `::`，`--port` 可指定端口。

## Agent Adapter

### OpenCode

Managed 模式由 Adapter 启动：

```text
opencode serve --hostname 127.0.0.1 --port <free-port>
```

Adapter 自动生成本地 Basic Auth 凭据，只用于保护它创建的 OpenCode HTTP 服务。消息通过 `/session/:id/prompt_async` 提交，`/global/event` SSE 被转换为 Session、Run、Message 和 Tool Observation。

Attach 模式连接已有服务，在前端高级选项或环境变量中配置：

```bash
OPENCODE_URL=http://127.0.0.1:4096
OPENCODE_USERNAME=opencode
OPENCODE_PASSWORD=secret
```

### Codex

Adapter 启动 `codex app-server --stdio`，通过 JSONL 调用 `thread/start`、`thread/resume`、`turn/start` 和 `turn/steer`。它管理独立的 Codex Thread，并将 App Server notification 转为 Observation。

默认边界：

- `CODEX_SANDBOX=workspace-write`；
- `CODEX_APPROVAL_POLICY=never`；
- `steer_current` 只作用于本 Adapter 创建且 Turn ID 精确匹配的活动 Turn；
- Codex Desktop 当前正在展示的会话不会被自动接管。

### Claude Code

Adapter 使用 Claude Code CLI 非交互流：

```text
claude -p --input-format text --output-format stream-json --verbose
```

首次运行记录 Claude Session ID，后续消息使用 `--resume` 续接。Assistant、Tool Use、Tool Result 和 Result 被转换为统一 Observation。当前支持 `enqueue_next`。

### Session 注册策略

每个 Agent Instance 可配置：

- `managed_only`：只注册 Adapter 创建或管理的 Session；
- `workspace`：注册当前工作目录中的 Session；
- `allowlist`：注册显式允许的原生 Session ID；
- `all`：注册 Adapter 能发现的全部 Session。

Managed 模式默认使用 `managed_only`，Attach 模式默认使用 `workspace`。

## 外部事件与消息

### 直接发送消息

```bash
curl -sS http://127.0.0.1:3000/api/v1/send \
  -H 'content-type: application/json' \
  -d '{
    "session_id": "ses_REPLACE_ME",
    "text": "检查测试失败并完成修复。",
    "source": "mail:message-123",
    "idempotency_key": "mail:message-123"
  }'
```

### 发布事件

事件入口采用 CloudEvents 1.0 字段。指定 `target.session_id` 时，`data.text` 会直接进入目标 Session：

```bash
curl -sS http://127.0.0.1:3000/api/v1/events \
  -H 'content-type: application/json' \
  -d '{
    "specversion": "1.0",
    "id": "mail-message-123",
    "source": "mailbox://support",
    "type": "email.received",
    "target": { "type": "session", "session_id": "ses_REPLACE_ME" },
    "data": { "text": "请分析这封邮件并拟定回复。" }
  }'
```

省略 `target` 后，事件会保留在事件日志中，并由匹配的自动化规则处理。事件流可通过 `GET /api/v1/events` 查询，通过 `GET /api/v1/events/stream` 订阅。

### 定时事件

复制并修改 `examples/schedules.json`，然后启动 Schedule Connector：

```bash
bun run connector:schedule -- --config examples/schedules.json
```

每条计划可使用一次性 `at`，或使用 `every_seconds` 重复执行。计划发布统一 Event；可直接指定 `target_session_id`，也可交给自动化规则选择目标 Session。

## MCP Connector

```bash
bun run mcp
```

Host 配置：

```json
{
  "mcpServers": {
    "agent-message-center": {
      "command": "node",
      "args": ["/absolute/path/to/agent-msg-center/connectors/mcp/server.mjs"],
      "env": {
        "AGENT_MSG_CENTER_URL": "http://127.0.0.1:3000",
        "AGENT_MSG_CENTER_API_KEY": ""
      }
    }
  }
}
```

工具：

- `list_agent_sessions`
- `send_to_agent`
- `get_message_status`
- `get_recent_agent_activity`
- `publish_agent_event`

MCP Connector 是平台上的一个上层应用。任何 Agent Host 都可以通过这些工具查询 Session、发送任务和读取事件，从而组合 Agent-to-Agent 调用。

## Plugin 与 SDK

Plugin 是 Runner 可安装、可启动的扩展包，包含 `plugin.json` 和运行入口。内置 Plugin 位于 `plugins/adapters` 与 `plugins/connectors`。

`packages/plugin-sdk` 提供开发 Plugin 的公共代码：

- `defineAdapter`、`AdapterPluginRuntime`
- `defineConnector`、`ConnectorPluginRuntime`
- `publishEvent`、`send`、`listEvents`
- Manifest 校验、幂等键和测试 Harness

Adapter Plugin 负责原生 Agent ↔ 统一 Session/Delivery/Observation/Outcome。Connector Plugin 负责外部系统 ↔ Event/Message API。

开发方法和最小代码见 [Plugin SDK 1.0](docs/plugin-sdk.md) 与 [Connector 示例](examples/connector-plugin.mjs)。

## 核心对象

- `Runner`：一台可执行 Plugin 的机器；
- `AgentInstance`：Runner 上一个 Agent 配置实例；
- `Adapter`：原生 Agent 协议驱动；
- `Session`：可寻址的 Agent 上下文；
- `Event`：Connector 输入或统一 Agent 输出视图；
- `Intervention`：准备应用到 Session 的输入；
- `Delivery`：带 Lease 的投递记录；
- `Observation`：Agent 已发生的运行事实；
- `Outcome`：Adapter 对 Intervention 应用结果的反馈；
- `Automation`：通用 Event 过滤与 AgentInstance/Session 投递规则；
- `RoutingJob`：与 Event 原子写入、可租约重试的持久路由任务；
- `AutomationExecution`：单条规则对单个 Event 的隔离执行与诊断记录。

## API

```text
GET  /api/v1/health
GET  /api/v1/activity

GET/POST /api/v1/runners
GET      /api/v1/runners/:id
POST     /api/v1/runners/:id/heartbeat
GET      /api/v1/runners/:id/assignments

GET/POST    /api/v1/agent-instances
GET/PATCH/DELETE /api/v1/agent-instances/:id
POST        /api/v1/agent-instances/:id/status

GET/POST /api/v1/adapters
GET      /api/v1/adapters/:id
POST     /api/v1/adapters/:id/heartbeat
GET      /api/v1/adapters/:id/deliveries

GET/POST /api/v1/sessions
GET      /api/v1/sessions/:id

POST     /api/v1/send
GET/POST /api/v1/interventions
GET      /api/v1/interventions/:id
POST     /api/v1/deliveries/:id/ack
GET/POST /api/v1/outcomes

GET/POST /api/v1/observations
GET/POST /api/v1/events
GET      /api/v1/events/stream
GET      /api/v1/events/:id/trace

GET/POST    /api/v1/automations
GET/PATCH/DELETE /api/v1/automations/:id
POST        /api/v1/routing-jobs/process
GET         /api/v1/plugins
```

成功响应为 `{ "data": ... }`，失败响应包含 `error.code`、`error.message` 和 `request_id`。文本上限为 65,536 UTF-8 bytes。

完整语义见 [Adapter Contract 1.0](docs/protocol.md)。

## 验证

```bash
bun run lint
bun run build
bun test
```

## 后续迭代

- 生产级用户、Runner 与 Connector 凭据管理；
- Windows 签名安装包和 Ubuntu 安装包；
- 邮件、Slack、Teams 等 Provider Plugin 与可插拔路由策略（含可选 LLM 路由）；
- Plugin 安装、升级和兼容性管理；
- 跨用户 Agent-to-Agent 授权与审计。
