import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import pg from "pg";
import { importDateReviews } from "../src/organizer-date-reviews.mjs";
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
      ...(i === 0
        ? { fieldQuality: { needsReview: true, issues: ["source_conflict"] } }
        : {}),
      startDate: "2026-12-03",
      url: config.url + i,
    }));
    const path = join(dir, "fixture.html");
    await writeFile(path, "fixture");
    const capture = {
      path,
      hash: createHash("sha256").update("fixture").digest("hex"),
    };
    journal.commitPage(
      runId,
      run.token,
      task,
      {
        records: [...records, records[0]],
        excluded: [{ id: "7", reason: "out_of_scope" }],
        issues: [
          { code: "fixture_issue" },
          {
            code: "records_require_parse_review",
            examples: [
              {
                sourceItemId: "fair-A",
                reason: "end_before_start",
                startDate: "2027-08-01",
                endDate: "2027-07-30",
              },
              {
                sourceItemId: "fair-B",
                reason: "end_before_start",
                startDate: "2027-09-01",
                endDate: "2027-07-10",
              },
            ],
          },
        ],
        rejected: 1,
        nextRequests: [
          { kind: "listing", url: config.url + "continued", depth: 0 },
        ],
        terminal: true,
      },
      capture,
    );
    assert.deepEqual(journal.pages(runId)[0].result.listingWrites, {
      emitted: 43,
      inserted: 42,
      duplicates: 1,
    });
    journal.commitPage(
      runId,
      run.token,
      journal.nextPage(runId, run.token),
      {
        records: [],
        excluded: { privatePlaceholders: 3 },
        issues: [],
        rejected: 0,
        nextRequests: [],
        terminal: true,
      },
      capture,
    );
    journal.finish(runId, run.token, "partial", {
      observedRecords: 42,
      stopReason: "fixture_stop",
    });
  } finally {
    journal.close();
  }
  await deliver({ url, roots: [dir], applyMigrations: true });
  const organizerBody = "<h1>Example Fair</h1><p>July <b>27</b> – 30, 2027</p>";
  await writeFile(join(root, "organizer.html"), organizerBody);
  const claim = {
    sourceItemId: "fair-A",
    title: "Example Fair",
    url: "https://organizer.test/schedule",
    observedAt: "2026-12-01T21:00:00Z",
    file: "organizer.html",
    sha256: createHash("sha256").update(organizerBody).digest("hex"),
    excerpt: "July 27 – 30, 2027",
    basis: "Fair board schedule for the named edition",
    startDate: "2027-07-27",
    endDate: "2027-07-30",
  };
  const unresolved = {
    ...claim,
    sourceItemId: "fair-B",
    title: "Unconfirmed fair",
    startDate: null,
    endDate: null,
    basis: "No dates for this edition.",
  };
  const client = new pg.Client(clientConfig(url));
  await client.connect();
  try {
    const review = (entries, apply) =>
      importDateReviews(client, { runId, directory: root, entries, apply });
    assert.equal((await review([claim], false))[0].action, "would_insert");
    assert.deepEqual(
      (await review([claim, claim], false)).map((r) => r.action),
      ["would_insert", "would_reuse"],
    );
    await assert.rejects(
      review([claim, { ...claim, startDate: "2027-07-28" }], false),
      /Conflicting review/,
    );
    await assert.rejects(
      review([claim, { ...claim, sourceItemId: "unknown" }], true),
      /archived, receipted rejection example/,
    );
    assert.equal(
      (
        await client.query(
          "SELECT count(*)::int AS n FROM organizer_date_reviews",
        )
      ).rows[0].n,
      0,
    );
    await assert.rejects(
      review([{ ...claim, sha256: "bad" }], true),
      /hash mismatch/,
    );
    await assert.rejects(
      review([{ ...claim, excerpt: "Invented month" }], true),
      /excerpt absent/,
    );
    await client.query(
      "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES($1,$2,$3)",
      [claim.sha256, Buffer.byteLength(organizerBody), gzipSync("wrong HTML")],
    );
    for (const apply of [false, true])
      await assert.rejects(
        review([claim], apply),
        /Archived organizer evidence failed integrity verification/,
      );
    await client.query("DELETE FROM evidence_objects WHERE content_hash=$1", [
      claim.sha256,
    ]);
    assert.deepEqual(
      (await review([claim, unresolved], true)).map((r) => r.action),
      ["inserted", "inserted"],
    );
    assert.deepEqual(
      (await review([claim, unresolved], true)).map((r) => r.action),
      ["existing", "existing"],
    );
    await assert.rejects(
      review([{ ...claim, startDate: "2027-07-28" }], true),
      /Conflicting review/,
    );
  } finally {
    await client.end();
  }
  const reports = join(root, "manual-refresh", "reports");
  const report = "2026-12-01T123456Z-abcd1234";
  const locationEvidence = {
    before: { venue: "Hall", basis: "calendar" },
    after: { venue: "Hall", basis: "feed" },
  };
  const legacyComparison = {
    state: "compared",
    unchanged: 2,
    added: [],
    absent: [],
    expired: [],
    changed: [
      { id: "basis", fields: { location: locationEvidence } },
      {
        id: "mixed",
        fields: {
          location: locationEvidence,
          title: { before: "Morning", after: "Evening" },
        },
      },
    ],
  };
  await mkdir(reports);
  await writeFile(
    join(reports, report + ".json"),
    JSON.stringify({
      sources: [
        {
          source: config.id,
          status: "complete",
          run: runId,
          count: 42,
          previous: legacyComparison,
        },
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
  async function visit(search, view, shown, { click, status = 200 } = {}) {
    requests = [];
    const dashboard = base + "/" + search;
    const capture = page.waitForResponse((r) =>
      new URL(r.url()).pathname.startsWith("/api/"),
    );
    if (click) await page.getByRole("link", { name: click }).click();
    else await page.goto(dashboard);
    assert.equal(page.url(), dashboard);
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
    assert.equal(response.status, status);
    assert.equal(rendered.view, view);
    assert.deepEqual(await response.json(), rendered);
    const shared = await fetch(new URL(rendered.dashboardUrl, base), {
      headers: { Accept: "application/json, text/plain, */*" },
    });
    assert.equal(shared.url, apiUrl);
    assert.deepEqual(await shared.json(), rendered);
    return rendered;
  }
  await visit("?tab=venues", "venues", "Venue map");
  await visit(
    "?tab=venues&venue=gatech-couch-building",
    "venue",
    "Upcoming events",
  );
  const queue = await visit(
    "?tab=venue-review&source=url-002",
    "venue-review",
    "Venue review",
  );
  assert.equal(queue.rows[0].occurrences, 42);
  const events = await visit("", "events", "Title contains");
  const id = events.rows[0].id;
  assert.equal(events.rows.length, 40);
  assert(events.sources.some((s) => s.id === config.id));
  const next = new URL(events.pagination.next, base);
  const nextPage = await visit(next.search, "events", "Back to newest", {
    click: "Next 40 →",
  });
  assert.equal(nextPage.rows.length, 2);
  assert(
    !nextPage.rows.some((r) => events.rows.some((first) => first.id === r.id)),
  );
  await visit("?tab=events&event=" + id, "event", "Observation history");
  const olderHistory = await visit(
    "?tab=events&event=" + id + "&offset=40",
    "event",
    "← Previous",
  );
  const previous = new URL(olderHistory.pagination.previous, base);
  assert.equal(previous.searchParams.get("event"), id);
  assert.equal(previous.searchParams.get("offset"), "0");
  const history = await visit(previous.search, "event", "Observation history", {
    click: "← Previous",
  });
  assert.equal(history.history.rows.length, 1);
  await visit(
    "?tab=events&source=url-002&q=Private&recent=1",
    "source",
    "New · 24h",
  );
  const recent = await visit("?tab=runs", "collections", "fixture_stop");
  assert.equal(recent.filters.all, true);
  assert.equal(recent.pilot.pendingDelivery, null);
  assert.equal(
    (await visit("?tab=runs&all=0", "collections", "fixture_stop")).filters.all,
    false,
  );
  const collected = await visit(
    "?tab=runs&run=" + runId,
    "collection",
    "Page failures and extraction issues",
  );
  await page.getByText(/^Page 1 · listing · done/).click();
  await page.getByText("fixture_issue", { exact: true }).waitFor();
  assert.equal(Number(collected.run.saved_listings), 42);
  assert.deepEqual(
    collected.review.map((r) => r.issues),
    [["source_conflict"]],
  );
  assert.ok(collected.review[0].event_id);
  assert.equal(collected.pages.rows[0].exclusions[0].reason, "out_of_scope");
  const reviews = collected.pages.rows[0].organizer_reviews;
  assert.equal(reviews.length, 2);
  assert.equal(
    reviews.find((r) => r.source_item_id === "fair-A").reviewed_start,
    "2027-07-27",
  );
  assert.equal(
    reviews.find((r) => r.source_item_id === "fair-B").reviewed_start,
    null,
  );
  await page.getByText("2027-07-27 – 2027-07-30", { exact: true }).waitFor();
  assert.deepEqual(collected.pages.rows[1].exclusions, {
    privatePlaceholders: 3,
  });
  const newCapture = "fresh page without rejections";
  const newHash = createHash("sha256").update(newCapture).digest("hex");
  const followupPage = "<h1>Fair schedule</h1><p>September 1–10, 2027</p>";
  const followup = {
    ...unresolved,
    file: "organizer-followup.html",
    sha256: createHash("sha256").update(followupPage).digest("hex"),
    observedAt: "2026-12-02T18:00:00Z",
    excerpt: "September 1–10, 2027",
    basis: "The updated organizer page explicitly dates the 2027 edition.",
    startDate: "2027-09-01",
    endDate: "2027-09-10",
  };
  await writeFile(join(root, followup.file), followupPage);
  const resumed = new pg.Client(clientConfig(url));
  await resumed.connect();
  try {
    await resumed.query(
      "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES($1,$2,$3)",
      [newHash, Buffer.byteLength(newCapture), gzipSync(newCapture)],
    );
    await resumed.query(
      "UPDATE run_pages SET content_hash=$2,result='{}' WHERE run_id=$1 AND page_id=1",
      [runId, newHash],
    );
    const retry = { runId, directory: root, entries: [claim] };
    assert.equal(
      (await importDateReviews(resumed, retry))[0].action,
      "existing",
    );
    assert.equal(
      (await importDateReviews(resumed, { ...retry, apply: true }))[0].action,
      "existing",
    );
    await assert.rejects(
      importDateReviews(resumed, {
        ...retry,
        entries: [{ ...claim, startDate: "2027-07-28" }],
      }),
      /Conflicting review/,
    );
    const recheck = { ...retry, entries: [followup] };
    assert.equal(
      (await importDateReviews(resumed, recheck))[0].action,
      "would_insert",
    );
    assert.equal(
      (await importDateReviews(resumed, { ...recheck, apply: true }))[0].action,
      "inserted",
    );
  } finally {
    await resumed.end();
  }
  const updated = await visit(
    "?tab=runs&run=" + runId,
    "collection",
    "Page failures and extraction issues",
  );
  assert.equal(updated.pages.rows[0].content_hash, newHash);
  const [latest, ...historical] = updated.pages.rows[0].organizer_reviews;
  assert.deepEqual(historical, reviews);
  assert.equal(latest.source_item_id, unresolved.sourceItemId);
  assert.equal(latest.source_hash, reviews[0].source_hash);
  assert.equal(latest.organizer_hash, followup.sha256);
  assert.equal(latest.reviewed_start, followup.startDate);
  await page.getByText(/^Page 1 · listing · done/).click();
  await page
    .getByText("Original publisher capture", { exact: true })
    .first()
    .waitFor();
  await page.getByText("2027-07-27 – 2027-07-30", { exact: true }).waitFor();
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
    "Page failures and extraction issues",
  );
  assert.match(localRun.pages.rows[0].replay, /--config-mode frozen$/);
  assert.deepEqual(localRun.pages.rows[1].exclusions, {
    privatePlaceholders: 3,
  });
  await visit("?tab=previews", "previews", "42 verified records");
  const preview = await visit(
    "?tab=previews&report=" + report,
    "preview",
    "Inspect preview run",
  );
  const upgraded = preview.report.sources[0].previous;
  assert.equal(upgraded.unchanged, 3);
  assert.equal(upgraded.provenance_only[0].id, "basis");
  assert.deepEqual(
    upgraded.changed.map((r) => r.id),
    ["mixed"],
  );
  assert.deepEqual(upgraded.changed[0].fields["location.basis"], {
    before: "calendar",
    after: "feed",
  });
  await page
    .getByText("Previous manual run · compared", { exact: true })
    .click();
  await page
    .getByText("1 with location evidence changes only", { exact: true })
    .waitFor();
  for (const [path, status] of [
    ["event", 400],
    ["collection?run=invalid", 400],
    ["local-run?run=x", 400],
    ["preview?report=missing", 400],
    ["preview?report=2026-12-01T234556Z-abcd1234", 404],
    ["nonesuch", 404],
  ]) {
    assert.equal(
      (await fetch(base + "/api/pages/" + path)).status,
      status,
      path,
    );
  }

  const brokenJournal = join(root, "unreadable");
  await mkdir(brokenJournal);
  await writeFile(join(brokenJournal, "journal.sqlite"), "not a SQLite file");
  const journalKey = createHash("sha256")
    .update("unreadable")
    .digest("hex")
    .slice(0, 24);
  const partialJournal = await visit(
    "?tab=local&journal=" + journalKey,
    "journal",
    "Journal runs unavailable. Retry",
    { status: 503 },
  );
  assert(Array.isArray(partialJournal.failures));
  await page.getByText("Recorded delivery failures", { exact: true }).waitFor();
  await page.getByLabel("Inspect a local journal").waitFor();

  const brokenReport = "2026-12-01T234556Z-abcd1234";
  await writeFile(join(reports, brokenReport + ".json"), "{");
  const partialPreview = await visit(
    "?tab=previews",
    "previews",
    "Saved preview unavailable. Retry",
    { status: 503 },
  );
  assert.deepEqual(partialPreview.reports, [brokenReport, report]);
  await page.getByLabel("Saved preview").selectOption(report);
  await page.getByRole("button", { name: "Apply" }).click();
  await page.getByText("42 verified records", { exact: true }).waitFor();

  // Verify pilot alert rendering (no [object Object], severity styling, no duplicate
  // hold line, clears on recovery, and returns on a later failure).
  const pilotDir = join(root, "local-ingestion");
  const pilotJournalDir = join(pilotDir, "journal");
  await mkdir(pilotJournalDir, { recursive: true });
  const pilotJournal = new Journal(join(pilotJournalDir, "journal.sqlite"));
  try {
    pilotJournal.register([
      { ...config, id: "url-054", intervalHours: 12 },
    ]);
    pilotJournal.configure("url-054", true);
    const failRun = pilotJournal.enqueue("url-054", { asOf: "2026-12-08" });
    const claimed = pilotJournal.claim("worker", 60000, failRun.runId);
    pilotJournal.finish(failRun.runId, claimed.token, "repair_needed", {
      stopReason: "source_quality_failed",
      error: { code: "source_quality_failed", message: "below floor" },
    });
  } finally {
    pilotJournal.close();
  }
  const staleTime = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
  await writeFile(
    join(pilotDir, "latest.json"),
    JSON.stringify({
      started: staleTime,
      finished: staleTime,
      workerExit: 1,
      enqueued: 0,
    }),
  );
  await visit("?tab=runs", "collections", "Local ingestion pilot");
  const alertTexts = await page.locator("#output p.notice").allTextContents();
  assert.equal(alertTexts.length, 3);
  for (const text of alertTexts) {
    assert.ok(!text.includes("[object Object]"), text);
    assert.ok(text.startsWith("Pilot alert: "), text);
  }
  assert.equal(await page.locator("#output p.notice.error").count(), 2);
  assert.equal(await page.locator("#output p.notice:not(.error)").count(), 1);
  // The held source is rendered once in alerts, not duplicated below pairs().
  assert.equal(
    await page.locator("#output p", { hasText: "url-054 · repair_needed" }).count(),
    1,
  );

  // Recovery clears all pilot alerts.
  const recoverJournal = new Journal(join(pilotJournalDir, "journal.sqlite"));
  try {
    recoverJournal.db
      .prepare("UPDATE repair_jobs SET status='closed' WHERE collection_id='url-054'")
      .run();
    recoverJournal.db
      .prepare("UPDATE collections SET health='healthy' WHERE id='url-054'")
      .run();
  } finally {
    recoverJournal.close();
  }
  const freshTime = new Date().toISOString();
  await writeFile(
    join(pilotDir, "latest.json"),
    JSON.stringify({
      started: freshTime,
      finished: freshTime,
      workerExit: 0,
      enqueued: 0,
    }),
  );
  const recovered = await visit("?tab=runs", "collections", "Local ingestion pilot");
  assert.equal(recovered.pilot.alerts.length, 0);
  assert.equal(await page.locator("#output p.notice").count(), 0);

  // A subsequent failure brings the alert back.
  await writeFile(
    join(pilotDir, "latest.json"),
    JSON.stringify({
      started: freshTime,
      finished: freshTime,
      workerExit: 2,
      enqueued: 0,
    }),
  );
  const failedAgain = await visit("?tab=runs", "collections", "Local ingestion pilot");
  assert.deepEqual(
    failedAgain.pilot.alerts.map((a) => a.kind),
    ["worker_failed"],
  );
  assert.equal(await page.locator("#output p.notice.error").count(), 1);
  assert.match(
    await page.locator("#output p.notice.error").first().textContent(),
    /^Pilot alert: Pilot worker exited with code 2/,
  );
});
