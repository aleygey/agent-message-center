"use client";

import {
  FormEvent,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

type JsonRecord = Record<string, unknown>;
type View = "overview" | "agents" | "messages" | "events";
type Drawer = "agent" | "runner" | "automation" | "event" | "settings" | "details" | null;

type Runner = {
  id: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  status: string;
  last_heartbeat_at: string | null;
};

type AgentInstance = {
  id: string;
  runner_id: string;
  adapter_id: string | null;
  name: string;
  platform: string;
  mode: string;
  workspace: string;
  discovery_policy: string;
  desired_state: string;
  runtime_state: string;
  error: { message?: string } | null;
  config: JsonRecord;
};

type Adapter = {
  id: string;
  name: string;
  platform: string;
  status: string;
  metadata: JsonRecord;
};

type Session = {
  id: string;
  adapter_id: string;
  name: string | null;
  workspace: string | null;
  state: string;
  capabilities: string[];
  queue_depth: number;
  updated_at: string | null;
};

type Activity = {
  id: string;
  kind: string;
  type: string;
  status: string;
  session_id: string | null;
  occurred_at: string;
  data: JsonRecord;
};

type EventItem = {
  specversion: string;
  id: string;
  source: string;
  type: string;
  subject: string | null;
  time: string;
  data: unknown;
  status: string;
  extensions: JsonRecord;
};

type Automation = {
  id: string;
  name: string;
  enabled: boolean;
  when: { event_type: string; source_session_id: string | null };
  action: { target_session_id: string; message_template: string };
  max_hops: number;
  last_triggered_at: string | null;
};

type Plugin = {
  id: string;
  name: string;
  type: string;
  version: string;
  description: string;
};

type ConsoleData = {
  health: JsonRecord | null;
  runners: Runner[];
  agents: AgentInstance[];
  adapters: Adapter[];
  sessions: Session[];
  activity: Activity[];
  summary: JsonRecord;
  events: EventItem[];
  automations: Automation[];
  plugins: Plugin[];
};

const EMPTY_DATA: ConsoleData = {
  health: null,
  runners: [],
  agents: [],
  adapters: [],
  sessions: [],
  activity: [],
  summary: {},
  events: [],
  automations: [],
  plugins: [],
};

const NAV: Array<{ id: View; label: string; hint: string }> = [
  { id: "overview", label: "总览", hint: "平台状态" },
  { id: "agents", label: "Agent", hint: "实例与会话" },
  { id: "messages", label: "消息", hint: "发送与结果" },
  { id: "events", label: "事件", hint: "事件与自动化" },
];

const VIEW_META: Record<View, { title: string; description: string }> = {
  overview: { title: "总览", description: "查看消息中心、Runner 和 Agent 的当前状态。" },
  agents: { title: "Agent", description: "在本机或远程 Runner 上管理 Agent 实例与 Session。" },
  messages: { title: "消息", description: "向一个 Session 发送任务，并查看投递和运行结果。" },
  events: { title: "事件", description: "查看统一事件流，配置简单的事件到消息规则。" },
};

export function MessageCenterConsole() {
  const [view, setView] = useState<View>("overview");
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [data, setData] = useState<ConsoleData>(EMPTY_DATA);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [apiKey, setApiKey] = useState(() =>
    typeof window === "undefined"
      ? ""
      : window.localStorage.getItem("agent-message-center-api-key") || "",
  );
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [detail, setDetail] = useState<unknown>(null);
  const [selectedSessionId, setSelectedSessionId] = useState("");
  const mounted = useRef(true);

  const api = useCallback(async (pathname: string, init: RequestInit = {}): Promise<JsonRecord> => {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
    const response = await fetch(pathname, { ...init, headers, cache: "no-store" });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const apiError = new Error(
        payload?.error?.message || `${response.status} ${response.statusText}`,
      ) as Error & { status?: number; code?: string };
      apiError.status = response.status;
      apiError.code = payload?.error?.code;
      throw apiError;
    }
    return asRecord(payload?.data ?? payload);
  }, [apiKey]);

  const refresh = useCallback(async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    try {
      const [health, runners, agents, adapters, sessions, activity, events, automations, plugins] =
        await Promise.all([
          api("/api/v1/health"),
          api("/api/v1/runners?limit=200"),
          api("/api/v1/agent-instances?limit=500"),
          api("/api/v1/adapters?limit=200"),
          api("/api/v1/sessions?limit=200"),
          api("/api/v1/activity?limit=100"),
          api("/api/v1/events?limit=100"),
          api("/api/v1/automations?limit=200"),
          api("/api/v1/plugins"),
        ]);
      if (!mounted.current) return;
      const next: ConsoleData = {
        health: asRecord(health),
        runners: list<Runner>(runners, "runners"),
        agents: list<AgentInstance>(agents, "agent_instances"),
        adapters: list<Adapter>(adapters, "adapters"),
        sessions: list<Session>(sessions, "sessions"),
        activity: list<Activity>(activity, "items"),
        summary: asRecord(activity?.summary),
        events: list<EventItem>(events, "events"),
        automations: list<Automation>(automations, "automations"),
        plugins: list<Plugin>(plugins, "plugins"),
      };
      setData(next);
      setAuthRequired(false);
      setError("");
      setSelectedSessionId((current) =>
        current && next.sessions.some((session) => session.id === current)
          ? current
          : controllableSessions(next.sessions)[0]?.id || next.sessions[0]?.id || "",
      );
    } catch (caught) {
      if (!mounted.current) return;
      const apiError = caught as Error & { status?: number };
      setAuthRequired(apiError.status === 401);
      setError(apiError.message);
    } finally {
      if (mounted.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [api]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, 5_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 3_000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const showDetails = (value: unknown) => {
    setDetail(value);
    setDrawer("details");
  };

  const runMutation = async (operation: () => Promise<unknown>, message: string) => {
    try {
      await operation();
      setToast(message);
      setError("");
      await refresh(true);
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    }
  };

  const saveToken = (value: string) => {
    const normalized = value.trim();
    setApiKey(normalized);
    if (normalized) window.localStorage.setItem("agent-message-center-api-key", normalized);
    else window.localStorage.removeItem("agent-message-center-api-key");
    setDrawer(null);
  };

  const online = data.health?.status === "ok";
  const controllable = useMemo(() => controllableSessions(data.sessions), [data.sessions]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">跳到主要内容</a>
      <aside className="sidebar">
        <button className="brand" onClick={() => setView("overview")}>
          <span className="brand-symbol"><span /></span>
          <span><strong>Agent Message Center</strong><small>消息与事件平台</small></span>
        </button>
        <nav className="nav-list" aria-label="主导航">
          {NAV.map((item) => (
            <button
              key={item.id}
              className={view === item.id ? "nav-item active" : "nav-item"}
              aria-current={view === item.id ? "page" : undefined}
              onClick={() => setView(item.id)}
            >
              <span className={`nav-icon icon-${item.id}`} />
              <span><strong>{item.label}</strong><small>{item.hint}</small></span>
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button className="connection-chip" onClick={() => setDrawer("settings")}>
            <span className={online ? "status-dot online" : "status-dot"} />
            <span><strong>{online ? "服务正常" : "需要检查"}</strong><small>连接与设置</small></span>
          </button>
        </div>
      </aside>

      <main className="main" id="main-content">
        <header className="topbar">
          <div>
            <p className="eyebrow">AGENT MESSAGE CENTER</p>
            <h1>{VIEW_META[view].title}</h1>
            <p>{VIEW_META[view].description}</p>
          </div>
          <div className="top-actions">
            <button className="icon-button" onClick={() => void refresh(true)} disabled={refreshing} title="刷新">
              <span className={refreshing ? "refresh-icon spinning" : "refresh-icon"} />
            </button>
            <button className="secondary-button" onClick={() => setDrawer("settings")}>设置</button>
            {view === "agents" && <button className="primary-button" onClick={() => setDrawer("agent")}>添加 Agent</button>}
            {view === "events" && <button className="primary-button" onClick={() => setDrawer("event")}>发布事件</button>}
          </div>
        </header>

        {authRequired && (
          <Notice tone="warning" title="消息中心已开启访问密钥">
            在设置中填写 API Key 后即可管理。<button onClick={() => setDrawer("settings")}>填写密钥</button>
          </Notice>
        )}
        {error && !authRequired && <Notice tone="error" title="操作未完成">{error}</Notice>}

        <div className={loading ? "page-content loading" : "page-content"}>
          {view === "overview" && (
            <Overview
              data={data}
              onNavigate={setView}
              onAddAgent={() => setDrawer("agent")}
              onRunner={() => setDrawer("runner")}
              onDetails={showDetails}
            />
          )}
          {view === "agents" && (
            <AgentsView
              data={data}
              api={api}
              onMutation={runMutation}
              onAddAgent={() => setDrawer("agent")}
              onRunner={() => setDrawer("runner")}
              onDetails={showDetails}
            />
          )}
          {view === "messages" && (
            <MessagesView
              sessions={controllable}
              activity={data.activity}
              selectedSessionId={selectedSessionId}
              onSelectSession={setSelectedSessionId}
              api={api}
              onMutation={runMutation}
              onDetails={showDetails}
              onAddAgent={() => { setView("agents"); setDrawer("agent"); }}
            />
          )}
          {view === "events" && (
            <EventsView
              data={data}
              api={api}
              onMutation={runMutation}
              onAutomation={() => setDrawer("automation")}
              onEvent={() => setDrawer("event")}
              onDetails={showDetails}
            />
          )}
        </div>
      </main>

      <MobileNav view={view} onChange={setView} />

      {drawer && (
        <Drawer title={drawerTitle(drawer)} onClose={() => setDrawer(null)} wide={drawer === "details"}>
          {drawer === "agent" && (
            <AgentForm
              runners={data.runners.filter((runner) => runner.status === "online")}
              api={api}
              onSuccess={async () => {
                setDrawer(null);
                setToast("Agent 已交给 Runner 启动");
                await refresh(true);
              }}
              onNeedRunner={() => setDrawer("runner")}
            />
          )}
          {drawer === "runner" && <RunnerHelp apiKey={apiKey} runners={data.runners} />}
          {drawer === "automation" && (
            <AutomationForm
              sessions={data.sessions}
              api={api}
              onSuccess={async () => {
                setDrawer(null);
                setToast("自动化规则已保存");
                await refresh(true);
              }}
            />
          )}
          {drawer === "event" && (
            <EventForm
              sessions={controllable}
              api={api}
              onSuccess={async () => {
                setDrawer(null);
                setToast("事件已发布");
                await refresh(true);
              }}
            />
          )}
          {drawer === "settings" && (
            <Settings
              apiKey={apiKey}
              authRequired={authRequired}
              plugins={data.plugins}
              onSave={saveToken}
              onRunner={() => setDrawer("runner")}
            />
          )}
          {drawer === "details" && <JsonDetails value={detail} />}
        </Drawer>
      )}
      {toast && <div className="toast" role="status" aria-live="polite"><span>✓</span>{toast}</div>}
    </div>
  );
}

function Overview({ data, onNavigate, onAddAgent, onRunner, onDetails }: {
  data: ConsoleData;
  onNavigate: (view: View) => void;
  onAddAgent: () => void;
  onRunner: () => void;
  onDetails: (value: unknown) => void;
}) {
  const runningAgents = data.agents.filter((item) => item.runtime_state === "running").length;
  const onlineRunners = data.runners.filter((item) => item.status === "online").length;
  const availableSessions = data.sessions.filter((item) => !["offline", "closed", "error"].includes(item.state)).length;
  const queued = numberValue(data.summary.queued_deliveries);
  return (
    <>
      <section className="metric-grid">
        <Metric label="Runner" value={onlineRunners} total={data.runners.length} note="可连接的执行节点" onClick={() => onNavigate("agents")} />
        <Metric label="Agent" value={runningAgents} total={data.agents.length} note="正在运行的实例" onClick={() => onNavigate("agents")} />
        <Metric label="Session" value={availableSessions} total={data.sessions.length} note="当前可用会话" onClick={() => onNavigate("messages")} />
        <Metric label="等待投递" value={queued} note="尚未被 Adapter 接收" onClick={() => onNavigate("messages")} />
      </section>

      {!onlineRunners ? (
        <section className="empty-hero">
          <div className="empty-illustration"><span /><span /><span /></div>
          <div>
            <p className="eyebrow">第一步</p>
            <h2>先连接一个 Runner</h2>
            <p>Runner 运行在 Agent 所在的电脑上，负责自动启动 OpenCode、Codex 或 Claude Code Adapter。</p>
            <div className="button-row">
              <button className="primary-button" onClick={onRunner}>查看连接方式</button>
            </div>
          </div>
        </section>
      ) : !data.agents.length ? (
        <section className="empty-hero compact">
          <div className="empty-illustration agent"><span /><span /><span /></div>
          <div>
            <p className="eyebrow">Runner 已连接</p>
            <h2>添加第一个 Agent</h2>
            <p>选择 Runner、Agent 类型和工作目录，平台会完成启动与 Session 注册。</p>
            <button className="primary-button" onClick={onAddAgent}>添加 Agent</button>
          </div>
        </section>
      ) : null}

      <div className="two-column">
        <Section title="Agent 状态" action={<button className="text-button" onClick={() => onNavigate("agents")}>查看全部</button>}>
          <div className="compact-list">
            {data.agents.slice(0, 6).map((agent) => (
              <button key={agent.id} className="compact-row" onClick={() => onDetails(agent)}>
                <PlatformMark platform={agent.platform} />
                <span className="grow"><strong>{agent.name}</strong><small>{runnerName(data.runners, agent.runner_id)} · {shortPath(agent.workspace)}</small></span>
                <Status value={agent.runtime_state} />
              </button>
            ))}
            {!data.agents.length && <Empty text="还没有 Agent 实例" />}
          </div>
        </Section>
        <Section title="最近消息" action={<button className="text-button" onClick={() => onNavigate("messages")}>打开消息</button>}>
          <div className="timeline compact-timeline">
            {data.activity.slice(0, 7).map((item) => (
              <button key={`${item.kind}:${item.id}`} className="timeline-item" onClick={() => onDetails(item)}>
                <span className={`timeline-dot tone-${toneFor(item.status)}`} />
                <span className="grow"><strong>{activityTitle(item)}</strong><small>{sessionName(data.sessions, item.session_id)} · {formatRelative(item.occurred_at)}</small></span>
                <Status value={item.status} compact />
              </button>
            ))}
            {!data.activity.length && <Empty text="消息发送后会显示在这里" />}
          </div>
        </Section>
      </div>
    </>
  );
}

function AgentsView({ data, api, onMutation, onAddAgent, onRunner, onDetails }: {
  data: ConsoleData;
  api: ApiFunction;
  onMutation: MutationFunction;
  onAddAgent: () => void;
  onRunner: () => void;
  onDetails: (value: unknown) => void;
}) {
  return (
    <div className="stack">
      <Section
        title="Runner"
        subtitle="Agent 所在机器上的常驻执行程序"
        action={<button className="secondary-button small" onClick={onRunner}>连接 Runner</button>}
      >
        <div className="runner-grid">
          {data.runners.map((runner) => (
            <button className="runner-card" key={runner.id} onClick={() => onDetails(runner)}>
              <span className="runner-machine"><i /><i /><i /></span>
              <span className="grow"><strong>{runner.name}</strong><small>{runner.os} · {runner.arch} · v{runner.version}</small></span>
              <Status value={runner.status} />
            </button>
          ))}
          {!data.runners.length && <Empty text="没有已连接的 Runner" action={<button className="text-button" onClick={onRunner}>查看连接命令</button>} />}
        </div>
      </Section>

      <Section
        title="Agent 实例"
        subtitle="每个实例由一个 Runner 管理，可包含一个或多个 Session"
        action={<button className="primary-button small" onClick={onAddAgent}>添加 Agent</button>}
      >
        <div className="agent-list">
          {data.agents.map((agent) => {
            const instanceSessions = data.sessions.filter((session) => session.adapter_id === agent.adapter_id);
            const shouldRun = agent.desired_state === "running";
            return (
              <article className="agent-row" key={agent.id}>
                <button className="agent-main" onClick={() => onDetails(agent)}>
                  <PlatformMark platform={agent.platform} large />
                  <span className="grow">
                    <span className="agent-name"><strong>{agent.name}</strong><Status value={agent.runtime_state} compact /></span>
                    <small>{runnerName(data.runners, agent.runner_id)} · {shortPath(agent.workspace)}</small>
                    {agent.error?.message && <em>{agent.error.message}</em>}
                  </span>
                </button>
                <div className="agent-meta"><span>{instanceSessions.length} Session</span><span>{labelDiscovery(agent.discovery_policy)}</span></div>
                <button
                  className={shouldRun ? "secondary-button small" : "primary-button small"}
                  onClick={() => void onMutation(
                    () => api(`/api/v1/agent-instances/${agent.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ desired_state: shouldRun ? "stopped" : "running" }),
                    }),
                    shouldRun ? "正在停止 Agent" : "正在启动 Agent",
                  )}
                >
                  {shouldRun ? "停止" : "启动"}
                </button>
              </article>
            );
          })}
          {!data.agents.length && <Empty text="添加 Agent 后会由 Runner 自动启动" />}
        </div>
      </Section>

      <Section title="Sessions" subtitle="Adapter 已注册到平台的会话">
        <div className="table-wrap">
          <table>
            <thead><tr><th>会话</th><th>平台</th><th>状态</th><th>队列</th><th>工作目录</th></tr></thead>
            <tbody>
              {data.sessions.map((session) => (
                <tr key={session.id} onClick={() => onDetails(session)}>
                  <td><strong>{session.name || session.id}</strong><small>{session.id}</small></td>
                  <td>{platformForSession(data.adapters, session)}</td>
                  <td><Status value={session.state} compact /></td>
                  <td>{session.queue_depth || 0}</td>
                  <td className="path-cell">{session.workspace || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data.sessions.length && <Empty text="Agent 启动后，Session 会自动注册" />}
        </div>
      </Section>
    </div>
  );
}

function MessagesView({ sessions, activity, selectedSessionId, onSelectSession, api, onMutation, onDetails, onAddAgent }: {
  sessions: Session[];
  activity: Activity[];
  selectedSessionId: string;
  onSelectSession: (id: string) => void;
  api: ApiFunction;
  onMutation: MutationFunction;
  onDetails: (value: unknown) => void;
  onAddAgent: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const selected = sessions.find((session) => session.id === selectedSessionId) || null;
  const items = activity.filter((item) => !selectedSessionId || item.session_id === selectedSessionId);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !text.trim() || sending) return;
    setSending(true);
    const content = text.trim();
    const success = await onMutation(
      () => api("/api/v1/send", {
        method: "POST",
        body: JSON.stringify({
          session_id: selected.id,
          text: content,
          source: "console",
          idempotency_key: `console:${crypto.randomUUID()}`,
        }),
      }),
      "消息已进入投递队列",
    );
    if (success) setText("");
    setSending(false);
  };
  if (!sessions.length) {
    return <section className="empty-page"><div className="message-empty-icon">↗</div><h2>还没有可接收消息的 Session</h2><p>先添加并启动一个 Agent，Session 会自动出现在这里。</p><button className="primary-button" onClick={onAddAgent}>添加 Agent</button></section>;
  }
  return (
    <div className="message-layout">
      <section className="composer-card">
        <div className="field">
          <label htmlFor="message-session">发送到</label>
          <select id="message-session" value={selectedSessionId} onChange={(event) => onSelectSession(event.target.value)}>
            {sessions.map((session) => <option value={session.id} key={session.id}>{session.name || session.id}</option>)}
          </select>
        </div>
        {selected && (
          <div className="target-summary">
            <span className="session-avatar">{(selected.name || "S").slice(0, 1).toUpperCase()}</span>
            <span className="grow"><strong>{selected.name || selected.id}</strong><small>{selected.workspace || selected.id}</small></span>
            <Status value={selected.state} compact />
          </div>
        )}
        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="message-text">任务内容</label>
            <textarea id="message-text" value={text} onChange={(event) => setText(event.target.value)} placeholder="例如：检查当前项目的测试失败原因，并给出修复建议。" rows={9} maxLength={65_536} />
            <small className="field-help">消息会排队，在当前 Agent 回合结束后作为下一轮任务执行。</small>
          </div>
          <button className="primary-button full" disabled={!text.trim() || sending}>{sending ? "正在发送…" : "发送任务"}</button>
        </form>
      </section>
      <Section title="会话活动" subtitle={selected?.name || "最近消息"} className="activity-panel">
        <div className="timeline">
          {items.slice(0, 80).map((item) => (
            <button className="timeline-item detailed" key={`${item.kind}:${item.id}`} onClick={() => onDetails(item)}>
              <span className={`timeline-dot tone-${toneFor(item.status)}`} />
              <span className="grow"><span className="timeline-heading"><strong>{activityTitle(item)}</strong><time>{formatRelative(item.occurred_at)}</time></span><small>{activitySummary(item)}</small></span>
              <Status value={item.status} compact />
            </button>
          ))}
          {!items.length && <Empty text="发送任务后，投递、运行和结果会按时间显示" />}
        </div>
      </Section>
    </div>
  );
}

function EventsView({ data, api, onMutation, onAutomation, onEvent, onDetails }: {
  data: ConsoleData;
  api: ApiFunction;
  onMutation: MutationFunction;
  onAutomation: () => void;
  onEvent: () => void;
  onDetails: (value: unknown) => void;
}) {
  const [origin, setOrigin] = useState("all");
  const filtered = data.events.filter((event) =>
    origin === "all" || (origin === "agent" ? event.source.startsWith("agent://") : !event.source.startsWith("agent://")),
  );
  return (
    <div className="stack">
      <Section
        title="事件流"
        subtitle="Agent 输出和外部 Connector 事件使用同一事件视图"
        action={<div className="inline-actions"><select className="small-select" value={origin} onChange={(event) => setOrigin(event.target.value)}><option value="all">全部来源</option><option value="agent">Agent</option><option value="connector">Connector</option></select><button className="secondary-button small" onClick={onEvent}>发布测试事件</button></div>}
      >
        <div className="event-list">
          {filtered.map((event) => (
            <button className="event-row" key={event.id} onClick={() => onDetails(event)}>
              <span className={event.source.startsWith("agent://") ? "event-origin agent" : "event-origin connector"}>{event.source.startsWith("agent://") ? "A" : "C"}</span>
              <span className="grow"><span className="event-heading"><strong>{event.type}</strong><time>{formatRelative(event.time)}</time></span><small>{event.source}</small><p>{eventPreview(event.data)}</p></span>
              <Status value={event.status} compact />
            </button>
          ))}
          {!filtered.length && <Empty text="还没有事件" action={<button className="text-button" onClick={onEvent}>发布一个测试事件</button>} />}
        </div>
      </Section>

      <Section
        title="事件自动化"
        subtitle="当指定事件出现时，向目标 Session 发送一条消息"
        action={<button className="primary-button small" onClick={onAutomation}>添加规则</button>}
      >
        <div className="automation-list">
          {data.automations.map((automation) => (
            <article className="automation-row" key={automation.id}>
              <span className={automation.enabled ? "automation-switch on" : "automation-switch"}><i /></span>
              <button className="grow automation-main" onClick={() => onDetails(automation)}><strong>{automation.name}</strong><small><code>{automation.when.event_type}</code> → {sessionName(data.sessions, automation.action.target_session_id)}</small></button>
              <span className="last-run">{automation.last_triggered_at ? `上次 ${formatRelative(automation.last_triggered_at)}` : "尚未触发"}</span>
              <button
                className="secondary-button small"
                onClick={() => void onMutation(
                  () => api(`/api/v1/automations/${automation.id}`, {
                    method: "PATCH",
                    body: JSON.stringify({ enabled: !automation.enabled }),
                  }),
                  automation.enabled ? "规则已停用" : "规则已启用",
                )}
              >{automation.enabled ? "停用" : "启用"}</button>
            </article>
          ))}
          {!data.automations.length && <Empty text="规则是可选功能；直接指定 Session 的事件不需要规则" />}
        </div>
      </Section>
    </div>
  );
}

function AgentForm({ runners, api, onSuccess, onNeedRunner }: {
  runners: Runner[];
  api: ApiFunction;
  onSuccess: () => Promise<void>;
  onNeedRunner: () => void;
}) {
  const [runnerId, setRunnerId] = useState(runners[0]?.id || "");
  const [platform, setPlatform] = useState("opencode");
  const [name, setName] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [mode, setMode] = useState("managed");
  const [discovery, setDiscovery] = useState("managed_only");
  const [url, setUrl] = useState("");
  const [binary, setBinary] = useState("");
  const [model, setModel] = useState("");
  const [sandbox, setSandbox] = useState("workspace-write");
  const [permissionMode, setPermissionMode] = useState("default");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  if (!runners.length) {
    return <div className="drawer-empty"><span className="runner-machine big"><i /><i /><i /></span><h3>需要先连接 Runner</h3><p>Runner 必须运行在 Agent 工具和工作目录所在的机器上。</p><button className="primary-button full" onClick={onNeedRunner}>查看连接方式</button></div>;
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const config: JsonRecord = {};
      if (binary) config.binary = binary;
      if (platform === "opencode" && mode === "attach" && url) config.url = url;
      if (platform === "codex") {
        config.sandbox = sandbox;
        config.approval_policy = "never";
      }
      if (platform === "claude-code") {
        if (model) config.model = model;
        config.permission_mode = permissionMode;
      }
      await api("/api/v1/agent-instances", {
        method: "POST",
        body: JSON.stringify({
          runner_id: runnerId,
          platform,
          name: name.trim() || undefined,
          workspace: workspace.trim(),
          mode,
          discovery_policy: discovery,
          desired_state: "running",
          config,
        }),
      });
      await onSuccess();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <form className="drawer-form" onSubmit={submit}>
      <div className="field"><label htmlFor="agent-runner">运行位置</label><select id="agent-runner" value={runnerId} onChange={(event) => setRunnerId(event.target.value)}>{runners.map((runner) => <option key={runner.id} value={runner.id}>{runner.name} · {runner.os}</option>)}</select><small className="field-help">工作目录和 Agent 命令都在这台机器上解析。</small></div>
      <div className="field"><label>Agent 类型</label><div className="platform-choice">{["opencode", "codex", "claude-code"].map((item) => <button type="button" key={item} className={platform === item ? "platform-option active" : "platform-option"} onClick={() => { setPlatform(item); setMode("managed"); }}><PlatformMark platform={item} /><span>{platformLabel(item)}</span></button>)}</div></div>
      <div className="field"><label htmlFor="agent-workspace">工作目录</label><input id="agent-workspace" value={workspace} onChange={(event) => setWorkspace(event.target.value)} placeholder={navigator.platform.toLowerCase().includes("win") ? "C:\\Users\\me\\project" : "/home/me/project"} required /><small className="field-help">填写 Runner 所在机器上的绝对路径。</small></div>
      <div className="field"><label htmlFor="agent-name">显示名称（可选）</label><input id="agent-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={`${platformLabel(platform)} · project`} /></div>
      {platform === "opencode" && <div className="segmented"><button type="button" className={mode === "managed" ? "active" : ""} onClick={() => setMode("managed")}>由 Runner 启动</button><button type="button" className={mode === "attach" ? "active" : ""} onClick={() => setMode("attach")}>连接已有服务</button></div>}
      {platform === "opencode" && mode === "attach" && <div className="field"><label htmlFor="agent-url">OpenCode Server 地址</label><input id="agent-url" type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="http://127.0.0.1:4096" required /></div>}
      <details className="advanced-box"><summary>高级选项</summary><div className="advanced-content"><div className="field"><label htmlFor="agent-discovery">Session 注册范围</label><select id="agent-discovery" value={discovery} onChange={(event) => setDiscovery(event.target.value)}><option value="managed_only">仅平台创建的 Session</option><option value="workspace">当前工作目录</option><option value="allowlist">仅允许列表</option><option value="all">全部可发现 Session</option></select></div><div className="field"><label htmlFor="agent-binary">命令路径（可选）</label><input id="agent-binary" value={binary} onChange={(event) => setBinary(event.target.value)} placeholder={platform === "opencode" ? "opencode" : platform === "codex" ? "codex" : "claude"} /></div>{platform === "codex" && <div className="field"><label htmlFor="codex-sandbox">Codex Sandbox</label><select id="codex-sandbox" value={sandbox} onChange={(event) => setSandbox(event.target.value)}><option value="workspace-write">workspace-write</option><option value="read-only">read-only</option><option value="danger-full-access">danger-full-access</option></select></div>}{platform === "claude-code" && <><div className="field"><label htmlFor="claude-model">模型（可选）</label><input id="claude-model" value={model} onChange={(event) => setModel(event.target.value)} placeholder="使用 Claude Code 默认模型" /></div><div className="field"><label htmlFor="claude-permission">权限模式</label><select id="claude-permission" value={permissionMode} onChange={(event) => setPermissionMode(event.target.value)}><option value="default">default</option><option value="acceptEdits">acceptEdits</option><option value="plan">plan</option><option value="bypassPermissions">bypassPermissions</option></select></div></>}</div></details>
      {error && <p className="form-error">{error}</p>}
      <button className="primary-button full" disabled={submitting || !workspace.trim()}>{submitting ? "正在创建…" : "创建并启动"}</button>
    </form>
  );
}

function RunnerHelp({ apiKey, runners }: { apiKey: string; runners: Runner[] }) {
  const [copied, setCopied] = useState("");
  const origin = typeof window === "undefined" ? "http://MESSAGE_CENTER:3000" : window.location.origin;
  const install = "npm install -g /absolute/path/to/agent-msg-center";
  const pair = `amc-runner pair --center ${origin}${apiKey ? ` --token ${apiKey}` : ""}`;
  const start = "amc-runner start";
  const copy = async (value: string, label: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(""), 1_500);
  };
  return (
    <div className="runner-help">
      <p className="drawer-intro">Runner 运行在 Agent 工具所在的电脑上。消息中心只下发实例配置，OpenCode/Codex/Claude Code 的本地服务无需暴露到网络。</p>
      <div className="help-step"><span>1</span><div><strong>安装 Runner</strong><p>在已复制或克隆本项目的目标机器执行。</p><CodeCopy value={install} copied={copied === "install"} onCopy={() => void copy(install, "install")} /></div></div>
      <div className="help-step"><span>2</span><div><strong>配对消息中心</strong><p>Ubuntu、macOS 和 Windows 终端使用同一条命令。</p><CodeCopy value={pair} copied={copied === "pair"} onCopy={() => void copy(pair, "pair")} /></div></div>
      <div className="help-step"><span>3</span><div><strong>启动 Runner</strong><p>首次测试可前台启动；Ubuntu 可生成 systemd 服务。</p><CodeCopy value={start} copied={copied === "start"} onCopy={() => void copy(start, "start")} /><CodeCopy value="amc-runner service-unit" copied={copied === "service"} onCopy={() => void copy("amc-runner service-unit", "service")} /></div></div>
      <div className="help-note"><strong>远程访问</strong><p>如果消息中心运行在 Ubuntu，可用 <code>bun run center --listen 0.0.0.0 --port 3000</code> 启动，然后在 Windows 浏览器访问 <code>http://Ubuntu-IP:3000</code>。远程监听时请配置 API Key。</p></div>
      {runners.length > 0 && <div className="connected-runners"><h4>已连接</h4>{runners.map((runner) => <div key={runner.id}><span className={runner.status === "online" ? "status-dot online" : "status-dot"} /><span>{runner.name}</span><small>{runner.os} · {formatRelative(runner.last_heartbeat_at)}</small></div>)}</div>}
    </div>
  );
}

function AutomationForm({ sessions, api, onSuccess }: { sessions: Session[]; api: ApiFunction; onSuccess: () => Promise<void> }) {
  const controllable = controllableSessions(sessions);
  const [name, setName] = useState("");
  const [eventType, setEventType] = useState("run.completed");
  const [source, setSource] = useState("");
  const [target, setTarget] = useState(controllable[0]?.id || "");
  const [template, setTemplate] = useState("收到事件 {{event.type}}：{{event.data}}");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setSubmitting(true); setError("");
    try {
      await api("/api/v1/automations", { method: "POST", body: JSON.stringify({ name, event_type: eventType, source_session_id: source || null, target_session_id: target, message_template: template, max_hops: 3 }) });
      await onSuccess();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setSubmitting(false); }
  };
  if (!controllable.length) return <div className="drawer-empty"><h3>没有可接收消息的 Session</h3><p>自动化需要一个目标 Session。</p></div>;
  return <form className="drawer-form" onSubmit={submit}><p className="drawer-intro">规则只做一件事：匹配一个事件类型，然后向一个 Session 发送文本消息。</p><div className="field"><label htmlFor="auto-name">规则名称</label><input id="auto-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="测试完成后通知审查 Agent" required /></div><div className="field"><label htmlFor="auto-type">事件类型</label><input id="auto-type" value={eventType} onChange={(event) => setEventType(event.target.value)} placeholder="run.completed" required /></div><div className="field"><label htmlFor="auto-source">来源 Session（可选）</label><select id="auto-source" value={source} onChange={(event) => setSource(event.target.value)}><option value="">任意来源</option>{sessions.map((session) => <option key={session.id} value={session.id}>{session.name || session.id}</option>)}</select></div><div className="field"><label htmlFor="auto-target">目标 Session</label><select id="auto-target" value={target} onChange={(event) => setTarget(event.target.value)}>{controllable.map((session) => <option key={session.id} value={session.id}>{session.name || session.id}</option>)}</select></div><div className="field"><label htmlFor="auto-template">消息模板</label><textarea id="auto-template" rows={6} value={template} onChange={(event) => setTemplate(event.target.value)} required /><small className="field-help">可用变量：<code>{"{{event.type}}"}</code>、<code>{"{{event.data}}"}</code>、<code>{"{{event.data.text}}"}</code></small></div>{error && <p className="form-error">{error}</p>}<button className="primary-button full" disabled={submitting}>{submitting ? "正在保存…" : "保存规则"}</button></form>;
}

function EventForm({ sessions, api, onSuccess }: { sessions: Session[]; api: ApiFunction; onSuccess: () => Promise<void> }) {
  const [type, setType] = useState("external.message.received");
  const [source, setSource] = useState("console://manual");
  const [target, setTarget] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setSubmitting(true); setError("");
    try {
      await api("/api/v1/events", { method: "POST", body: JSON.stringify({ specversion: "1.0", id: `manual-${crypto.randomUUID()}`, source, type, data: { text }, ...(target ? { target: { type: "session", session_id: target } } : {}) }) });
      await onSuccess();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setSubmitting(false); }
  };
  return <form className="drawer-form" onSubmit={submit}><p className="drawer-intro">这是 HTTP、MCP、邮件 Connector 最终调用的统一事件入口。指定 Session 会直接发送；不指定时可由自动化规则处理。</p><div className="field"><label htmlFor="event-type">事件类型</label><input id="event-type" value={type} onChange={(event) => setType(event.target.value)} required /></div><div className="field"><label htmlFor="event-source">来源</label><input id="event-source" value={source} onChange={(event) => setSource(event.target.value)} required /></div><div className="field"><label htmlFor="event-target">直接发送到（可选）</label><select id="event-target" value={target} onChange={(event) => setTarget(event.target.value)}><option value="">不指定，交给自动化</option>{sessions.map((session) => <option value={session.id} key={session.id}>{session.name || session.id}</option>)}</select></div><div className="field"><label htmlFor="event-text">事件文本</label><textarea id="event-text" rows={7} value={text} onChange={(event) => setText(event.target.value)} placeholder="邮件正文、聊天消息或异步工具结果" required /></div>{error && <p className="form-error">{error}</p>}<button className="primary-button full" disabled={submitting || !text.trim()}>{submitting ? "正在发布…" : "发布事件"}</button></form>;
}

function Settings({ apiKey, authRequired, plugins, onSave, onRunner }: { apiKey: string; authRequired: boolean; plugins: Plugin[]; onSave: (value: string) => void; onRunner: () => void }) {
  const [value, setValue] = useState(apiKey);
  return <div className="settings-stack"><section><h3>连接</h3><p>{typeof window === "undefined" ? "" : window.location.origin}</p><div className="field"><label htmlFor="settings-key">API Key</label><input id="settings-key" type="password" value={value} onChange={(event) => setValue(event.target.value)} placeholder={authRequired ? "需要填写" : "本地开放模式无需填写"} /><small className="field-help">密钥只保存在当前浏览器的本地存储中。</small></div><button className="primary-button full" onClick={() => onSave(value)}>保存连接设置</button></section><section><div className="section-inline"><div><h3>Runner</h3><p>连接本机或远程 Agent 机器。</p></div><button className="secondary-button small" onClick={onRunner}>连接方式</button></div></section><section><h3>已安装插件</h3><div className="plugin-list">{plugins.map((plugin) => <div key={plugin.id}><span className={`plugin-type ${plugin.type}`}>{plugin.type === "adapter" ? "A" : "C"}</span><span className="grow"><strong>{plugin.name}</strong><small>{plugin.description}</small></span><code>v{plugin.version}</code></div>)}</div></section></div>;
}

function Drawer({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return <div className="drawer-layer" role="presentation"><button className="drawer-backdrop" onClick={onClose} aria-label="关闭" /><aside className={wide ? "drawer wide" : "drawer"} role="dialog" aria-modal="true" aria-label={title}><header><div><p className="eyebrow">AGENT MESSAGE CENTER</p><h2>{title}</h2></div><button className="drawer-close" onClick={onClose} aria-label="关闭">×</button></header><div className="drawer-body">{children}</div></aside></div>;
}

function Section({ title, subtitle, action, className = "", children }: { title: string; subtitle?: string; action?: ReactNode; className?: string; children: ReactNode }) {
  return <section className={`panel ${className}`}><header className="panel-header"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>{action}</header><div className="panel-body">{children}</div></section>;
}

function Metric({ label, value, total, note, onClick }: { label: string; value: number; total?: number; note: string; onClick: () => void }) {
  return <button className="metric-card" onClick={onClick}><span className="metric-label">{label}</span><span className="metric-value">{value}{total !== undefined && <small>/ {total}</small>}</span><span className="metric-note">{note}<i>→</i></span></button>;
}

function Notice({ tone, title, children }: { tone: "warning" | "error"; title: string; children: ReactNode }) {
  return <div className={`notice ${tone}`}><span>!</span><div><strong>{title}</strong><p>{children}</p></div></div>;
}

function Status({ value, compact = false }: { value: string; compact?: boolean }) {
  return <span className={`status ${compact ? "compact" : ""} tone-${toneFor(value)}`}><i />{statusLabel(value)}</span>;
}

function PlatformMark({ platform, large = false }: { platform: string; large?: boolean }) {
  const letter = platform === "opencode" ? "O" : platform === "codex" ? "C" : platform === "claude-code" ? "A" : "·";
  return <span className={`platform-mark platform-${platform} ${large ? "large" : ""}`}>{letter}</span>;
}

function Empty({ text, action }: { text: string; action?: ReactNode }) {
  return <div className="empty"><span>○</span><p>{text}</p>{action}</div>;
}

function JsonDetails({ value }: { value: unknown }) {
  return <div className="json-details"><p className="drawer-intro">原始数据用于排查协议、Adapter 和事件路由问题。</p><pre>{JSON.stringify(value, null, 2)}</pre></div>;
}

function CodeCopy({ value, copied, onCopy }: { value: string; copied: boolean; onCopy: () => void }) {
  return <div className="code-copy"><code>{value}</code><button onClick={onCopy}>{copied ? "已复制" : "复制"}</button></div>;
}

function MobileNav({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  return <nav className="mobile-nav">{NAV.map((item) => <button key={item.id} className={view === item.id ? "active" : ""} onClick={() => onChange(item.id)}><span className={`nav-icon icon-${item.id}`} />{item.label}</button>)}</nav>;
}

type ApiFunction = (pathname: string, init?: RequestInit) => Promise<JsonRecord>;
type MutationFunction = (operation: () => Promise<unknown>, message: string) => Promise<boolean>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function list<T>(value: unknown, key: string): T[] {
  const items = asRecord(value)[key];
  return Array.isArray(items) ? items as T[] : [];
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function controllableSessions(sessions: Session[]) {
  return sessions.filter((session) => session.capabilities?.includes("intervention.enqueue_next") && !["offline", "closed", "error"].includes(session.state));
}

function runnerName(runners: Runner[], id: string) {
  return runners.find((runner) => runner.id === id)?.name || "未知 Runner";
}

function sessionName(sessions: Session[], id: string | null) {
  if (!id) return "平台";
  return sessions.find((session) => session.id === id)?.name || id.slice(0, 14);
}

function platformForSession(adapters: Adapter[], session: Session) {
  return platformLabel(adapters.find((adapter) => adapter.id === session.adapter_id)?.platform || "custom");
}

function platformLabel(value: string) {
  if (value === "opencode") return "OpenCode";
  if (value === "codex") return "Codex";
  if (value === "claude-code") return "Claude Code";
  return value;
}

function labelDiscovery(value: string) {
  if (value === "managed_only") return "仅托管 Session";
  if (value === "workspace") return "当前工作目录";
  if (value === "allowlist") return "允许列表";
  return "全部 Session";
}

function shortPath(value: string) {
  const pieces = value.split(/[\\/]/u).filter(Boolean);
  return pieces.length > 2 ? `…/${pieces.slice(-2).join("/")}` : value;
}

function formatRelative(value: string | null | undefined) {
  if (!value) return "未知";
  const milliseconds = Date.now() - Date.parse(value);
  if (!Number.isFinite(milliseconds)) return value;
  if (milliseconds < 10_000) return "刚刚";
  if (milliseconds < 60_000) return `${Math.floor(milliseconds / 1_000)} 秒前`;
  if (milliseconds < 3_600_000) return `${Math.floor(milliseconds / 60_000)} 分钟前`;
  if (milliseconds < 86_400_000) return `${Math.floor(milliseconds / 3_600_000)} 小时前`;
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function toneFor(value: string) {
  const normalized = String(value || "").toLowerCase();
  if (["online", "running", "active", "completed", "accepted", "applied_to_current_run", "scheduled_for_next_turn", "observed", "routed", "ok"].includes(normalized)) return "good";
  if (["failed", "error", "offline", "closed", "not_applied", "expired"].includes(normalized)) return "bad";
  if (["pending", "starting", "stopping", "waiting", "queued", "leased", "received"].includes(normalized)) return "waiting";
  return "neutral";
}

function statusLabel(value: string) {
  const labels: Record<string, string> = { online: "在线", running: "运行中", active: "执行中", idle: "空闲", pending: "等待启动", starting: "启动中", stopping: "停止中", stopped: "已停止", offline: "离线", error: "错误", queued: "队列中", leased: "投递中", accepted: "已接收", completed: "已完成", failed: "失败", observed: "已观测", routed: "已路由", unrouted: "未路由", received: "已接收", scheduled_for_next_turn: "已安排", applied_to_current_run: "已注入", waiting: "等待中" };
  return labels[value] || value || "未知";
}

function activityTitle(item: Activity) {
  if (item.kind === "intervention") return "发送任务";
  if (item.kind === "delivery") return "消息投递";
  if (item.kind === "outcome") return "Adapter 已处理";
  const labels: Record<string, string> = { "user.message.created": "用户消息", "assistant.message.completed": "Agent 回复", "assistant.message.delta": "Agent 输出", "run.started": "开始运行", "run.completed": "运行完成", "run.failed": "运行失败", "tool.call.started": "调用工具", "tool.call.completed": "工具完成", "tool.call.failed": "工具失败", "reasoning.summary": "思考摘要" };
  return labels[item.type] || item.type;
}

function activitySummary(item: Activity) {
  const record = asRecord(item.data);
  const nested = asRecord(record.payload || record.content || record.detail);
  const text = nested.text || nested.message || nested.summary || asRecord(record.content).text;
  if (typeof text === "string") return text.slice(0, 180);
  if (Array.isArray(text)) return text.join(" ").slice(0, 180);
  return `${item.kind} · ${statusLabel(item.status)}`;
}

function eventPreview(value: unknown) {
  const record = asRecord(value);
  if (typeof record.text === "string") return record.text.slice(0, 180);
  const serialized = JSON.stringify(value);
  return serialized === "{}" ? "无事件数据" : serialized.slice(0, 180);
}

function drawerTitle(drawer: Exclude<Drawer, null>) {
  const titles: Record<Exclude<Drawer, null>, string> = { agent: "添加 Agent", runner: "连接 Runner", automation: "添加自动化", event: "发布事件", settings: "设置", details: "原始详情" };
  return titles[drawer];
}
