import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions } from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import { sessionView } from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const [row] = await getDb().select().from(sessions).where(eq(sessions.id, id)).limit(1);
    if (!row) throw new ApiError(404, "SESSION_NOT_FOUND", "Session was not found");
    return ok({ session: sessionView(row) });
  });
}
