import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import { agentInstanceView, runnerView } from "@/lib/message-center";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [runner] = await db.select().from(runners).where(eq(runners.id, id)).limit(1);
    if (!runner) throw new ApiError(404, "RUNNER_NOT_FOUND", "Runner was not found");
    const instances = await db
      .select()
      .from(agentInstances)
      .where(eq(agentInstances.runnerId, id));
    const online = runner.leaseExpiresAt > Date.now();
    return ok({
      runner: runnerView(runner),
      agent_instances: instances.map((row) => agentInstanceView(row, online)),
    });
  });
}
