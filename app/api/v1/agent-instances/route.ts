import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import {
  ApiError,
  created,
  enumValue,
  jsonObjectField,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  stableJson,
  withApi,
} from "@/lib/http-api";
import {
  ADAPTER_PLATFORMS,
  AGENT_INSTANCE_DESIRED_STATES,
  AGENT_INSTANCE_MODES,
  SESSION_DISCOVERY_POLICIES,
  agentInstanceView,
} from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 200, { min: 1, max: 500 });
    const runnerId = url.searchParams.get("runner_id")?.trim() || null;
    const platform = url.searchParams.get("platform")?.trim() || null;
    const conditions = [];
    if (runnerId) conditions.push(eq(agentInstances.runnerId, runnerId));
    if (platform) conditions.push(eq(agentInstances.platform, platform));
    const db = getDb();
    const rows = await db
      .select()
      .from(agentInstances)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(agentInstances.updatedAt))
      .limit(limit);
    const runnerIds = [...new Set(rows.map((row) => row.runnerId))];
    const runnerRows = runnerIds.length
      ? await db.select().from(runners).where(inArray(runners.id, runnerIds))
      : [];
    const runnerOnline = new Map(
      runnerRows.map((row) => [row.id, row.leaseExpiresAt > Date.now()]),
    );
    return ok({
      agent_instances: rows.map((row) =>
        agentInstanceView(row, runnerOnline.get(row.runnerId) ?? false),
      ),
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const runnerId = requiredString(body, "runner_id", { max: 128 });
    const platform = enumValue(body, "platform", ADAPTER_PLATFORMS);
    if (platform === "custom") {
      throw new ApiError(400, "PLUGIN_REQUIRED", "A concrete Adapter Plugin is required");
    }
    const mode = enumValue(body, "mode", AGENT_INSTANCE_MODES, "managed");
    const workspace = requiredString(body, "workspace", { max: 1_024 });
    const discoveryPolicy = enumValue(
      body,
      "discovery_policy",
      SESSION_DISCOVERY_POLICIES,
      mode === "managed" ? "managed_only" : "workspace",
    );
    const desiredState = enumValue(
      body,
      "desired_state",
      AGENT_INSTANCE_DESIRED_STATES,
      "running",
    );
    const config = jsonObjectField(body, "config");
    const requestedName = optionalString(body, "name", { max: 160 });
    const name = requestedName ?? `${platformLabel(platform)} · ${workspace.split(/[\\/]/u).filter(Boolean).at(-1) || "workspace"}`;
    const db = getDb();
    const [runner] = await db.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
    if (!runner) throw new ApiError(404, "RUNNER_NOT_FOUND", "Runner was not found");
    const now = Date.now();
    const [row] = await db
      .insert(agentInstances)
      .values({
        id: makeId("agi"),
        runnerId,
        adapterId: null,
        name,
        platform,
        mode,
        workspace,
        discoveryPolicy,
        desiredState,
        runtimeState: desiredState === "running" ? "pending" : "stopped",
        configJson: stableJson(config),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return created({ agent_instance: agentInstanceView(row, runner.leaseExpiresAt > now) });
  });
}

function platformLabel(platform: string): string {
  if (platform === "opencode") return "OpenCode";
  if (platform === "codex") return "Codex";
  if (platform === "claude-code") return "Claude Code";
  return platform;
}
