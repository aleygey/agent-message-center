/** Pure routing policy shared by the worker and focused contract tests. */

export function automationMatchesEvent(rule, event) {
  return rule.eventType === event.type &&
    (!rule.sourcePrefix || event.source.startsWith(rule.sourcePrefix)) &&
    (!rule.subjectPrefix || Boolean(event.subject?.startsWith(rule.subjectPrefix)));
}

export function selectAgentSession(instance, candidates, now = Date.now()) {
  const eligible = candidates.filter((session) => {
    if (session.leaseExpiresAt <= now || ["closed", "offline", "error"].includes(session.state)) {
      return false;
    }
    const capabilities = parseJson(session.capabilitiesJson, []);
    return Array.isArray(capabilities) && capabilities.includes("intervention.enqueue_next");
  });
  eligible.sort((left, right) => {
    const leftMetadata = parseJson(left.metadataJson, {});
    const rightMetadata = parseJson(right.metadataJson, {});
    return controlRank(leftMetadata) - controlRank(rightMetadata) ||
      Number(right.workspace === instance.workspace) - Number(left.workspace === instance.workspace) ||
      right.lastSeenAt - left.lastSeenAt ||
      left.id.localeCompare(right.id);
  });
  return eligible[0] ?? null;
}

export function effectiveDeliveryDeadline(now, eventExpiresAt, deliveryTtlSeconds) {
  return Math.min(eventExpiresAt ?? Number.MAX_SAFE_INTEGER, now + deliveryTtlSeconds * 1000);
}

/**
 * Event ingestion supplies an explicit deadline. Older rows predate that
 * contract, so give them the same bounded 24-hour lifetime rather than
 * retrying forever.
 */
export function eventRoutingDeadline(event, defaultTtlSeconds = 86_400) {
  return event.expiresAt ?? event.createdAt + defaultTtlSeconds * 1000;
}

/** A duplicate can finish only after the coalescing owner has an intervention. */
export function coalesceClaimDisposition(claim) {
  if (claim.owned) return "owned";
  return claim.interventionId ? "coalesced" : "pending";
}

export function normalizeCoalesceKey(value, maxLength = 512) {
  const key = String(value ?? "").trim();
  if (!key) return null;
  if (key.length > maxLength) throw new RangeError(`Coalesce key exceeds ${maxLength} characters`);
  return key;
}

export function automationExecutionKey(automationId, eventId) {
  return `${automationId}:${eventId}`;
}

/**
 * Only validated client errors are deterministic routing failures. Unknown
 * exceptions and server/infrastructure failures remain retryable until the
 * Event deadline so a transient D1 outage cannot silently drop a delivery.
 */
export function routingFailureDisposition(error) {
  const status = Number.isInteger(error?.status) ? Number(error.status) : null;
  return status !== null && status >= 400 && status < 500 ? "permanent" : "retry";
}

function controlRank(metadata) {
  return metadata?.control === "adapter_managed"
    ? 0
    : metadata?.control === "explicit_allowlist" ? 1 : 2;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
