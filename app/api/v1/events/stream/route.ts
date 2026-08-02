import { and, asc, eq, gte } from "drizzle-orm";
import { getDb } from "@/db";
import { events, observations } from "@/db/schema";
import { withApi } from "@/lib/http-api";
import { externalEventView, observationEventView } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const type = url.searchParams.get("type")?.trim() || null;
    const parsedAfter = Date.parse(url.searchParams.get("after") || "");
    const initialAfter = Number.isFinite(parsedAfter) ? parsedAfter : Date.now() - 10_000;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let since = initialAfter;
        const seen = new Set<string>();
        const deadline = Date.now() + 25_000;
        const send = (value: string) => controller.enqueue(encoder.encode(value));
        const run = async () => {
          try {
            send("retry: 1000\n\n");
            while (!request.signal.aborted && Date.now() < deadline) {
              const externalConditions = [gte(events.occurredAt, since)];
              const observationConditions = [gte(observations.occurredAt, since)];
              if (type) {
                externalConditions.push(eq(events.type, type));
                observationConditions.push(eq(observations.type, type));
              }
              if (sessionId) {
                externalConditions.push(eq(events.targetSessionId, sessionId));
                observationConditions.push(eq(observations.sessionId, sessionId));
              }
              const db = getDb();
              const [externalRows, observationRows] = await Promise.all([
                db.select().from(events).where(and(...externalConditions))
                  .orderBy(asc(events.occurredAt), asc(events.id)).limit(200),
                db.select().from(observations).where(and(...observationConditions))
                  .orderBy(asc(observations.occurredAt), asc(observations.id)).limit(200),
              ]);
              const batch = [
                ...externalRows.map((row) => ({ row, event: externalEventView(row) })),
                ...observationRows.map((row) => ({ row, event: observationEventView(row) })),
              ].sort((left, right) => left.row.occurredAt - right.row.occurredAt ||
                left.row.id.localeCompare(right.row.id));
              for (const item of batch) {
                if (seen.has(item.row.id)) continue;
                seen.add(item.row.id);
                since = Math.max(since, item.row.occurredAt);
                send(`id: ${item.row.id}\nevent: ${item.event.type}\ndata: ${JSON.stringify(item.event)}\n\n`);
              }
              if (seen.size > 2_000) seen.clear();
              send(": keepalive\n\n");
              await delay(1_000, request.signal);
            }
            controller.close();
          } catch (error) {
            if (request.signal.aborted) controller.close();
            else controller.error(error);
          }
        };
        void run();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });
}

function delay(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
