import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { adapters } from "@/db/schema";
import { ApiError, ok, withApi } from "@/lib/http-api";
import { adapterView } from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const [row] = await getDb().select().from(adapters).where(eq(adapters.id, id)).limit(1);
    if (!row) throw new ApiError(404, "ADAPTER_NOT_FOUND", "Adapter was not found");
    return ok({ adapter: adapterView(row) });
  });
}
