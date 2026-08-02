# Agent Message Center Protocol 1.0

- 状态：已实现
- 核心传输：HTTP/JSON、SSE
- 事件信封：CloudEvents 1.0 字段
- Adapter Contract 1.0

## 1. 平台分层

```text
Connector / Web / MCP
          │
          ▼
Event + Message API
          │
          ▼
Intervention + Delivery Queue
          │
          ▼
Runner → Adapter → Native Agent
          │
          ▼
Observation + Outcome
```

Runner 负责进程生命周期。Adapter 负责原生协议映射。Connector 负责外部来源映射。Core 只处理统一实体、状态、租约和路由。

## 2. Event Protocol

Connector 事件使用以下信封：

```json
{
  "specversion": "1.0",
  "id": "mail-message-123",
  "source": "mailbox://support",
  "type": "email.received",
  "subject": "thread/456",
  "time": "2026-08-01T12:00:00.000Z",
  "expiresat": "2026-08-01T12:15:00.000Z",
  "datacontenttype": "application/json",
  "target": {
    "type": "session",
    "session_id": "ses_01"
  },
  "data": {
    "text": "分析邮件并拟定回复。"
  },
  "extensions": {},
  "idempotency_key": "mailbox:support:message-123"
}
```

必填字段：`source`、`type`。服务端可生成 `id` 和 `time`。

路由语义：

- 带 `target.session_id`：要求 `data.text` 或 `data.message={type:"text",text:"..."}`，创建一条 Intervention；
- 无 `target`：持久化为 `unrouted` Event，由 Automation 按 `type` 匹配；
- 相同 `idempotency_key` 只允许重放相同事件；
- `expiresat`、`deadline` 或 `ttl_seconds` 设置路由 deadline；过期后 Event 仍可查询，但不再创建新的 Intervention；
- Agent Observation 在查询层转换为相同的 Event 视图，`source=agent://<adapter_id>`；
- `GET /api/v1/events/stream` 使用 SSE 推送统一事件。

Event 只携带 JSON。大文件和大结果由 Connector 保存到对象存储，并在 `data` 中发送受控引用、大小、媒体类型和内容摘要。

## 3. Control Protocol

### Intervention

Intervention 表示需要应用到 Session 的输入：

```json
{
  "session_id": "ses_01",
  "source": "mail:message-123",
  "mode": "enqueue_next",
  "expect": "applied",
  "fallback": "reject",
  "content": { "type": "text", "text": "检查测试失败。" },
  "idempotency_key": "mail:message-123"
}
```

Mode：

- `enqueue_next`：在 Agent 可开始下一轮时创建新 Turn；
- `steer_current`：向活动 Turn 注入内容，需要 `expected_run_id`；
- `fallback=enqueue_next`：`steer_current` 无法应用时排到下一轮；
- `fallback=reject`：精确语义无法满足时拒绝。

`POST /api/v1/send` 是文本消息的简化入口，固定生成 `enqueue_next` Intervention。

### Delivery

Intervention 与 Delivery 在一个 D1 batch 中创建。Delivery 状态：

- `queued`
- `leased`
- `accepted`
- `failed`
- `expired`

Adapter 轮询自己的 Delivery。领取后获得 `lease_token` 和过期时间。ACK：

- `accepted`：Adapter 已完成原生调用；
- `retry`：释放 Lease，在 `retry_after_ms` 后重试；
- `failed`：不可恢复错误。

投递保证为 at-least-once。Adapter 持久化 `delivery_id` 与原生 Message/Turn ID，通过幂等 Ledger 防止重复注入。

## 4. Observation Protocol

Observation 是 Agent Host 已经发生的事实：

```json
{
  "idempotency_key": "codex:event-hash",
  "adapter_id": "adp_01",
  "session_id": "ses_01",
  "run_id": "turn_01",
  "sequence": 12,
  "type": "assistant.message.completed",
  "payload": { "text": "修复完成。" },
  "intervention_id": "int_01",
  "causation_id": "int_01",
  "transient": false,
  "occurred_at": "2026-08-01T12:00:00.000Z"
}
```

标准类型：

- `session.state.changed`
- `user.message.created`
- `assistant.message.delta`
- `assistant.message.completed`
- `run.started`
- `run.completed`
- `run.failed`
- `tool.call.started`
- `tool.call.completed`
- `tool.call.failed`
- `permission.requested`
- `permission.resolved`
- `reasoning.summary`

同一个 Session 的 `sequence` 单调递增。服务端以 `(session_id, sequence)` 和 `idempotency_key` 去重。Reasoning 只包含原生平台公开的摘要。

## 5. Outcome Protocol

Outcome 是 Adapter 对 Intervention 应用结果的反馈：

```json
{
  "idempotency_key": "dvy_01:scheduled_for_next_turn",
  "intervention_id": "int_01",
  "delivery_id": "dvy_01",
  "adapter_id": "adp_01",
  "session_id": "ses_01",
  "run_id": "turn_01",
  "status": "scheduled_for_next_turn",
  "applied_at": "turn_start",
  "evidence_id": "codex:thread:turn:turn-start",
  "detail": {},
  "occurred_at": "2026-08-01T12:00:00.000Z"
}
```

Status：

- `applied_to_current_run`
- `scheduled_for_next_turn`
- `not_applied`
- `unsupported`
- `stale_run`
- `expired`
- `unknown`

Outcome 回答“输入是否以及如何被原生 Agent 接受”。Agent 的执行完成、失败和最终正文由 Observation 表示。来源方可在发送后立即获得 Message/Intervention ID，再按需查询 Outcome 与 Observation。

## 6. Runner Protocol

Runner 注册：

```json
{
  "native_runner_id": "stable-machine-id",
  "name": "ubuntu-worker-01",
  "os": "linux",
  "arch": "x64",
  "version": "0.3.0",
  "capabilities": ["agent.start", "agent.stop", "plugin.adapter"],
  "connection_id": "connection-uuid",
  "lease_ttl_seconds": 45
}
```

Runner 每 15 秒续租，默认 Lease 为 45 秒。Runner 轮询 `/runners/:id/assignments`，根据 Agent Instance 的 `desired_state` 启动、停止或重启 Plugin。配置变更通过稳定指纹检测；异常退出使用指数退避重启。

`AgentInstance`（Agent Instance）字段：

- `runner_id`
- `platform`
- `mode`
- `workspace`
- `discovery_policy`
- `desired_state`
- `runtime_state`
- `config`

Runner 的 `connection_id` 被新进程替换后，旧进程不能继续续租或报告状态。

## 7. Adapter Contract

Adapter 注册字段：

```json
{
  "name": "Local OpenCode",
  "platform": "opencode",
  "native_instance_id": "opencode:stable-profile-id",
  "adapter_contract_version": "1.0",
  "native_api_version": "1.15.13",
  "capabilities": [
    "delivery.poll",
    "intervention.enqueue_next",
    "observe.lifecycle",
    "observe.messages",
    "observe.tools"
  ],
  "limits": {
    "max_inline_bytes": 65536,
    "concurrent_runs_per_session": 1
  },
  "metadata": {
    "agent_instance_id": "agi_01"
  }
}
```

`adapter_contract_version` 表示 Adapter 与消息中心之间的协议版本。`native_api_version` 表示原生 Agent API/CLI 版本。两者独立升级。

Adapter 唯一恢复键为 `(platform, native_instance_id)`。Session 唯一恢复键为 `(adapter_id, native_session_id)`。

Session capability 定义控制边界：

- `intervention.enqueue_next`
- `intervention.steer_current`
- `observe.lifecycle`
- `observe.messages`
- `observe.tools`
- `observe.reasoning_summary`
- `session.state.report`

Session 状态：`idle`、`active`、`waiting`、`error`、`offline`、`closed`。

Adapter Heartbeat 每 15 秒发送 Session 状态、`current_run_id` 和 `last_sequence`。Adapter Lease 默认为 45 秒。

## 8. 原生平台映射

### OpenCode

| Contract | 原生实现 |
|---|---|
| 启动 | `opencode serve` |
| 发现 | `/project`、`/session`、`/session/status` |
| `enqueue_next` | `/session/:id/prompt_async` |
| Observation | `/global/event` SSE |

### Codex App Server

| Contract | 原生实现 |
|---|---|
| 创建/恢复 | `thread/start`、`thread/resume` |
| `enqueue_next` | `turn/start` |
| `steer_current` | `turn/steer` |
| Observation | App Server JSONL notification |

### Claude Code

| Contract | 原生实现 |
|---|---|
| 创建 | `claude -p --output-format stream-json` |
| 恢复 | `--resume <session-id>` |
| `enqueue_next` | 一个非交互 CLI Turn |
| Observation | stream-json Assistant/User/Result message |

## 9. Automation 与持久路由

Automation 包含一个通用 Event 过滤条件和一个发送动作。目标可以是稳定的
AgentInstance，也可以继续使用兼容的固定 Session：

```json
{
  "name": "测试完成后通知审查 Agent",
  "enabled": true,
  "event_type": "com.example.incident.detected.v1",
  "source_prefix": "device://station-a/",
  "subject_prefix": "monitors/",
  "target_agent_instance_id": "agi_station_opencode",
  "session_policy": "reuse_or_create",
  "message_template": "检测到 {{event.type}}：{{event.data.preview}}",
  "coalesce_key_template": "{{event.source}}:{{event.data.incident_id}}",
  "coalesce_ttl_seconds": 600,
  "delivery_ttl_seconds": 900,
  "max_hops": 3
}
```

过滤字段：

- `event_type` 精确匹配；
- `source_prefix`、`subject_prefix` 为可选前缀匹配；
- `source_session_id` 保留给 Agent Observation 的旧式 Session 过滤。

目标字段必须二选一：

- `target_session_id`：兼容已有规则，向固定 Session 投递；
- `target_agent_instance_id`：绑定稳定 AgentInstance。`reuse_or_create` 会启动尚未运行的 managed AgentInstance，并等待其 Adapter 注册一个受控 Session；`reuse_only` 只复用现有受控 Session。

AgentInstance 解析只使用其权威 `adapter_id`、Session lease、control metadata、workspace
和 capability，不根据 Session 名称或自然语言猜测。选择结果记录在
AutomationExecution 的 `resolved_session_id` 中。

模板支持 `event.id`、`event.type`、`event.source`、`event.session_id`、`event.occurred_at` 和 `event.data.*`。

外部 Event 与 RoutingJob 在同一 D1 batch 中写入。Router 使用 lease 重试；每个
`(event_id, automation_id)` 都有独立 AutomationExecution，因此单条规则失败不会阻断
其他规则。生成的 Intervention metadata 包含 `trace_id`、`hop_count`、
`routing_job_id` 与 `automation_execution_id`。

幂等与时限：

- Event 按既有 Event ID / `idempotency_key` 重放；
- 每条规则按 `(automation_id, event_id)` 幂等；
- 可选 `coalesce_key_template` + `coalesce_ttl_seconds` 在时间窗口内合并同类 Event；
- Event 顶层 CloudEvents 扩展 `expiresat`（也接受 `deadline`/`expires_at`）或
  `ttl_seconds` 只限制路由，不删除事件；
- Intervention 到期时间取 Event deadline 与 `delivery_ttl_seconds` 的较早者；
- `max_hops` 防止规则环路。

典型长期监控事件（领域字段全部保留在 `data`，Core 不理解这些字段）：

```json
{
  "specversion": "1.0",
  "id": "incident-123",
  "source": "device://station-a/slot-1",
  "type": "com.example.monitor.incident.detected.v1",
  "subject": "monitors/mon-1/incidents/incident-123",
  "expiresat": "2026-08-02T12:15:00.000Z",
  "data": {
    "incident_id": "incident-123",
    "severity": "error",
    "preview": "panic detected",
    "evidence_ref": "device://station-a/slot-1/ranges/12034-12208"
  }
}
```

`GET /api/v1/events/:id/trace` 返回 Event → RoutingJob → AutomationExecution →
Intervention → Delivery → Session → Outcome 的权威诊断视图。

## 10. Plugin Contract

Plugin Manifest：

```json
{
  "id": "vendor.agent",
  "name": "Vendor Agent",
  "type": "adapter",
  "version": "1.0.0",
  "contract_version": "1.0",
  "platform": "vendor-agent",
  "entry": "./main.mjs",
  "capabilities": []
}
```

`type` 为 `adapter` 或 `connector`。Runner 使用 Adapter Plugin；外部服务使用 Connector Plugin。Plugin SDK 提供 Manifest 校验、HTTP Client、周期任务、事件发布、幂等键和测试 Harness。

## 11. 安全与权限

- 可选 `AGENT_MSG_CENTER_API_KEY` 保护 HTTP、Runner、Adapter、Connector 与前端 API；
- Runner 保存的配置文件权限为 `0600`；
- OpenCode Managed 服务默认 loopback，并使用随机 Basic Auth 密码；
- Adapter 继承 Agent Instance 的工作目录、sandbox 和工具权限配置；
- Event/Message 文本作为 Agent 用户输入；
- API 不根据自然语言正文选择 Session；
- 文本和模板最大 65,536 bytes；
- Adapter 日志不输出 API Key 和原生服务密码；
- Observation 记录公开运行事件，不导出隐藏推理；
- Intervention、Delivery、Observation、Outcome 保留因果 ID 用于审计。

生产部署的用户身份、Connector 凭据、Runner 配对令牌、细粒度 Session ACL 和跨用户 Agent-to-Agent 授权使用独立认证层扩展。
