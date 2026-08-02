import { eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import {
  agentInstances,
  automationExecutions,
  deliveries,
  events,
  interventions,
  outcomes,
  routingJobs,
  sessions,
} from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import {
  agentInstanceView,
  automationExecutionView,
  deliveryView,
  externalEventView,
  interventionView,
  outcomeView,
  routingJobView,
  sessionView,
} from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

/** Authoritative end-to-end diagnostic view for one external Event. */
export async function GET(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [event] = await db.select().from(events).where(eq(events.id, id)).limit(1);
    if (!event) throw new ApiError(404, "EVENT_NOT_FOUND", "Event was not found");
    const [routingJob] = await db.select().from(routingJobs)
      .where(eq(routingJobs.eventId, event.id)).limit(1);
    const executionRows = routingJob
      ? await db.select().from(automationExecutions)
        .where(eq(automationExecutions.routingJobId, routingJob.id))
      : [];
    const interventionIds = [...new Set([
      event.interventionId,
      ...executionRows.map((row) => row.interventionId),
    ].filter((value): value is string => Boolean(value)))];
    const interventionRows = interventionIds.length
      ? await db.select().from(interventions).where(inArray(interventions.id, interventionIds))
      : [];
    const [deliveryRows, outcomeRows] = await Promise.all([
      interventionIds.length
        ? db.select().from(deliveries).where(inArray(deliveries.interventionId, interventionIds))
        : Promise.resolve([]),
      interventionIds.length
        ? db.select().from(outcomes).where(inArray(outcomes.interventionId, interventionIds))
        : Promise.resolve([]),
    ]);
    const sessionIds = [...new Set([
      event.targetSessionId,
      ...executionRows.map((row) => row.resolvedSessionId),
      ...interventionRows.map((row) => row.sessionId),
    ].filter((value): value is string => Boolean(value)))];
    const sessionRows = sessionIds.length
      ? await db.select().from(sessions).where(inArray(sessions.id, sessionIds))
      : [];
    const agentInstanceIds = [...new Set(executionRows
      .map((row) => row.targetAgentInstanceId)
      .filter((value): value is string => Boolean(value)))];
    const instanceRows = agentInstanceIds.length
      ? await db.select().from(agentInstances)
        .where(inArray(agentInstances.id, agentInstanceIds))
      : [];

    return ok({
      event: externalEventView(event),
      routing_job: routingJob ? routingJobView(routingJob) : null,
      automation_executions: executionRows.map(automationExecutionView),
      agent_instances: instanceRows.map((row) => agentInstanceView(row)),
      interventions: interventionRows.map(interventionView),
      deliveries: deliveryRows.map(deliveryView),
      sessions: sessionRows.map(sessionView),
      outcomes: outcomeRows.map(outcomeView),
    });
  });
}
