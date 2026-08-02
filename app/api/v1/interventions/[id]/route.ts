import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { deliveries, interventions, outcomes } from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import { deliveryView, interventionView, outcomeView } from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [intervention] = await db
      .select()
      .from(interventions)
      .where(eq(interventions.id, id))
      .limit(1);
    if (!intervention) {
      throw new ApiError(404, "INTERVENTION_NOT_FOUND", "Intervention was not found");
    }
    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.interventionId, id))
      .limit(1);
    const outcomeRows = await db
      .select()
      .from(outcomes)
      .where(eq(outcomes.interventionId, id))
      .orderBy(desc(outcomes.occurredAt))
      .limit(100);
    return ok({
      intervention: interventionView(intervention),
      delivery: delivery ? deliveryView(delivery) : null,
      outcomes: outcomeRows.map(outcomeView),
    });
  });
}
