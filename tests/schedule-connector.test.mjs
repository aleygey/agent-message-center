import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ScheduleConnector, validateConfig } from "../connectors/schedule/scheduler.mjs";

test("schedule connector publishes a due event once and persists its cursor", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "amc-schedule-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, "schedules.json");
  const statePath = path.join(directory, "state.json");
  const dueAt = Date.parse("2026-08-01T00:00:00.000Z");
  await writeFile(configPath, JSON.stringify({
    schedules: [{
      id: "daily-review",
      at: new Date(dueAt).toISOString(),
      event: {
        source: "schedule://daily-review",
        type: "review.requested",
        data: { text: "review open work" },
        target_session_id: "ses_01",
      },
    }],
  }));

  const published = [];
  const runtime = {
    async publishEvent(event) {
      published.push(event);
      return { event: { id: event.id } };
    },
  };
  const connector = new ScheduleConnector({ configPath, statePath, runtime });
  await connector.initialize();
  const first = await connector.runDue(dueAt + 1_000);
  const replay = await connector.runDue(dueAt + 1_000);
  assert.equal(first.length, 1);
  assert.equal(replay.length, 0);
  assert.equal(published.length, 1);
  assert.equal(published[0].type, "review.requested");
  assert.equal(published[0].targetSessionId, "ses_01");
  assert.match(published[0].idempotencyKey, /^schedule:/u);

  const restarted = new ScheduleConnector({ configPath, statePath, runtime });
  await restarted.initialize();
  assert.equal((await restarted.runDue(dueAt + 2_000)).length, 0);
  await restarted.start({ intervalMs: 60_000 });
  assert.equal(restarted.timer.hasRef(), true);
  await restarted.stop();
  const stored = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(stored.schedules["daily-review"].last_due_at, dueAt);
});

test("schedule config supports recurring events and rejects ambiguous entries", () => {
  const config = validateConfig({
    schedules: [{
      id: "heartbeat",
      every_seconds: 60,
      event: { type: "timer.elapsed", data: { text: "continue" } },
    }],
  });
  assert.equal(config.schedules[0].everySeconds, 60);
  assert.throws(
    () => validateConfig({ schedules: [{ id: "broken", event: { type: "timer.elapsed" } }] }),
    /requires at or every_seconds/u,
  );
});
