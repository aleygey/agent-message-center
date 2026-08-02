import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

type MessageCenterEnv = {
  DB?: D1Database;
  AGENT_MSG_CENTER_API_KEY?: string;
};

export function getRuntimeEnv(): MessageCenterEnv {
  return env as unknown as MessageCenterEnv;
}

export function getD1(): D1Database {
  const database = getRuntimeEnv().DB;
  if (!database) {
    throw new Error(
      "Cloudflare D1 binding `DB` is unavailable. Configure the logical `DB` binding in .openai/hosting.json.",
    );
  }
  return database;
}

export function getDb() {
  return drizzle(getD1(), { schema });
}
