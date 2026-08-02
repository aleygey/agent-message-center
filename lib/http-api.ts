import { getRuntimeEnv } from "@/db";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: JsonValue,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type ApiContext = { requestId: string };

export async function withApi(
  request: Request,
  handler: (context: ApiContext) => Promise<Response>,
): Promise<Response> {
  const requestId = request.headers.get("x-request-id")?.trim() || makeId("req");

  try {
    authorize(request);
    const response = await handler({ requestId });
    response.headers.set("x-request-id", requestId);
    response.headers.set("cache-control", "no-store");
    return response;
  } catch (error) {
    return errorResponse(error, requestId);
  }
}

export function ok(data: JsonValue, init?: ResponseInit, meta?: JsonObject): Response {
  return Response.json(meta ? { data, meta } : { data }, init);
}

export function created(data: JsonValue, meta?: JsonObject): Response {
  return ok(data, { status: 201 }, meta);
}

export async function readJsonObject(request: Request): Promise<JsonObject> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }

  const text = await request.text();
  if (text.length > 1_048_576) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "JSON payload must not exceed 1 MiB");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
  return objectValue(value, "body");
}

export function objectValue(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid(path, "must be an object");
  }
  return value as JsonObject;
}

export function requiredString(
  object: JsonObject,
  key: string,
  options: { max?: number; pattern?: RegExp } = {},
): string {
  const value = object[key];
  if (typeof value !== "string" || !value.trim()) invalid(key, "is required and must be a string");
  const normalized = value.trim();
  if (normalized.length > (options.max ?? 512)) invalid(key, "is too long");
  if (options.pattern && !options.pattern.test(normalized)) invalid(key, "has an invalid format");
  return normalized;
}

export function optionalString(
  object: JsonObject,
  key: string,
  options: { max?: number; pattern?: RegExp } = {},
): string | null {
  const value = object[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") invalid(key, "must be a string");
  const normalized = value.trim();
  if (normalized.length > (options.max ?? 512)) invalid(key, "is too long");
  if (options.pattern && !options.pattern.test(normalized)) invalid(key, "has an invalid format");
  return normalized;
}

export function enumValue<const T extends readonly string[]>(
  object: JsonObject,
  key: string,
  allowed: T,
  fallback?: T[number],
): T[number] {
  const value = object[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T[number])) {
    invalid(key, `must be one of: ${allowed.join(", ")}`);
  }
  return value as T[number];
}

export function optionalInteger(
  object: JsonObject,
  key: string,
  options: { min?: number; max?: number } = {},
): number | null {
  const value = object[key];
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value)) invalid(key, "must be an integer");
  const number = value as number;
  if (options.min !== undefined && number < options.min) invalid(key, `must be >= ${options.min}`);
  if (options.max !== undefined && number > options.max) invalid(key, `must be <= ${options.max}`);
  return number;
}

export function integerValue(
  object: JsonObject,
  key: string,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  if (object[key] === undefined) return fallback;
  const value = optionalInteger(object, key, options);
  if (value === null) invalid(key, "must be an integer");
  return value;
}

export function booleanValue(object: JsonObject, key: string, fallback = false): boolean {
  const value = object[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(key, "must be a boolean");
  return value;
}

export function stringArray(
  object: JsonObject,
  key: string,
  options: { required?: boolean; maxItems?: number } = {},
): string[] {
  const value = object[key];
  if (value === undefined && !options.required) return [];
  if (!Array.isArray(value)) invalid(key, "must be an array of strings");
  if (value.length > (options.maxItems ?? 64)) invalid(key, "contains too many items");
  const result = value.map((item, index) => {
    if (typeof item !== "string" || !item.trim()) invalid(`${key}[${index}]`, "must be a non-empty string");
    if (item.length > 128) invalid(`${key}[${index}]`, "is too long");
    return item.trim();
  });
  return [...new Set(result)];
}

export function jsonObjectField(object: JsonObject, key: string): JsonObject {
  const value = object[key];
  if (value === undefined || value === null) return {};
  return objectValue(value, key);
}

export function jsonField(object: JsonObject, key: string, required = false): JsonValue {
  const value = object[key];
  if (value === undefined) {
    if (required) invalid(key, "is required");
    return {};
  }
  return value;
}

export function instantValue(
  object: JsonObject,
  key: string,
  fallbackMs: number,
): number {
  const value = object[key];
  if (value === undefined || value === null) return fallbackMs;
  if (typeof value !== "string") invalid(key, "must be an ISO-8601 timestamp");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) invalid(key, "must be an ISO-8601 timestamp");
  return parsed;
}

export function queryInteger(
  url: URL,
  key: string,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  const value = url.searchParams.get(key);
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) invalid(key, "must be an integer");
  if (options.min !== undefined && parsed < options.min) invalid(key, `must be >= ${options.min}`);
  if (options.max !== undefined && parsed > options.max) invalid(key, `must be <= ${options.max}`);
  return parsed;
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function encodeCursor(value: JsonObject): string {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function decodeCursor(value: string | null): JsonObject | null {
  if (!value) return null;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    return objectValue(JSON.parse(atob(padded)), "cursor");
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "cursor is invalid");
  }
}

export function stableJson(value: JsonValue): string {
  return JSON.stringify(canonicalJson(value));
}

export function storedJsonEquals(stored: string, canonical: string): boolean {
  try {
    return stableJson(JSON.parse(stored) as JsonValue) === canonical;
  } catch {
    return false;
  }
}

function canonicalJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalJson(item)]),
    );
  }
  return value;
}

function authorize(request: Request): void {
  const configured = getRuntimeEnv().AGENT_MSG_CENTER_API_KEY?.trim();
  if (!configured) return;

  const authorization = request.headers.get("authorization") ?? "";
  const bearer = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : null;
  const supplied = bearer || request.headers.get("x-api-key")?.trim() || "";
  if (!constantTimeEqual(configured, supplied)) {
    throw new ApiError(401, "UNAUTHORIZED", "A valid API key is required");
  }
}

function constantTimeEqual(expected: string, supplied: string): boolean {
  const left = new TextEncoder().encode(expected);
  const right = new TextEncoder().encode(supplied);
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function invalid(path: string, message: string): never {
  throw new ApiError(400, "VALIDATION_ERROR", `${path} ${message}`, { path, message });
}

function errorResponse(error: unknown, requestId: string): Response {
  const apiError = normalizeError(error);
  return Response.json(
    {
      error: {
        code: apiError.code,
        message: apiError.message,
        ...(apiError.details === undefined ? {} : { details: apiError.details }),
        request_id: requestId,
      },
    },
    {
      status: apiError.status,
      headers: {
        "x-request-id": requestId,
        "cache-control": "no-store",
        ...(apiError.status === 401 ? { "www-authenticate": "Bearer" } : {}),
      },
    },
  );
}

function normalizeError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const message = error instanceof Error ? error.message : "Unexpected error";
  const lower = message.toLowerCase();
  if (lower.includes("unique constraint") || lower.includes("constraint failed")) {
    return new ApiError(409, "CONFLICT", "The request conflicts with an existing record");
  }
  if (lower.includes("no such table") || lower.includes("d1 binding")) {
    return new ApiError(503, "DATABASE_UNAVAILABLE", "The message center database is unavailable");
  }
  console.error("message-center API error", error);
  return new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred");
}
