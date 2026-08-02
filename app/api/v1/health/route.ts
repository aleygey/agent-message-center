import { getD1, getRuntimeEnv } from "@/db";
import { ok, withApi } from "@/lib/http-api";
import { ADAPTER_CONTRACT_VERSION } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const started = performance.now();
    const result = await getD1()
      .prepare(
        `SELECT COUNT(*) AS table_count
         FROM sqlite_schema
         WHERE type = 'table'
           AND name IN ('adapters', 'sessions', 'interventions', 'deliveries', 'observations', 'outcomes', 'runners', 'agent_instances', 'automations', 'events', 'routing_jobs', 'automation_executions', 'routing_coalesces')`,
      )
      .first<{ table_count: number }>();
    const schemaReady = result?.table_count === 13;
    return ok(
      {
        status: schemaReady ? "ok" : "degraded",
        database: schemaReady ? "connected" : "migration_required",
        schema_tables: result?.table_count ?? 0,
        adapter_contract_version: ADAPTER_CONTRACT_VERSION,
        auth_mode: getRuntimeEnv().AGENT_MSG_CENTER_API_KEY ? "api_key" : "local_open",
        checked_at: new Date().toISOString(),
        latency_ms: Math.max(0, Math.round(performance.now() - started)),
      },
      { status: schemaReady ? 200 : 503 },
    );
  });
}
