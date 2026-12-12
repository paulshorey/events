import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { disposableDatabase } from "./helpers/postgres.mjs";
import { Journal } from "../src/storage/journal.mjs";
import { Outbox } from "../src/storage/outbox.mjs";
import { deliver } from "../src/delivery.mjs";
import { clientConfig } from "../src/storage/postgres.mjs";
import { pilotStatus } from "../src/research/pilot.mjs";
import { DEV_TARGET } from "../src/research/data.mjs";

test("pilot status distinguishes undelivered snapshots, database outages and recovered failures", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL is unavailable");
  const root = await mkdtemp(join(tmpdir(), "events-pilot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "local-ingestion"),
    dir = join(directory, "journal");
  const journal = new Journal(join(dir, "journal.sqlite"));
  const config = {
    id: "url-002",
    sourceKey: "example.test",
    url: "https://example.test/",
    intervalHours: 24,
    rateKey: "example.test",
  };
  journal.register([config]);
  // Migrate the disposable target before the first terminal run exists.
  await deliver({ url, roots: [dir], applyMigrations: true });
  const id = journal.enqueue(config.id, { asOf: "2026-12-01" }).runId;
  const run = journal.claim("worker", 60000, id);
  journal.finish(id, run.token, "partial", { stopReason: "probe_only" });
  journal.close();
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({ workerExit: 0, enqueued: 0 }),
  );
  const outbox = new Outbox(join(dir, "delivery.sqlite"));
  t.after(() => outbox.close());
  outbox.preflight(DEV_TARGET, "database_unavailable");
  const pool = new pg.Pool(clientConfig(url));
  t.after(() => pool.end());
  const read = () => pilotStatus(root, () => pool);
  const pending = await read();
  assert.equal(pending.pendingDelivery, 1);
  assert.equal(pending.lastDeliveryFailure.code, "database_unavailable");
  assert.equal(pending.tick.enqueued, 0);
  outbox.preflight(DEV_TARGET, null);
  await deliver({ url, roots: [dir] });
  const delivered = await read();
  assert.equal(delivered.pendingDelivery, 0);
  assert.equal(delivered.lastDeliveryFailure, null);
  const offline = await pilotStatus(root, () => {
    throw new Error("offline");
  });
  assert.equal(offline.pendingDelivery, null);
  assert.ok(offline.warnings.includes("Development receipts unavailable"));
});

test("pilot status surfaces alerts for held sources, stale ticks, worker errors, and delivery failures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "events-pilot-alerts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "local-ingestion"),
    dir = join(directory, "journal");
  const nowMs = Date.parse("2026-12-11T18:00:00.000Z");
  const heldAtMs = Date.parse("2026-12-08T02:17:00.000Z");
  let clockMs = heldAtMs;
  const journal = new Journal(join(dir, "journal.sqlite"), () => clockMs);
  const config = {
    id: "url-054",
    sourceKey: "boston.gov",
    url: "https://www.boston.gov/events",
    intervalHours: 12,
    rateKey: "boston.gov",
  };
  journal.register([config]);
  journal.configure(config.id, true);
  // Schedule so nextDueAt is in the future relative to heldAtMs (must never be used as since).
  const [job] = journal.schedule({ asOf: "2026-12-08" });
  const run = journal.claim("worker", 60000, job.runId);
  journal.finish(job.runId, run.token, "repair_needed", {
    stopReason: "source_quality_failed",
    error: { code: "source_quality_failed", message: "textLocation below 0.9" },
  });
  journal.close();
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({
      started: "2026-12-11T14:00:00.000Z",
      finished: "2026-12-11T14:00:02.000Z",
      workerExit: 1,
      enqueued: 0,
    }),
  );
  const outbox = new Outbox(join(dir, "delivery.sqlite"));
  t.after(() => outbox.close());
  outbox.preflight(DEV_TARGET, "database_unavailable");
  const mockDb = () => ({ query: async () => ({ rows: [{ pending: 0 }] }) });
  const status = await pilotStatus(root, mockDb, () => nowMs);
  const kinds = status.alerts.map((a) => a.kind);
  assert.ok(kinds.includes("source_held"), `expected source_held in ${kinds}`);
  assert.ok(
    kinds.includes("worker_failed"),
    `expected worker_failed in ${kinds}`,
  );
  assert.ok(
    kinds.includes("delivery_failed"),
    `expected delivery_failed in ${kinds}`,
  );
  assert.ok(kinds.includes("tick_stale"), `expected tick_stale in ${kinds}`);
  const held = status.alerts.find((a) => a.kind === "source_held");
  assert.equal(held.source, "url-054");
  assert.equal(held.code, "repair_needed");
  assert.equal(held.since, new Date(heldAtMs).toISOString());
  assert.notEqual(held.since, status.sources[0].nextDueAt);

  // Removing latest.json for an enabled pilot surfaces tick_missing.
  await rm(join(directory, "latest.json"));
  const noTick = await pilotStatus(root, mockDb, () => nowMs);
  assert.ok(
    noTick.alerts.some(
      (a) => a.kind === "tick_missing" && a.severity === "warning",
    ),
  );
  assert.ok(!noTick.alerts.some((a) => a.kind === "tick_stale"));

  // A finished tick with workerExit: null (status unknown: signal or spawn error)
  // raises worker_failed with unknown_exit rather than claiming a confirmed signal.
  const freshIso = new Date(nowMs - 60_000).toISOString();
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({
      started: freshIso,
      finished: freshIso,
      workerExit: null,
      enqueued: 0,
    }),
  );
  const nullExit = await pilotStatus(root, mockDb, () => nowMs);
  const nullAlert = nullExit.alerts.find((a) => a.kind === "worker_failed");
  assert.ok(nullAlert, `expected worker_failed in ${JSON.stringify(nullExit.alerts)}`);
  assert.equal(nullAlert.code, "unknown_exit");
  assert.equal(nullAlert.message, "Pilot worker ended without an exit code");
  assert.ok(!nullExit.alerts.some((a) => a.kind === "tick_stale"));

  // A non-zero worker exit PLUS a thrown tick error must surface BOTH alerts.
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({
      started: freshIso,
      finished: freshIso,
      workerExit: 1,
      error: "ECONNREFUSED",
      enqueued: 0,
    }),
  );
  const bothFailed = await pilotStatus(root, mockDb, () => nowMs);
  assert.ok(bothFailed.alerts.some((a) => a.kind === "worker_failed"));
  assert.ok(bothFailed.alerts.some((a) => a.kind === "tick_failed"));

  // A successful worker (workerExit: 0) followed by a delivery outage error must
  // raise tick_failed (not worker_failed) alongside delivery_failed, and clear
  // once a subsequent retry succeeds.
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({
      started: freshIso,
      finished: freshIso,
      workerExit: 0,
      error: "ECONNREFUSED",
      enqueued: 1,
    }),
  );
  const deliveryOutage = await pilotStatus(root, mockDb, () => nowMs);
  assert.ok(
    !deliveryOutage.alerts.some((a) => a.kind === "worker_failed"),
    `workerExit: 0 must not raise worker_failed: ${JSON.stringify(deliveryOutage.alerts)}`,
  );
  const tickErr = deliveryOutage.alerts.find((a) => a.kind === "tick_failed");
  assert.ok(tickErr, `expected tick_failed in ${JSON.stringify(deliveryOutage.alerts)}`);
  assert.equal(tickErr.code, "ECONNREFUSED");
  assert.ok(deliveryOutage.alerts.some((a) => a.kind === "delivery_failed"));

  // Clearing the delivery failure and recording a clean retry clears both alerts.
  outbox.preflight(DEV_TARGET, null);
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({
      started: freshIso,
      finished: freshIso,
      workerExit: 0,
      enqueued: 0,
    }),
  );
  const recovered = await pilotStatus(root, mockDb, () => nowMs);
  assert.ok(!recovered.alerts.some((a) => a.kind === "tick_failed"));
  assert.ok(!recovered.alerts.some((a) => a.kind === "worker_failed"));
  assert.ok(!recovered.alerts.some((a) => a.kind === "delivery_failed"));
});
