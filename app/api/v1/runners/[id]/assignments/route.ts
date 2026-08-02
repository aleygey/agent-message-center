import { asc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import { agentInstanceView } from "@/lib/message-center";
import { drainRoutingJobsBestEffort } from "@/lib/routing-worker";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [runner] = await db.select().from(runners).where(eq(runners.id, id)).limit(1);
    if (!runner) throw new ApiError(404, "RUNNER_NOT_FOUND", "Runner was not found");
    const rows = await db
      .select()
      .from(agentInstances)
      .where(eq(agentInstances.runnerId, id))
      .orderBy(asc(agentInstances.createdAt));
    await drainRoutingJobsBestEffort();
    return ok({
      agent_instances: rows.map((row) => agentInstanceView(row, true)),
      runner_connection_id: runner.connectionId,
    });
  });
}
