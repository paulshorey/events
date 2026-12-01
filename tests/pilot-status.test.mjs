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
