import { and, desc, eq, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { adapters } from "@/db/schema";
import {
  created,
  decodeCursor,
  encodeCursor,
  enumValue,
  integerValue,
  jsonObjectField,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  stableJson,
  stringArray,
  withApi,
} from "@/lib/http-api";
import {
  ADAPTER_CONTRACT_VERSION,
  ADAPTER_PLATFORMS,
  DEFAULT_LEASE_SECONDS,
  adapterView,
} from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 50, { min: 1, max: 200 });
    const platform = url.searchParams.get("platform")?.trim() || null;
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const cursorTime = cursor && typeof cursor.updated_at_ms === "number" ? cursor.updated_at_ms : null;
    const cursorId = cursor && typeof cursor.id === "string" ? cursor.id : null;

    const conditions = [];
    if (platform) conditions.push(eq(adapters.platform, platform));
    if (cursorTime !== null && cursorId) {
      conditions.push(
        or(
          lt(adapters.updatedAt, cursorTime),
          and(eq(adapters.updatedAt, cursorTime), lt(adapters.id, cursorId)),
        )!,
      );
    }

    const rows = await getDb()
      .select()
      .from(adapters)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(adapters.updatedAt), desc(adapters.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return ok(
      { adapters: page.map((row) => adapterView(row)) },
      undefined,
      {
        next_cursor:
          rows.length > limit && last
            ? encodeCursor({ updated_at_ms: last.updatedAt, id: last.id })
            : null,
      },
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const requestedId = optionalString(body, "id", { max: 128 });
    const name = requiredString(body, "name", { max: 160 });
    const platform = enumValue(body, "platform", ADAPTER_PLATFORMS);
    const nativeInstanceId = requiredString(body, "native_instance_id", { max: 256 });
    const contractVersion = requiredString(body, "adapter_contract_version", {
      max: 32,
      pattern: /^\d+\.\d+(?:\.\d+)?$/u,
    });
    const nativeApiVersion = optionalString(body, "native_api_version", { max: 64 });
    const capabilities = stringArray(body, "capabilities", { required: true });
    const limits = jsonObjectField(body, "limits");
    const metadata = jsonObjectField(body, "metadata");
    const connectionId = optionalString(body, "connection_id", { max: 128 }) ?? makeId("conn");
    const leaseSeconds = integerValue(body, "lease_ttl_seconds", DEFAULT_LEASE_SECONDS, {
      min: 5,
      max: 300,
    });
    const now = Date.now();
    const db = getDb();

    const [existing] = await db
      .select()
      .from(adapters)
      .where(
        and(
          eq(adapters.platform, platform),
          eq(adapters.nativeInstanceId, nativeInstanceId),
        ),
      )
      .limit(1);

    const id = existing?.id ?? requestedId ?? makeId("adp");
    const values = {
      name,
      platform,
      nativeInstanceId,
      adapterContractVersion: contractVersion,
      nativeApiVersion,
      capabilitiesJson: stableJson(capabilities),
      limitsJson: stableJson(limits),
      metadataJson: stableJson(metadata),
      status: "online",
      connectionId,
      lastHeartbeatAt: now,
      leaseExpiresAt: now + leaseSeconds * 1000,
      updatedAt: now,
    };

    const [row] = existing
      ? await db.update(adapters).set(values).where(eq(adapters.id, id)).returning()
      : await db
          .insert(adapters)
          .values({ id, ...values, createdAt: now })
          .returning();

    const response = {
      adapter: adapterView(row),
      server: {
        adapter_contract_version: ADAPTER_CONTRACT_VERSION,
        lease_ttl_seconds: leaseSeconds,
        heartbeat_interval_seconds: Math.max(5, Math.floor(leaseSeconds / 3)),
      },
    };
    return existing ? ok(response, { status: 200 }, { replayed: true }) : created(response);
  });
}
