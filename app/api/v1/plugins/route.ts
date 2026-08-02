import { ok, withApi } from "@/lib/http-api";
import { OFFICIAL_PLUGINS } from "@/lib/plugins";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const type = url.searchParams.get("type")?.trim();
    const plugins = type
      ? OFFICIAL_PLUGINS.filter((plugin) => plugin.type === type)
      : OFFICIAL_PLUGINS;
    return ok({ plugins });
  });
}
