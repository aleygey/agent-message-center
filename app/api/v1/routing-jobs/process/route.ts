import { integerValue, ok, readJsonObject, withApi } from "@/lib/http-api";
import { processRoutingJobs } from "@/lib/routing-worker";

/** Explicit drain endpoint for operators and runtimes without a scheduled trigger. */
export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const limit = integerValue(body, "limit", 20, { min: 1, max: 100 });
    return ok({ routing: await processRoutingJobs({ limit }) });
  });
}
