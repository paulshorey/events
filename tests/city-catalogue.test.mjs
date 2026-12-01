import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { connect, migrate } from "../src/storage/postgres.mjs";
import { disposableDatabase } from "./helpers/postgres.mjs";

const query = (
  await readFile(
    new URL("../db/queries/city_occurrences.sql", import.meta.url),
    "utf8",
  )
).replace(
  "(CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date",
  "DATE '2026-12-01'",
);
test("reviewed occurrences retain distinct sessions, source evidence, changes and failed refreshes", async (t) => {
  const url = await disposableDatabase();
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());
  await migrate(db);
  const feed = async () => (await db.query(query)).rows;
  const events = ["museum", "civic"].map((name, i) => ({
    publisher: name,
    collection: `url-90${i}`,
  }));
  const place = { venue: "Test hall", streetAddress: "19 North Square" };
  for (const { publisher, collection } of events) {
    await db.query("INSERT INTO sources (id) VALUES ($1)", [publisher]);
    await db.query(
      "INSERT INTO collections (id,source_id,url,latest_revision) VALUES ($1,$2,'https://example.org','test')",
      [collection, publisher],
    );
    await db.query(
      "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'test',$2)",
      [collection, { sourceKey: publisher }],
    );
    await db.query(
      "INSERT INTO catalogue_venue_aliases VALUES ($1,$2,$3,'paul-revere-house')",
      [collection, publisher, place],
    );
  }
  const claim = (key, date, extra = {}) => ({
    sourceRecordId: key,
    title: "Museum talk",
    url: `https://example.org/${key}`,
    startDate: date,
    timeZone: "America/New_York",
    location: place,
    ...extra,
  });
  const hashes = ["a".repeat(64), "b".repeat(64)];
  for (const hash of hashes)
    await db.query(
      "INSERT INTO evidence_objects(content_hash,content_gzip) VALUES ($1,'fixture')",
      [hash],
    );
  async function run({ publisher, collection }, at, status, rows) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,result,requests,active_ms,created_at,journal_updated_at,origin)
      VALUES($1,$2,'test',$3,$4,'{"ignoreRobots":false}','{"quality":{"status":"passed"}}',2,1,$5,$5,'{}')`,
      [id, collection, publisher, status, at],
    );
    for (const [i, hash] of hashes.entries())
      await db.query(
        "INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash,result) VALUES($1,$2,$3,'listing',0,'done',1,'{}',$4,$5)",
        [
          id,
          i + 1,
          `https://example.org/p/${i}`,
          hash,
          i === 1
            ? { acquisition: { url: "https://example.org/detail" } }
            : null,
        ],
      );
    for (const row of rows)
      await db.query(
        "INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id) VALUES($1,$2,1,$3,'test',$4)",
        [id, row.sourceRecordId, row, collection],
      );
    await db.query(
      "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES($1,'test',$2,'{}')",
      [id, status],
    );
    return id;
  }
  const first = await run(events[0], "2026-11-28", "complete", [
    claim("m", "2026-12-02"),
  ]);
  assert.equal((await feed())[0].claims[0].run, first);
  await run(events[0], "2026-11-29", "partial", []);
  assert.equal((await feed())[0].claims[0].run, first);
  const revised = await run(events[0], "2026-11-30", "complete", [
    claim("m", "2026-12-03", {
      warnings: ["source_marks_event_canceled"],
      startLocal: "2026-12-03T10:00:00-05:00",
    }),
    claim("new", "2026-12-03"),
    claim("sessions", "2026-12-04"),
    claim("virtual", "2026-12-04", { location: { streetAddress: "Virtual" } }),
    claim("moved", "2026-12-04", {
      location: { ...place, locality: "Cambridge" },
    }),
  ]);
  const second = await run(events[1], "2026-12-01", "complete", [
    claim("alias", "2026-12-03", {
      startLocal: "2026-12-03T11:00:00",
      timeZoneLabel: "Eastern",
    }),
    claim("different", "2026-12-03"),
  ]);
  await db.query(
    `INSERT INTO observation_enrichments(run_id,record_key,page_id,payload,payload_hash) VALUES ($1,'new',2,$2,'test')`,
    [revised, claim("new", "2026-12-03", { title: "Detail title" })],
  );
  for (const hour of ["10", "12"])
    await db.query(
      "INSERT INTO observation_expansions(run_id,parent_key,record_key,page_id,payload,payload_hash) VALUES ($1,'sessions',$2,2,$3,'test')",
      [
        revised,
        `sessions-${hour}`,
        claim(`sessions-${hour}`, "2026-12-04", {
          startLocal: `2026-12-04T${hour}:00:00`,
        }),
      ],
    );
  let rows = await feed();
  assert.equal(rows.length, 6);
  assert.equal(
    rows.find((r) => r.claims[0].record === "m").status,
    "cancellation_reported",
  );
  assert.equal(
    rows.find((r) => r.claims[0].record === "m").claims[0].start_date,
    "2026-12-03",
  );
  assert.ok(
    rows.some(
      (r) =>
        r.title === "Detail title" &&
        r.claims[0].capture_hash === hashes[1] &&
        r.claims[0].capture_page === "https://example.org/detail" &&
        r.claims[0].listing_page === "https://example.org/p/0",
    ),
  );
  assert.equal(
    rows.filter(
      (r) =>
        r.claims[0].projection === "expansion" &&
        r.claims[0].listing_hash === hashes[0],
    ).length,
    2,
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT resolution FROM catalogue_claims WHERE record_key IN ('virtual','moved') ORDER BY resolution",
      )
    ).rows.map((r) => r.resolution),
    ["online_without_city_evidence", "unreviewed_venue"],
  );
  for (const [i, key] of ["m", "alias"].entries())
    await db.query(
      "INSERT INTO catalogue_occurrence_links VALUES ($1,$2,$3,$4,2026,'paul-revere-house','same-session','https://example.org/review')",
      [
        events[i].collection,
        events[i].publisher,
        key,
        `https://example.org/${key}`,
      ],
    );
  rows = await feed();
  assert.equal(rows.length, 5);
  const grouped = rows.find((r) => r.claims.length === 2);
  assert.deepEqual(
    new Set(grouped.claims.map((c) => c.run)),
    new Set([revised, second]),
  );
  assert.equal(grouped.status, "check_publisher_status");
  assert.equal(grouped.start_local, null);
  assert.deepEqual(
    grouped.claims.map(({ start_local, zone_label }) => [
      start_local,
      zone_label,
    ]),
    [
      ["2026-12-03T11:00:00", "Eastern"],
      ["2026-12-03T10:00:00-05:00", null],
    ],
  );
  await db.query(
    "UPDATE evidence_objects SET content_gzip=null WHERE content_hash=$1",
    [hashes[1]],
  );
  assert.equal((await feed()).length, 2);
});
