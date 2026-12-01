import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Journal } from "../src/storage/journal.mjs";
import pg from "pg";
import { clientConfig } from "../src/storage/postgres.mjs";
import { deliver } from "../src/delivery.mjs";
import { queryResearch } from "../src/research/data.mjs";
import { disposableDatabase } from "./helpers/postgres.mjs";

test("same-day run comparison exposes a changed member even when counts agree", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL is unavailable");
  const root = await mkdtemp(join(tmpdir(), "events-membership-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 1);
  const j = new Journal(join(root, "journal.sqlite"), () => ++now);
  t.after(() => j.close());
  const config = {
    id: "url-102",
    sourceKey: "example.test",
    rateKey: "example.test",
    url: "https://example.test/",
    baselineWindow: "same-as-of",
  };
  j.register([config]);
  function snapshot(keys, asOf = "2026-12-01", probe = false) {
    const id = j.enqueue(config.id, { asOf, probe, transport: "browser" }).runId;
    const run = j.claim("worker", 60000, id);
    const page = j.nextPage(id, run.token);
    j.commitPage(
      id,
      run.token,
      page,
      {
        records: keys.map((key) => ({
          collectionId: config.id,
          sourceRecordId: key,
          title: "Event " + key,
          startDate: asOf,
          url: config.url + key,
        })),
        nextRequests: [],
        issues: [],
        terminal: true,
      },
      { path: "fixture", hash: "0".repeat(64) },
    );
    j.finish(id, run.token, "partial", {
      scope: { basis: "publishers day view", asOf },
      pagesDone: 1,
      failedPages: 0,
      pendingPages: 0,
      enumeration: { terminal: true },
    });
    return id;
  }
  const first = snapshot(["1", "2"]);
  snapshot(["other"], "2026-12-02");
  snapshot(["probe"], "2026-12-01", true);
  const second = snapshot(["2", "3"]);
  await deliver({ url, roots: [root], applyMigrations: true });
  const db = new pg.Pool(clientConfig(url));
  t.after(() => db.end());
  const read = (id) => queryResearch(db, "runs/" + id, new URLSearchParams());
  assert.equal((await read(first)).membership, null);
  const { membership } = await read(second);
  assert.equal(membership.previous_run, first);
  assert.equal(membership.shared, 1);
  assert.equal(membership.current_only, 1);
  assert.deepEqual(membership.current_examples, [
    { recordKey: "3", title: "Event 3" },
  ]);
  assert.equal(membership.previous_only, 1);
  assert.deepEqual(membership.previous_examples, [
    { recordKey: "1", title: "Event 1" },
  ]);
});
