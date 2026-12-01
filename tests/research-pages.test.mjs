import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import pg from "pg";
import { disposableDatabase } from "./helpers/postgres.mjs";
import { createService } from "../src/server.mjs";
import { Journal } from "../src/storage/journal.mjs";
import { clientConfig } from "../src/storage/postgres.mjs";
import { deliver } from "../src/delivery.mjs";

test("every dashboard view renders exactly its advertised JSON response", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL is unavailable");
  const root = await mkdtemp(join(tmpdir(), "event-page-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "manual-refresh", "journal");
  await mkdir(dir, { recursive: true });
  const config = {
    id: "url-002",
    sourceKey: "example.test",
    url: "https://example.test/",
    rateKey: "example.test",
  };
  const journal = new Journal(join(dir, "journal.sqlite"));
  let runId;
  try {
    journal.register([config]);
    runId = journal.enqueue(config.id, { asOf: "2026-12-01" }).runId;
    const run = journal.claim("worker", 60000, runId);
    const task = journal.nextPage(runId, run.token);
    const records = Array.from({ length: 42 }, (_, i) => ({
      collectionId: config.id,
      sourceRecordId: String(i),
      title: "Private example " + i,
      startDate: "2026-12-03",
      url: config.url + i,
    }));
    const path = join(dir, "fixture.html");
    await writeFile(path, "fixture");
    journal.commitPage(
      runId,
      run.token,
      task,
      {
        records,
        issues: [{ code: "fixture_issue" }],
        rejected: 1,
        nextRequests: [],
        terminal: true,
      },
      { path, hash: createHash("sha256").update("fixture").digest("hex") },
    );
    journal.finish(runId, run.token, "partial", {
      observedRecords: 42,
      stopReason: "fixture_stop",
    });
  } finally {
    journal.close();
  }
  await deliver({ url, roots: [dir], applyMigrations: true });
  const reports = join(root, "manual-refresh", "reports");
  const report = "2026-12-01T123456Z-abcd1234";
  await mkdir(reports);
  await writeFile(
    join(reports, report + ".json"),
    JSON.stringify({
      sources: [
        { source: config.id, status: "complete", run: runId, count: 42 },
      ],
    }),
  );

  const app = createService({
    readiness: async () => ({}),
    research: { root, poolFactory: () => new pg.Pool(clientConfig(url)) },
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + app.server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  let requests = [];
  page.on("request", (r) => {
    if (["xhr", "fetch"].includes(r.resourceType())) requests.push(r.url());
  });
  async function visit(search, view, shown) {
    requests = [];
    const dashboard = base + "/" + search;
    const capture = page.waitForResponse((r) =>
      new URL(r.url()).pathname.startsWith("/api/"),
    );
    await page.goto(dashboard);
    const rendered = await (await capture).json();
    await page.getByText(shown, { exact: true }).first().waitFor();
    const apiUrl = await page.locator("#page-json").evaluate((a) => a.href);
    assert.deepEqual(requests, [apiUrl], view);
    assert.equal(new URL(apiUrl).pathname, "/api/pages/" + view);
    // A pasted dashboard URL must yield the same page, including controls,
    // rows and cursor, that the browser just rendered.
    const response = await fetch(dashboard, {
      headers: { Accept: "application/json" },
    });
    assert.equal(response.url, apiUrl);
    assert.equal(response.status, 200);
    assert.equal(rendered.view, view);
    assert.deepEqual(await response.json(), rendered);
    return rendered;
  }
  const events = await visit("", "events", "Title contains");
  const id = events.rows[0].id;
  assert.equal(events.rows.length, 40);
  assert(events.sources.some((s) => s.id === config.id));
  const next = new URL(events.pagination.next, base);
  const nextPage = await visit(next.search, "events", "Back to newest");
  assert.equal(nextPage.rows.length, 2);
  assert(
    !nextPage.rows.some((r) => events.rows.some((first) => first.id === r.id)),
  );
  await visit("?tab=events&event=" + id, "event", "Observation history");
  await visit(
    "?tab=events&source=url-002&q=Private&recent=1",
    "source",
    "New · 24h",
  );
  await visit("?tab=runs", "collections", "fixture_stop");
  const collected = await visit(
    "?tab=runs&run=" + runId,
    "collection",
    "fixture_issue",
  );
  assert.equal(Number(collected.run.saved_listings), 42);
  await visit("?tab=sources", "sources", "Source coverage");
  const local = await visit(
    "?tab=local",
    "journals",
    "Recorded delivery failures",
  );
  const key = local.journals[0].key;
  await visit("?tab=local&journal=" + key, "journal", "Journal runs");
  const localRun = await visit(
    "?tab=local&journal=" + key + "&run=" + runId,
    "local-run",
    "fixture_issue",
  );
  assert.match(localRun.pages.rows[0].replay, /--config-mode frozen$/);
  await visit("?tab=previews", "previews", "42 verified records");
  await visit(
    "?tab=previews&report=" + report,
    "preview",
    "Inspect preview run",
  );
  for (const [path, status] of [
    ["event", 400],
    ["collection?run=invalid", 400],
    ["local-run?run=x", 400],
    ["preview?report=missing", 400],
    ["nonesuch", 404],
  ]) {
    assert.equal(
      (await fetch(base + "/api/pages/" + path)).status,
      status,
      path,
    );
  }
});
