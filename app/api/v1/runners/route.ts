import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { runners } from "@/db/schema";
import {
  created,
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
import { DEFAULT_LEASE_SECONDS, runnerView } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 500 });
    const rows = await getDb()
      .select()
      .from(runners)
      .orderBy(desc(runners.updatedAt))
      .limit(limit);
    return ok({ runners: rows.map((row) => runnerView(row)) });
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const nativeRunnerId = requiredString(body, "native_runner_id", { max: 256 });
    const name = requiredString(body, "name", { max: 160 });
    const os = requiredString(body, "os", { max: 64 });
    const arch = requiredString(body, "arch", { max: 64 });
    const version = requiredString(body, "version", { max: 64 });
    const connectionId = optionalString(body, "connection_id", { max: 128 }) ?? makeId("conn");
    const capabilities = stringArray(body, "capabilities");
    const metadata = jsonObjectField(body, "metadata");
    const leaseSeconds = integerValue(body, "lease_ttl_seconds", DEFAULT_LEASE_SECONDS, {
      min: 5,
      max: 300,
    });
    const now = Date.now();
    const db = getDb();
    const [existing] = await db
      .select()
      .from(runners)
      .where(eq(runners.nativeRunnerId, nativeRunnerId))
      .limit(1);
    const id = existing?.id ?? makeId("runr");
    const values = {
      nativeRunnerId,
      name,
      os,
      arch,
      version,
      capabilitiesJson: stableJson(capabilities),
      metadataJson: stableJson(metadata),
      status: "online",
      connectionId,
      lastHeartbeatAt: now,
      leaseExpiresAt: now + leaseSeconds * 1000,
      updatedAt: now,
    };
    const [row] = existing
      ? await db.update(runners).set(values).where(eq(runners.id, id)).returning()
      : await db.insert(runners).values({ id, ...values, createdAt: now }).returning();
    const payload = {
      runner: runnerView(row),
      server: {
        lease_ttl_seconds: leaseSeconds,
        heartbeat_interval_seconds: Math.max(5, Math.floor(leaseSeconds / 3)),
      },
    };
    return existing ? ok(payload, undefined, { replayed: true }) : created(payload);
  });
}
