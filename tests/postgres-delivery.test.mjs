import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  readFile,
  rm,
  cp,
  mkdir,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { mergeDetail } from "../src/event-fields.mjs";
import { Journal } from "../src/storage/journal.mjs";
import { Outbox, targetId } from "../src/storage/outbox.mjs";
import {
  connect,
  migrate,
  snapshotRun,
  deliverSnapshot,
  eventsDatabaseUrl,
  clientConfig,
  MIGRATIONS_DIR,
} from "../src/storage/postgres.mjs";
import { queryResearch } from "../src/research/data.mjs";
import { reviewPlaces } from "../src/research/venues.mjs";
import { deliver } from "../src/delivery.mjs";
import { disposableDatabase } from "./helpers/postgres.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const config = {
  id: "url-901",
  url: "https://example.test/events",
  rateKey: "example.test",
  entrypoints: ["https://example.test/events"],
};
const record = (id, extra = {}) => ({
  schemaVersion: 3,
  collectionId: "url-901",
  sourceRecordId: id,
  title: `Event ${id}`,
  url: `https://example.test/e/${id}`,
  startDate: "2026-12-01",
  endDate: "not-a-date",
  startLocal: "2026-12-01T19:00:00",
  timeZone: "America/New_York",
  marketCity: "Boston",
  ...extra,
});

// A real file journal with one finished run, captured evidence, a detail
// enrichment and a same-day expansion.
async function journalRoot(
  t,
  {
    status = "complete",
    records = ["a", "b", "c"],
    venueEvidence = false,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "events-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const j = new Journal(join(root, "journal.sqlite"));
  j.register([config]);
  const q = j.enqueue(config.id, { asOf: "2026-11-04", buildId: "test-build" });
  const r = j.claim("test", 60000, q.runId);
  const listing = j.nextPage(q.runId, r.token);
  const html = "<html>listing é</html>",
    listingPath = join(root, "page-1.html");
  const listingUrl = "https://example.test/final-listing";
  const detailUrl = "https://example.test/final-detail";
  const site = (label) => ({ label, role: "site", attendance: "physical" });
  const listingRecord = (id) =>
    record(
      id,
      venueEvidence
        ? {
            warnings: [],
            placeClaims: [site("Listing " + id)],
            evidence: {
              url: listingUrl,
              contentHash: sha(html),
            },
          }
        : {},
    );
  await writeFile(listingPath, html);
  j.commitPage(
    r.id,
    r.token,
    listing,
    {
      ...(venueEvidence ? { acquisition: { url: listingUrl } } : {}),
      records: records.map(listingRecord),
      nextRequests: [
        {
          url: "https://example.test/e/a",
          kind: "detail",
          depth: 1,
          meta: { enrichRecordIds: venueEvidence ? ["a", "c", "d"] : ["a"] },
        },
        {
          url: "https://example.test/e/b",
          kind: "detail",
          depth: 1,
          meta: { enrichRecordIds: ["b"] },
        },
      ],
      issues: [],
      terminal: true,
    },
    { path: listingPath, hash: sha(html) },
  );
  for (const key of ["a", "b"]) {
    const page = j.nextPage(q.runId, r.token),
      body = `<html>detail ${key}</html>`,
      path = join(root, `page-${page.id}.html`);
    const enrichedVenue = (id, placeClaims, url = detailUrl) =>
      mergeDetail(
        listingRecord(id),
        record(id, {
          warnings: [],
          placeClaims,
          evidence: {
            url,
            contentHash: sha(body),
          },
        }),
      );
    await writeFile(path, body);
    j.commitPage(
      r.id,
      r.token,
      page,
      {
        ...(venueEvidence && key === "a"
          ? { acquisition: { url: detailUrl } }
          : {}),
        records: [],
        nextRequests: [],
        issues: [],
        ...(key === "a"
          ? {
              enrichments: venueEvidence
                ? [
                    enrichedVenue("a", [
                      { role: "site", attendance: "unknown" },
                    ]),
                    enrichedVenue("c", [site("Detail c")]),
                    enrichedVenue("d", [site("Detail d")], listingUrl),
                  ]
                : [record("a", { location: { venue: "Hall" } })],
            }
          : {
              expansions: [
                {
                  parentRecordId: "b",
                  records: [record("b|1"), record("b|2")],
                },
              ],
            }),
      },
      { path, hash: sha(body) },
    );
  }
  j.finish(r.id, r.token, status, { recordCount: records.length });
  j.close();
  return { root, runId: r.id };
}

const count = async (c, sql, params = []) =>
  Number((await c.query(sql, params)).rows[0].n);

async function withDb(t) {
  const url = await disposableDatabase(t);
  if (!url) {
    t.skip("PostgreSQL binaries (initdb) or EVENTS_TEST_PG_URL unavailable");
    return null;
  }
  return url;
}

test("migrations apply once, are serialized and reject edited history", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const c = await connect(url);
  t.after(() => c.end());
  const first = await migrate(c);
  assert.deepEqual(first.applied, [
    "001_source_observations.sql",
    "002_error_captures_latest_runs.sql",
    "003_current_run_tiebreak.sql",
    "004_collection_latest_tiebreak.sql",
    "005_reviewed_city_catalogue.sql",
    "006_copley_holiday_sessions.sql",
    "007_private_catalogue_policy.sql",
    "008_research_events.sql",
    "009_organizer_date_reviews.sql",
    "010_read_organizer_date_reviews.sql",
    "011_venue_resolution.sql",
    "012_venue_claim_provenance.sql",
    "013_shared_address_context.sql",
    "014_tec_replay_and_street_variants.sql",
    "015_inherited_replay_claims.sql",
    "016_refresh_inherited_replay_runs.sql",
  ]);
  assert.deepEqual((await migrate(c)).applied, []);
  const dir = await mkdtemp(join(tmpdir(), "events-migrations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
  await writeFile(join(dir, "001_source_observations.sql"), "-- edited\n", {
    flag: "a",
  });
  await assert.rejects(migrate(c, { dir }), /was modified/);
});

test("venue provenance follows inherited or replaced place claims through migration and delivery retry", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const c = await connect(url);
  t.after(() => c.end());
  const oldMigrations = await mkdtemp(
    join(tmpdir(), "events-old-venue-provenance-"),
  );
  t.after(() => rm(oldMigrations, { recursive: true, force: true }));
  await cp(MIGRATIONS_DIR, oldMigrations, { recursive: true });
  const migration = "012_venue_claim_provenance.sql";
  await rm(join(oldMigrations, migration));
  await rm(join(oldMigrations, "013_shared_address_context.sql"));
  await rm(join(oldMigrations, "014_tec_replay_and_street_variants.sql"));
  await rm(join(oldMigrations, "015_inherited_replay_claims.sql"));
  await rm(join(oldMigrations, "016_refresh_inherited_replay_runs.sql"));
  await migrate(c, { dir: oldMigrations });
  const { root, runId } = await journalRoot(t, {
    records: ["a", "b", "c", "d"],
    venueEvidence: true,
  });
  const j = new Journal(join(root, "journal.sqlite"));
  t.after(() => j.close());
  const snapshot = snapshotRun(j, runId);
  const receipt = await deliverSnapshot(c, snapshot);
  const assignments = async () =>
    (
      await c.query(
        `SELECT id,record_key,claim->>'label' AS label,capture_hash,outcome,retired_at
     FROM venue_assignments WHERE run_id=$1 AND projection='enriched' ORDER BY id`,
        [runId],
      )
    ).rows;
  const listing = sha("<html>listing é</html>"),
    detail = sha("<html>detail a</html>");
  const before = await assignments();
  assert.equal(before.length, 3);
  assert(
    before.every((a) => a.capture_hash === detail && a.retired_at === null),
  );
  assert.deepEqual((await migrate(c)).applied, [
    migration,
    "013_shared_address_context.sql",
    "014_tec_replay_and_street_variants.sql",
    "015_inherited_replay_claims.sql",
    "016_refresh_inherited_replay_runs.sql",
  ]);
  const after = await assignments();
  const inheritedOld = after.find((a) => a.id === before[0].id);
  const inherited = after.find((a) => a.record_key === "a" && !a.retired_at);
  assert.equal(inherited.label, "Listing a");
  assert.equal(inherited.capture_hash, listing);
  assert(inheritedOld.retired_at);
  assert.deepEqual(
    after.find((a) => a.record_key === "c"),
    before[1],
  );
  assert.equal(after.find((a) => a.record_key === "c").label, "Detail c");
  const contradicted = after.find((a) => a.record_key === "d" && !a.retired_at);
  assert.equal(contradicted.outcome, "missing_evidence");
  assert.equal(contradicted.capture_hash, null);
  const queue = await reviewPlaces(c, new URLSearchParams({ run: runId }));
  assert.equal(
    queue.rows.find((a) => a.record_key === "a").capture_url,
    "https://example.test/final-listing",
  );
  assert.equal(
    queue.rows.find((a) => a.record_key === "c").capture_url,
    "https://example.test/final-detail",
  );
  assert.equal(queue.rows.find((a) => a.record_key === "d").capture_url, null);
  const retry = await deliverSnapshot(c, snapshot);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.receiptId, receipt.receiptId);
  assert.deepEqual(await assignments(), after);
});

test("a complete run is delivered once with counts, evidence and projections intact", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t);
  const journalBytes = await readFile(join(root, "journal.sqlite"));
  const report = await deliver({ url, roots: [root], applyMigrations: true });
  assert.equal(report.journals[0].delivered, 1);
  assert.deepEqual(report.migrations.applied, [
    "001_source_observations.sql",
    "002_error_captures_latest_runs.sql",
    "003_current_run_tiebreak.sql",
    "004_collection_latest_tiebreak.sql",
    "005_reviewed_city_catalogue.sql",
    "006_copley_holiday_sessions.sql",
    "007_private_catalogue_policy.sql",
    "008_research_events.sql",
    "009_organizer_date_reviews.sql",
    "010_read_organizer_date_reviews.sql",
    "011_venue_resolution.sql",
    "012_venue_claim_provenance.sql",
    "013_shared_address_context.sql",
    "014_tec_replay_and_street_variants.sql",
    "015_inherited_replay_claims.sql",
    "016_refresh_inherited_replay_runs.sql",
  ]);
  assert.deepEqual(
    await readFile(join(root, "journal.sqlite")),
    journalBytes,
    "journal not written",
  );
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM source_observations WHERE run_id=$1",
      [runId],
    ),
    3,
  );
  assert.equal(
    await count(c, "SELECT count(*) n FROM observation_enrichments"),
    1,
  );
  assert.equal(
    await count(c, "SELECT count(*) n FROM observation_expansions"),
    2,
  );
  const row = (
    await c.query(
      "SELECT start_date::text, end_date, title FROM source_observations WHERE record_key='a'",
    )
  ).rows[0];
  assert.deepEqual(
    row,
    { start_date: "2026-12-01", end_date: null, title: "Event a" },
    "invalid dates stay null",
  );
  // Same projection as the journal: b is replaced by its two sessions, a is enriched.
  const projected = (
    await c.query(
      "SELECT record_key, projection, payload->'location'->>'venue' venue FROM current_source_records ORDER BY record_key",
    )
  ).rows;
  const local = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => local.close());
  assert.deepEqual(
    projected.map((r) => r.record_key),
    local
      .records(runId)
      .map((r) => r.sourceRecordId)
      .sort(),
  );
  assert.deepEqual(
    projected.map((r) => r.projection),
    ["enriched", "expansion", "expansion", "listing"],
  );
  assert.equal(projected[0].venue, "Hall");
  const indexed = (
    await c.query(
      "SELECT record_key,venue,first_ingested_at FROM research_events ORDER BY record_key",
    )
  ).rows;
  assert.deepEqual(
    indexed.map((row) => row.record_key),
    projected.map((row) => row.record_key),
  );
  assert.equal(indexed[0].venue, "Hall");
  await c.query("SELECT index_research_run($1)", [runId]);
  assert.deepEqual(
    (
      await c.query(
        "SELECT record_key,venue,first_ingested_at FROM research_events ORDER BY record_key",
      )
    ).rows,
    indexed,
  );
  // Evidence bytes are retrievable and hash to the recorded capture identity.
  const ev = (
    await c.query("SELECT content_hash, content_gzip FROM evidence_objects")
  ).rows;
  assert.equal(ev.length, 3);
  for (const e of ev)
    assert.equal(sha(gunzipSync(e.content_gzip)), e.content_hash);
  assert.equal(await count(c, "SELECT count(*) n FROM import_receipts"), 1);

  // Second pass: the database already holds the receipt.
  const again = await deliver({ url, roots: [root] });
  assert.equal(again.journals[0].skipped, 1);
  // Crash after the database commit but before the local receipt: the
  // database receipt still governs, and a direct replay is a duplicate.
  await rm(join(root, "delivery.sqlite"));
  const replay = await deliver({ url, roots: [root] });
  assert.equal(replay.journals[0].skipped, 1);
  const j = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => j.close());
  const dup = await deliverSnapshot(c, snapshotRun(j, runId));
  assert.equal(dup.duplicate, true);
  assert.equal(dup.receiptId, report.journals[0].runs[0].receiptId);
  assert.equal(await count(c, "SELECT count(*) n FROM source_observations"), 3);
  assert.equal(await count(c, "SELECT count(*) n FROM import_receipts"), 1);
  // A restore that lost the receipt is redelivered despite the local outbox.
  await c.query("DELETE FROM import_receipts");
  const restored = await deliver({ url, roots: [root] });
  assert.equal(restored.journals[0].delivered, 1);
  assert.equal(restored.journals[0].missingRemote, 1);
  assert.equal(await count(c, "SELECT count(*) n FROM source_observations"), 3);
});

test("an interrupted delivery rolls back completely and a retry succeeds", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t);
  const c = await connect(url);
  t.after(() => c.end());
  await migrate(c);
  const j = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => j.close());
  const snap = snapshotRun(j, runId);
  // Fail on the final receipt insert, after every data table was written.
  const failing = {
    query: (sql, params) =>
      /INSERT INTO import_receipts/.test(sql)
        ? Promise.reject(
            Object.assign(new Error("simulated interruption"), {
              code: "test",
            }),
          )
        : c.query(sql, params),
  };
  await assert.rejects(
    deliverSnapshot(failing, snap),
    /simulated interruption/,
  );
  for (const table of [
    "extraction_runs",
    "run_pages",
    "source_observations",
    "evidence_objects",
    "import_receipts",
  ])
    assert.equal(await count(c, `SELECT count(*) n FROM ${table}`), 0, table);
  const ok = await deliverSnapshot(c, snap);
  assert.equal(ok.duplicate, false);
  assert.equal(await count(c, "SELECT count(*) n FROM source_observations"), 3);
});

test("a database outage records a safe outbox preflight error and preserves the journal for retry", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root } = await journalRoot(t);
  const blocked = await journalRoot(t);
  await mkdir(join(blocked.root, "delivery.sqlite"));
  const before = await readFile(join(root, "journal.sqlite"));
  const down = "postgres://nobody:secret@127.0.0.1:9/none?sslmode=disable";
  await assert.rejects(
    deliver({ url: down, roots: [blocked.root, root] }),
    (e) => {
      assert.equal(e.code, "ECONNREFUSED");
      assert.match(e.report.journals[0].error, /could not record.*outbox/);
      return true;
    },
  );
  assert.deepEqual(await readFile(join(root, "journal.sqlite")), before);
  const box = new DatabaseSync(join(root, "delivery.sqlite"), {
    readOnly: true,
  });
  const preflight = box.prepare("SELECT * FROM delivery_preflight").get();
  box.close();
  assert.match(preflight.error, /ECONNREFUSED/);
  assert.doesNotMatch(preflight.error, /secret|nobody/);
  assert.equal(preflight.recovered_at, null);
  const badRole = new URL(url);
  badRole.username = "events_missing_role";
  await assert.rejects(deliver({ url: badRole.href, roots: [root] }));
  const later = await deliver({ url, roots: [root], applyMigrations: true });
  assert.equal(later.journals[0].delivered, 1);
  const repaired = new DatabaseSync(join(root, "delivery.sqlite"), {
    readOnly: true,
  });
  t.after(() => repaired.close());
  assert.equal(
    repaired
      .prepare(
        "SELECT recovered_at IS NOT NULL AS recovered FROM delivery_preflight WHERE target=?",
      )
      .get(targetId(url)).recovered,
    1,
  );
});

test("a resumed run gets a new receipt; changed payloads for a delivered key are rejected", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t, { status: "partial" });
  await deliver({ url, roots: [root], applyMigrations: true });
  const box = new Outbox(join(root, "delivery.sqlite"));
  t.after(() => box.close());
  const target = targetId(url);
  box.record(target, runId, sha("previous delivery format"), {
    error: "earlier delivery failed",
  });
  // Simulate a resumed run that appended one observation and finished complete.
  const db = new DatabaseSync(join(root, "journal.sqlite"));
  db.prepare(
    "INSERT INTO observations(run_id,record_key,payload,page_id) VALUES(?,?,?,1)",
  ).run(runId, "d", JSON.stringify(record("d")));
  db.prepare(
    "UPDATE runs SET status='complete', updated=updated+1000 WHERE id=?",
  ).run(runId);
  db.close();
  const resumedDb = new DatabaseSync(join(root, "journal.sqlite"));
  resumedDb
    .prepare(
      "UPDATE runs SET options=json_set(options,'$.maxPages',400) WHERE id=?",
    )
    .run(runId);
  resumedDb.close();
  const resumed = await deliver({ url, roots: [root] });
  assert.equal(resumed.journals[0].delivered, 1);
  assert.equal(
    box.db
      .prepare(
        "SELECT json_extract(counts,'$.resolution.reason') AS reason FROM deliveries WHERE status='failed'",
      )
      .get().reason,
    "receipted",
  );
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(await count(c, "SELECT count(*) n FROM source_observations"), 4);
  assert.equal(await count(c, "SELECT count(*) n FROM import_receipts"), 2);
  const live = (await c.query("SELECT status, options FROM extraction_runs"))
    .rows[0];
  assert.equal(live.status, "complete");
  assert.equal(live.options.maxPages, 400, "resumed budget is recorded");
  assert.equal(
    await count(c, "SELECT count(*) n FROM current_complete_runs"),
    1,
  );
  // Tampering with an append-only observation is a conflict, not an overwrite.
  const tamper = new DatabaseSync(join(root, "journal.sqlite"));
  tamper
    .prepare(
      "UPDATE observations SET payload=? WHERE run_id=? AND record_key='a'",
    )
    .run(JSON.stringify(record("a", { title: "Changed" })), runId);
  tamper.prepare("UPDATE runs SET updated=updated+1000 WHERE id=?").run(runId);
  tamper.close();
  const conflict = await deliver({ url, roots: [root] });
  assert.equal(conflict.journals[0].failed, 1);
  assert.match(conflict.journals[0].runs[0].error, /payload_conflict/);
  assert.equal(
    (
      await c.query(
        "SELECT title FROM source_observations WHERE record_key='a'",
      )
    ).rows[0].title,
    "Event a",
  );
});

test("resumed listings keep their first ingestion across projection changes and backfill", async (t) => {
  const urls = [await withDb(t), await withDb(t)];
  if (urls.some((url) => !url)) return;
  const [live, backfill] = await Promise.all(urls.map(connect));
  t.after(() => Promise.all([live.end(), backfill.end()]));
  const priorMigrations = await mkdtemp(join(tmpdir(), "events-pre-research-"));
  t.after(() => rm(priorMigrations, { recursive: true, force: true }));
  await cp(MIGRATIONS_DIR, priorMigrations, {
    recursive: true,
    filter: (path) =>
      !/^\d{3}_/.test(basename(path)) || basename(path) < "008_",
  });
  await Promise.all([
    migrate(live),
    migrate(backfill, { dir: priorMigrations }),
  ]);
  const root = await mkdtemp(join(tmpdir(), "events-research-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 1);
  const j = new Journal(join(root, "journal.sqlite"), () => now);
  t.after(() => j.close());
  j.register([config]);
  const body = "<html>fixture</html>",
    path = join(root, "page.html");
  await writeFile(path, body);
  function commit(run, parsed) {
    j.commitPage(run.id, run.token, j.nextPage(run.id, run.token), parsed, {
      path,
      hash: sha(body),
    });
  }
  function start() {
    const { runId } = j.enqueue(config.id, { asOf: "2026-11-04" });
    return j.claim("test", 60000, runId);
  }
  async function send(id) {
    const snap = snapshotRun(j, id);
    return Promise.all([live, backfill].map((db) => deliverSnapshot(db, snap)));
  }
  const resumed = start();
  commit(resumed, {
    records: ["sole", "shared"].map((key) =>
      record(key, { title: "Unexpanded " + key }),
    ),
    nextRequests: [
      {
        url: "https://example.test/detail",
        kind: "detail",
        depth: 1,
        meta: { enrichRecordIds: ["sole", "shared"] },
      },
    ],
    issues: [],
  });
  j.finish(resumed.id, resumed.token, "partial", {});
  await send(resumed.id);
  // Model an originally delivered listing outside the rolling new-event window.
  for (const db of [live, backfill]) {
    await db.query(
      "UPDATE source_observations SET inserted_at=now()-interval '30 days'",
    );
    await db.query(`UPDATE import_receipts i SET delivered_at=
      (SELECT min(inserted_at) FROM source_observations o WHERE o.run_id=i.run_id)`);
  }
  await live.query(`UPDATE research_events e SET first_ingested_at=
    (SELECT delivered_at FROM import_receipts i WHERE i.run_id=e.run_id)`);
  const originalShared = (
    await live.query("SELECT id FROM research_events WHERE record_key='shared'")
  ).rows[0].id;

  now -= 1000;
  const other = start();
  commit(other, {
    records: [
      record("shared", { title: "Other listing" }),
      record("already-expanded"),
    ],
    nextRequests: [
      {
        url: "https://example.test/other-detail",
        kind: "detail",
        depth: 1,
        meta: { enrichRecordIds: ["already-expanded"] },
      },
    ],
    issues: [],
  });
  commit(other, {
    records: [],
    expansions: [
      {
        parentRecordId: "already-expanded",
        records: [record("other-1"), record("other-2")],
      },
    ],
    nextRequests: [],
    issues: [],
  });
  j.finish(other.id, other.token, "partial", {});
  await send(other.id);
  assert.equal(
    (
      await live.query("SELECT run_id FROM research_events WHERE id=$1", [
        originalShared,
      ])
    ).rows[0].run_id,
    resumed.id,
  );

  now += 2000;
  j.resume(resumed.id);
  const claim = j.claim("test", 60000, resumed.id);
  commit(claim, {
    records: [],
    expansions: [
      { parentRecordId: "sole", records: [record("sole-1"), record("sole-2")] },
      {
        parentRecordId: "shared",
        records: [record("shared-1"), record("shared-2")],
      },
    ],
    nextRequests: [],
    issues: [],
  });
  j.finish(claim.id, claim.token, "complete", {});
  await send(resumed.id);
  assert.deepEqual(
    (
      await live.query(
        "SELECT listing_key FROM research_replaced_listings ORDER BY listing_key",
      )
    ).rows.map((row) => row.listing_key),
    ["shared", "sole"],
  );
  assert.equal(
    await count(
      live,
      "SELECT count(*) n FROM research_events WHERE record_key IN ('sole','already-expanded')",
    ),
    0,
  );

  now += 1000;
  const returned = start();
  commit(returned, {
    records: [record("sole"), record("already-expanded")],
    nextRequests: [],
    issues: [],
  });
  j.finish(returned.id, returned.token, "partial", {});
  await send(returned.id);
  assert.ok((await send(returned.id)).every(({ duplicate }) => duplicate));
  await migrate(backfill);

  for (const db of [live, backfill]) {
    const rows = (
      await db.query(
        `SELECT e.id,e.record_key,e.title,e.run_id,
        e.first_ingested_at = CASE WHEN e.record_key IN ('shared','sole') THEN
          (SELECT inserted_at FROM source_observations WHERE run_id=$1 AND record_key=e.record_key)
          ELSE coalesce(x.inserted_at,o.inserted_at) END AS correct_timestamp
        FROM research_events e JOIN source_observations o ON (e.run_id,e.listing_key)=(o.run_id,o.record_key)
        LEFT JOIN observation_expansions x ON (e.run_id,e.listing_key,e.record_key)=(x.run_id,x.parent_key,x.record_key)
        ORDER BY e.record_key`,
        [resumed.id],
      )
    ).rows;
    assert.deepEqual(
      rows.map(({ id, ...row }) => row),
      [
        {
          record_key: "already-expanded",
          title: "Event already-expanded",
          run_id: returned.id,
          correct_timestamp: true,
        },
        ...["other-1", "other-2"].map((key) => ({
          record_key: key,
          title: `Event ${key}`,
          run_id: other.id,
          correct_timestamp: true,
        })),
        {
          record_key: "shared",
          title: "Other listing",
          run_id: other.id,
          correct_timestamp: true,
        },
        ...["shared-1", "shared-2"].map((key) => ({
          record_key: key,
          title: `Event ${key}`,
          run_id: resumed.id,
          correct_timestamp: true,
        })),
        {
          record_key: "sole",
          title: "Event sole",
          run_id: returned.id,
          correct_timestamp: true,
        },
        ...["sole-1", "sole-2"].map((key) => ({
          record_key: key,
          title: `Event ${key}`,
          run_id: resumed.id,
          correct_timestamp: true,
        })),
      ],
    );
    const shared = rows.find((row) => row.record_key === "shared");
    if (db === live) assert.equal(shared.id, originalShared);
    const detail = await queryResearch(
      db,
      `events/${shared.id}`,
      new URLSearchParams(),
    );
    assert.deepEqual(
      detail.history.rows.map(({ id }) => id),
      [other.id],
    );
    const recent = await queryResearch(
      db,
      "events",
      new URLSearchParams({ recent: "1" }),
    );
    assert.ok(
      recent.rows.some(({ title }) => title === "Event already-expanded"),
    );
    assert.ok(
      !recent.rows.some(
        ({ id }) =>
          id === shared.id ||
          id === rows.find(({ record_key }) => record_key === "sole").id,
      ),
    );
  }
});

test("legacy journals without enrichment tables and non-terminal runs", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t);
  const db = new DatabaseSync(join(root, "journal.sqlite"));
  db.exec(
    "PRAGMA foreign_keys=OFF; DROP TABLE record_expansions; DROP TABLE record_enrichments; PRAGMA user_version=1;",
  );
  db.close();
  const report = await deliver({ url, roots: [root], applyMigrations: true });
  assert.equal(report.journals[0].delivered, 1);
  assert.equal(report.journals[0].runs[0].counts.enrichments, 0);
  const j = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => j.close());
  const live = new DatabaseSync(join(root, "journal.sqlite"));
  live.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
  live.close();
  assert.throws(() => snapshotRun(j, runId), /not terminal/);
});

test("connection policy uses only DB_EVENTS_URL and TLS by default", () => {
  assert.throws(
    () => eventsDatabaseUrl({ env: { DATABASE_URL: "postgres://u:p@h/db" } }),
    /DB_EVENTS_URL is not set/,
  );
  assert.equal(
    eventsDatabaseUrl({
      env: {
        DB_EVENTS_URL: "postgres://u:p@h/db",
        DATABASE_URL: "postgres://x:y@z/w",
      },
    }),
    "postgres://u:p@h/db",
  );
  assert.throws(
    () => eventsDatabaseUrl({ env: { DB_EVENTS_URL: "mysql://u:p@h/db" } }),
    /postgres/,
  );
  assert.deepEqual(clientConfig("postgres://u:p@h:1/db?sslmode=require").ssl, {
    rejectUnauthorized: false,
  });
  assert.deepEqual(clientConfig("postgres://u:p@h:1/db").ssl, {
    rejectUnauthorized: false,
  });
  assert.equal(
    clientConfig("postgres://u:p@127.0.0.1:1/db?sslmode=disable").ssl,
    false,
  );
  assert.throws(
    () => clientConfig("postgres://u:p@db.example.net:5432/db?sslmode=disable"),
    /loopback/,
  );
  for (const mode of ["verify-ca", "prefer", "allow"])
    assert.throws(
      () => clientConfig(`postgres://u:p@h:1/db?sslmode=${mode}`),
      /Unsupported sslmode/,
    );
  assert.deepEqual(
    clientConfig("postgres://u:p@h:1/db?sslmode=verify-full").ssl,
    { rejectUnauthorized: true },
  );
  assert.ok(
    !clientConfig(
      "postgres://u:p@h:1/db?sslmode=require",
    ).connectionString.includes("sslmode"),
  );
});

test("failed-page captures are kept and evidence metadata is recorded only when it matches", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const root = await mkdtemp(join(tmpdir(), "events-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const j = new Journal(join(root, "journal.sqlite"));
  j.register([config]);
  const q = j.enqueue(config.id, { asOf: "2026-11-04" });
  const r = j.claim("test", 60000, q.runId);
  const page = j.nextPage(q.runId, r.token);
  const denied = "<html>403 denied</html>",
    path = join(root, "page-1.html");
  await writeFile(path, denied);
  const capture = { path, hash: sha(denied), kind: "html" };
  j.pageError(
    r.id,
    r.token,
    page.id,
    { code: "access_denied", capture },
    false,
    capture,
  );
  j.finish(
    r.id,
    r.token,
    "blocked_access",
    {},
    { code: "access_denied", capture },
  );
  j.close();
  await deliver({ url, roots: [root], applyMigrations: true });
  const c = await connect(url);
  t.after(() => c.end());
  const ev = (
    await c.query(
      "SELECT content_hash, byte_size, local_path, content_gzip FROM evidence_objects",
    )
  ).rows;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].content_hash, capture.hash);
  assert.equal(gunzipSync(ev[0].content_gzip).toString(), denied);
  assert.equal(
    (await c.query("SELECT error_capture_hash FROM run_pages")).rows[0]
      .error_capture_hash,
    capture.hash,
  );

  // A capture file altered after collection keeps only its recorded identity.
  const other = await journalRoot(t);
  await writeFile(join(other.root, "page-1.html"), "<html>altered</html>");
  const report = await deliver({ url, roots: [other.root], evidence: false });
  assert.equal(report.journals[0].runs[0].evidence.mismatched, 1);
  const listing = (
    await c.query(
      "SELECT e.byte_size, e.local_path, e.content_gzip FROM run_pages p JOIN evidence_objects e ON e.content_hash=p.content_hash WHERE p.run_id=$1 AND p.page_id=1",
      [other.runId],
    )
  ).rows[0];
  assert.deepEqual(listing, {
    byte_size: null,
    local_path: null,
    content_gzip: null,
  });
});

test("an older journal delivered later does not replace the latest collection revision", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const newer = await journalRoot(t);
  const older = await journalRoot(t);
  const db = new DatabaseSync(join(older.root, "journal.sqlite"));
  db.prepare(
    "UPDATE runs SET revision='old-revision', updated=updated-86400000, created=created-86400000",
  ).run();
  db.close();
  const c = await connect(url);
  t.after(() => c.end());
  await deliver({ url, roots: [newer.root], applyMigrations: true });
  const latest = (await c.query("SELECT latest_revision FROM collections"))
    .rows[0].latest_revision;
  // The older run needs its frozen revision; register it as the journal would.
  const fix = new DatabaseSync(join(older.root, "journal.sqlite"));
  fix.prepare("UPDATE collections SET revision='old-revision'").run();
  fix.close();
  const report = await deliver({ url, roots: [older.root] });
  assert.equal(report.journals[0].delivered, 1);
  assert.equal(
    (await c.query("SELECT latest_revision FROM collections")).rows[0]
      .latest_revision,
    latest,
  );
  assert.equal(
    await count(c, "SELECT count(*) n FROM collection_revisions"),
    2,
  );
});

test("a hash shared by several captures uses whichever copy still validates", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const root = await mkdtemp(join(tmpdir(), "events-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const j = new Journal(join(root, "journal.sqlite"));
  j.register([config]);
  const q = j.enqueue(config.id, { asOf: "2026-11-04" });
  const r = j.claim("test", 60000, q.runId);
  const body = "<html>same</html>";
  const listing = j.nextPage(q.runId, r.token);
  const first = join(root, "first.html"),
    second = join(root, "second.html");
  await writeFile(first, body);
  await writeFile(second, body);
  j.commitPage(
    r.id,
    r.token,
    listing,
    {
      records: [record("a")],
      nextRequests: [
        { url: "https://example.test/again", kind: "listing", depth: 0 },
      ],
      issues: [],
      terminal: true,
    },
    { path: first, hash: sha(body) },
  );
  const again = j.nextPage(q.runId, r.token);
  j.commitPage(
    r.id,
    r.token,
    again,
    { records: [], nextRequests: [], issues: [] },
    { path: second, hash: sha(body) },
  );
  j.finish(r.id, r.token, "complete", {});
  j.close();
  await writeFile(first, "<html>altered</html>");
  const report = await deliver({ url, roots: [root], applyMigrations: true });
  assert.equal(report.journals[0].runs[0].evidence.mismatched, 0);
  const c = await connect(url);
  t.after(() => c.end());
  const ev = (
    await c.query("SELECT local_path, content_gzip FROM evidence_objects")
  ).rows;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].local_path, second);
  assert.equal(gunzipSync(ev[0].content_gzip).toString(), body);
});

test("a delivery that fails verification commits nothing and stays pending", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t);
  const c = await connect(url);
  t.after(() => c.end());
  await migrate(c);
  const j = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => j.close());
  const snap = snapshotRun(j, runId);
  // Simulate a database that reports one observation fewer than delivered.
  const skewed = {
    query: async (sql, params) => {
      const res = await c.query(sql, params);
      return /SELECT count\(\*\) n FROM source_observations/.test(sql)
        ? { ...res, rows: [{ n: Number(res.rows[0].n) - 1 }] }
        : res;
    },
  };
  await assert.rejects(
    deliverSnapshot(skewed, snap),
    (e) => e.code === "verification_mismatch",
  );
  for (const table of [
    "import_receipts",
    "source_observations",
    "extraction_runs",
  ])
    assert.equal(await count(c, `SELECT count(*) n FROM ${table}`), 0, table);
  const report = await deliver({ url, roots: [root] });
  assert.equal(report.journals[0].delivered, 1);
});

test("metadata-only deliveries are backfilled with bytes; unreadable captures do not block delivery", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root } = await journalRoot(t);
  await deliver({ url, roots: [root], applyMigrations: true, evidence: false });
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM evidence_objects WHERE content_gzip IS NULL",
    ),
    3,
  );
  const later = await deliver({ url, roots: [root] });
  assert.equal(later.journals[0].skipped, 1);
  assert.equal(later.journals[0].evidenceBackfilled, 3);
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM evidence_objects WHERE content_gzip IS NULL",
    ),
    0,
  );
  assert.equal(await count(c, "SELECT count(*) n FROM import_receipts"), 1);

  // A capture path that became a directory is treated as unavailable.
  const other = await journalRoot(t);
  await rm(join(other.root, "page-1.html"));
  await mkdir(join(other.root, "page-1.html"));
  const report = await deliver({ url, roots: [other.root] });
  assert.equal(report.journals[0].delivered, 1);
  assert.equal(report.journals[0].runs[0].evidence.missing, 1);
});

test("a run resumed after listing is skipped as not terminal instead of torn", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root, runId } = await journalRoot(t);
  const db = new DatabaseSync(join(root, "journal.sqlite"));
  db.prepare("UPDATE runs SET status='queued' WHERE id=?").run(runId);
  db.close();
  const j = new Journal(join(root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  t.after(() => j.close());
  assert.throws(
    () => snapshotRun(j, runId),
    (e) => e.code === "not_terminal",
  );
  // The read transaction is closed again after a refused snapshot.
  assert.equal(j.db.prepare("SELECT count(*) n FROM runs").get().n, 1);
});

test("a later root holding the same run backfills bytes the first copy lacked", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const first = await journalRoot(t);
  const second = await mkdtemp(join(tmpdir(), "events-delivery-copy-"));
  t.after(() => rm(second, { recursive: true, force: true }));
  await cp(first.root, second, { recursive: true });
  // The copy's journal points at its own captures, as a real copy would.
  const db = new DatabaseSync(join(second, "journal.sqlite"));
  db.prepare("UPDATE pages SET capture=replace(capture,?,?)").run(
    first.root,
    second,
  );
  db.close();
  await rm(join(first.root, "page-1.html"));
  const report = await deliver({
    url,
    roots: [first.root, second],
    applyMigrations: true,
  });
  assert.equal(report.journals[0].delivered, 1);
  assert.equal(report.journals[1].skipped, 1);
  assert.equal(report.journals[1].evidenceBackfilled, 1);
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM evidence_objects WHERE content_gzip IS NULL",
    ),
    0,
  );
});

test("a retried page keeps both captures and resumed page metadata is refreshed", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const root = await mkdtemp(join(tmpdir(), "events-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const j = new Journal(join(root, "journal.sqlite"));
  j.register([config]);
  const q = j.enqueue(config.id, { asOf: "2026-11-04" });
  const r = j.claim("test", 60000, q.runId);
  let page = j.nextPage(q.runId, r.token);
  const failedBody = "<html>503</html>",
    failedPath = join(root, "failed.html");
  await writeFile(failedPath, failedBody);
  const failed = { path: failedPath, hash: sha(failedBody), kind: "html" };
  j.pageError(
    r.id,
    r.token,
    page.id,
    { code: "transport_error", capture: failed },
    true,
    failed,
  );
  page = j.nextPage(q.runId, r.token);
  const okBody = "<html>ok</html>",
    okPath = join(root, "ok.html");
  await writeFile(okPath, okBody);
  j.commitPage(
    r.id,
    r.token,
    page,
    { records: [record("a")], nextRequests: [], issues: [], terminal: true },
    { path: okPath, hash: sha(okBody) },
  );
  j.finish(r.id, r.token, "partial", {});
  j.close();
  await deliver({ url, roots: [root], applyMigrations: true });
  const c = await connect(url);
  t.after(() => c.end());
  const row = (
    await c.query("SELECT content_hash, error_capture_hash FROM run_pages")
  ).rows[0];
  assert.deepEqual(row, {
    content_hash: sha(okBody),
    error_capture_hash: failed.hash,
  });
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM evidence_objects WHERE content_gzip IS NOT NULL",
    ),
    2,
  );
  // A resume that binds more records to an existing page changes its meta.
  const live = new DatabaseSync(join(root, "journal.sqlite"));
  live
    .prepare(
      "UPDATE pages SET meta=json_set(meta,'$.enrichRecordIds',json('[\"a\",\"z\"]'))",
    )
    .run();
  live.prepare("UPDATE runs SET updated=updated+1000").run();
  live.close();
  await deliver({ url, roots: [root] });
  assert.deepEqual(
    (await c.query("SELECT meta->'enrichRecordIds' ids FROM run_pages")).rows[0]
      .ids,
    ["a", "z"],
  );
});

test("a dry run creates no local delivery state", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const { root } = await journalRoot(t);
  await deliver({ url, roots: [root], applyMigrations: true, dryRun: true });
  await assert.rejects(access(join(root, "delivery.sqlite")));
  const c = await connect(url);
  t.after(() => c.end());
  // Dry runs never migrate either.
  await assert.rejects(c.query("SELECT 1 FROM import_receipts"));
});

test("an older copy of a run already delivered in a later state is superseded, not failed", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const older = await journalRoot(t, { status: "partial" });
  const newer = await mkdtemp(join(tmpdir(), "events-delivery-copy-"));
  t.after(() => rm(newer, { recursive: true, force: true }));
  await cp(older.root, newer, { recursive: true });
  const db = new DatabaseSync(join(newer, "journal.sqlite"));
  db.prepare("UPDATE runs SET status='complete', updated=updated+1000").run();
  db.close();
  const journal = new Journal(join(older.root, "journal.sqlite"), Date.now, {
    readOnly: true,
  });
  const snap = snapshotRun(journal, older.runId);
  journal.close();
  const box = new Outbox(join(older.root, "delivery.sqlite"));
  t.after(() => box.close());
  box.record(targetId(url), older.runId, snap.digest, {
    error: "payload_conflict: earlier failure",
    counts: { journalUpdatedAt: snap.run.updated },
  });
  const newerDigest = sha("later failure");
  box.record(targetId(url), older.runId, newerDigest, {
    error: "payload_conflict: later failure",
    counts: { journalUpdatedAt: snap.run.updated + 2000 },
  });
  const report = await deliver({
    url,
    roots: [newer, older.root],
    applyMigrations: true,
  });
  assert.equal(report.journals[0].delivered, 1);
  assert.equal(report.journals[1].superseded, 1);
  assert.equal(report.journals[1].failed, 0);
  const resolution = box.db.prepare(
    "SELECT last_error,json_extract(counts,'$.resolution.reason') AS reason FROM deliveries WHERE digest=?",
  );
  assert.deepEqual(
    { ...resolution.get(snap.digest) },
    {
      last_error: "payload_conflict: earlier failure",
      reason: "superseded",
    },
  );
  assert.equal(resolution.get(newerDigest).reason, null);
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    (await c.query("SELECT status FROM extraction_runs")).rows[0].status,
    "complete",
  );
  assert.equal(await count(c, "SELECT count(*) n FROM import_receipts"), 1);
});

test("a superseded older copy still backfills bytes the newer copy lacked", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const older = await journalRoot(t, { status: "partial" });
  const newer = await mkdtemp(join(tmpdir(), "events-delivery-copy-"));
  t.after(() => rm(newer, { recursive: true, force: true }));
  await cp(older.root, newer, { recursive: true });
  const db = new DatabaseSync(join(newer, "journal.sqlite"));
  db.prepare("UPDATE pages SET capture=replace(capture,?,?)").run(
    older.root,
    newer,
  );
  db.prepare("UPDATE runs SET status='complete', updated=updated+1000").run();
  db.close();
  await rm(join(newer, "page-1.html"));
  const report = await deliver({
    url,
    roots: [newer, older.root],
    applyMigrations: true,
  });
  assert.equal(report.journals[1].superseded, 1);
  assert.equal(report.journals[1].evidenceBackfilled, 1);
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    await count(
      c,
      "SELECT count(*) n FROM evidence_objects WHERE content_gzip IS NULL",
    ),
    0,
  );
});

test("current complete run ties on update time are broken deterministically", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const a = await journalRoot(t);
  const b = await journalRoot(t);
  // Same collection, same journal update millisecond, later creation for b.
  const da = new DatabaseSync(join(a.root, "journal.sqlite"));
  da.prepare("UPDATE runs SET updated=5000000, created=1000").run();
  da.close();
  const db = new DatabaseSync(join(b.root, "journal.sqlite"));
  db.prepare("UPDATE runs SET updated=5000000, created=2000").run();
  db.close();
  await deliver({ url, roots: [b.root, a.root], applyMigrations: true });
  const c = await connect(url);
  t.after(() => c.end());
  assert.equal(
    (await c.query("SELECT id::text FROM current_complete_runs")).rows[0].id,
    b.runId,
  );
  // Collection metadata follows the same tie-break, whatever the delivery order.
  assert.equal(
    (await c.query("SELECT latest_run_id::text id FROM collections")).rows[0]
      .id,
    b.runId,
  );
});

test("research recency measures first ingestion and late delivery preserves newer observed facts", async (t) => {
  const url = await withDb(t);
  if (!url) return;
  const previous = await journalRoot(t),
    latest = await journalRoot(t);
  const local = new DatabaseSync(join(previous.root, "journal.sqlite"));
  local
    .prepare(
      "UPDATE runs SET updated=updated-86400000,created=created-86400000",
    )
    .run();
  local
    .prepare(
      "UPDATE observations SET payload=json_set(payload,'$.title','Previous title') WHERE record_key='c'",
    )
    .run();
  local.close();
  await deliver({ url, roots: [latest.root], applyMigrations: true });
  const db = await connect(url);
  t.after(() => db.end());
  // Simulate old ingestion without changing the observed source date.
  await db.query(
    "UPDATE research_events SET first_ingested_at=now()-interval '25 hours'",
  );
  await deliver({ url, roots: [previous.root] });
  const filter = new URLSearchParams({ source: "url-901", q: "Event c" });
  const result = await queryResearch(db, "events", filter);
  assert.equal(result.rows.length, 1);
  const r = result.rows[0];
  assert.equal(r.run_id, latest.runId);
  assert.equal(r.recent, false);
  filter.set("recent", "1");
  assert.equal((await queryResearch(db, "events", filter)).rows.length, 0);
  const { history } = await queryResearch(
    db,
    "events/" + r.id,
    new URLSearchParams(),
  );
  assert.deepEqual(
    history.rows.map((o) => o.facts.Title),
    ["Event c", "Previous title"],
  );
  const run = await queryResearch(
    db,
    "runs/" + previous.runId,
    new URLSearchParams(),
  );
  assert.equal(run.run.receipts, "1");
  assert.equal(run.run.saved_listings, "3");
  assert.equal(run.run.observations, null);
  assert.equal(run.attempts.length, 1);
});
