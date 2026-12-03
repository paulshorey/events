import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { venuePage } from "../src/research/venues.mjs";
import test from "node:test";
import pg from "pg";
import { chromium } from "playwright";
import { createService } from "../src/server.mjs";
import { clientConfig, connect, migrate } from "../src/storage/postgres.mjs";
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
  const feed = async () =>
    (
      await db.query(
        `SELECT to_jsonb(f) AS row FROM (${query.trim().slice(0, -1)}) f`,
      )
    ).rows.map(({ row }) => row);
  const events = ["museum", "civic"].map((name, i) => ({
    publisher: name,
    collection: `url-90${i}`,
  }));
  const place = { venue: "Test hall", streetAddress: "19 North Square" };
  const sharedRateKey = "shared-rate-key.example.org";
  await db.query("INSERT INTO sources (id) VALUES ($1)", [sharedRateKey]);
  const laCity = { collection: "url-036", publisher: "lacity.gov" };
  for (const { publisher, collection } of [...events, laCity]) {
    await db.query(
      "INSERT INTO collections (id,source_id,url,latest_revision) VALUES ($1,$2,'https://example.org','test')",
      [collection, sharedRateKey],
    );
    await db.query(
      "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'test',$2)",
      [collection, { sourceKey: publisher, rateKey: sharedRateKey }],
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
  async function run(
    { collection, revision = "test" },
    at,
    status,
    rows,
    {
      captureHashes = hashes,
      receipt = true,
      accessOptions = { ignoreRobots: false },
      quality = "passed",
    } = {},
  ) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,result,requests,active_ms,created_at,journal_updated_at,origin)
      VALUES($1,$2,$3,$4,$5,$6,$7,2,1,$8,$8,'{}')`,
      [
        id,
        collection,
        revision,
        sharedRateKey,
        status,
        accessOptions,
        { quality: { status: quality } },
        at,
      ],
    );
    for (const [i, hash] of captureHashes.entries())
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
    if (receipt)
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
    claim("sessions-10", "2026-12-04"),
    claim("virtual", "2026-12-04", { location: { streetAddress: "Virtual" } }),
    claim("bad-date", "2026-02-30"),
    claim("moved", "2026-12-04", {
      location: { ...place, locality: "Cambridge" },
    }),
  ]);
  const second = await run(events[1], "2026-12-01", "complete", [
    claim("alias", "2026-12-04", {
      startLocal: "2026-12-04T11:00:00",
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
  // A resumed importer commits its changed projection and receipt together.
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES($1,'resumed','complete','{}')",
    [revised],
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT record_key FROM venue_assignments WHERE run_id=$1 AND retired_at IS NOT NULL ORDER BY record_key",
        [revised],
      )
    ).rows.map((r) => r.record_key),
    ["new", "sessions"],
  );
  let rows = await feed();
  assert.equal(rows.length, 7);
  assert.equal(
    rows.filter((r) => r.claims[0].record === "sessions-10").length,
    2,
  );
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
        "SELECT resolution FROM catalogue_claims WHERE record_key IN ('virtual','moved','bad-date') ORDER BY resolution",
      )
    ).rows.map((r) => r.resolution),
    [
      "invalid_source_dates",
      "online_without_city_evidence",
      "unreviewed_venue",
    ],
  );
  for (const [i, key] of ["m", "alias"].entries())
    await db.query(
      "INSERT INTO catalogue_occurrence_links VALUES ($1,$2,$3,$3,$4,2026,'paul-revere-house','same-session','https://example.org/review')",
      [
        events[i].collection,
        events[i].publisher,
        key,
        `https://example.org/${key}`,
      ],
    );
  rows = await feed();
  assert.equal(rows.length, 6);
  const grouped = rows.find((r) => r.claims.length === 2);
  assert.deepEqual(
    new Set(grouped.claims.map((c) => c.run)),
    new Set([revised, second]),
  );
  assert.equal(grouped.status, "check_publisher_status");
  assert.equal(grouped.start_date, null);
  assert.equal(grouped.sort_date, "2026-12-03");
  assert.equal(grouped.start_local, null);
  assert.deepEqual(
    grouped.claims.map(({ start_local, zone_label }) => [
      start_local,
      zone_label,
    ]),
    [
      ["2026-12-04T11:00:00", "Eastern"],
      ["2026-12-03T10:00:00-05:00", null],
    ],
  );
  const missingHash = "c".repeat(64);
  await db.query("INSERT INTO evidence_objects (content_hash) VALUES ($1)", [
    missingHash,
  ]);
  const pending = await run(
    events[0],
    "2026-12-02",
    "complete",
    [claim("m", "2026-12-03")],
    { captureHashes: [missingHash], accessOptions: { ignoreRobots: true } },
  );
  assert.equal(
    (await feed()).find((r) => r.claims.length === 2).status,
    "check_publisher_status",
  );
  assert.equal(
    (
      await db.query(
        "SELECT resolution FROM catalogue_claims WHERE run_id=$1",
        [pending],
      )
    ).rows[0].resolution,
    "missing_capture",
  );
  await db.query(
    "UPDATE evidence_objects SET content_gzip='fixture' WHERE content_hash=$1",
    [missingHash],
  );
  assert.equal(
    (await feed()).find((r) => r.claims.length === 2).status,
    "listed",
  );

  for (const [i, opts] of [
    { receipt: false },
    { quality: "unconfigured" },
    { accessOptions: { ignoreRobots: null } },
    { accessOptions: {} },
    { accessOptions: { ignoreRobots: "true" } },
  ].entries()) {
    await run(
      events[0],
      `2026-12-02T00:0${i + 1}:00Z`,
      "complete",
      [claim("m", "2026-12-05")],
      opts,
    );
    assert.equal(
      (await feed())
        .find((r) => r.claims.length === 2)
        .claims.find((c) => c.publisher === "museum").run,
      pending,
    );
  }

  await db.query(
    "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'renamed',$2)",
    [
      events[0].collection,
      { sourceKey: "renamed-museum", rateKey: sharedRateKey },
    ],
  );
  const renamedHash = "d".repeat(64);
  await db.query("INSERT INTO evidence_objects (content_hash) VALUES ($1)", [
    renamedHash,
  ]);
  const renamed = await run(
    { collection: events[0].collection, revision: "renamed" },
    "2026-12-03",
    "complete",
    [claim("m", "2026-12-03")],
    { captureHashes: [renamedHash] },
  );
  assert.ok(
    (await feed()).every((r) =>
      r.claims.every((c) => c.collection !== events[0].collection),
    ),
  );
  const reviewRun = async (id) =>
    (
      await db.query(
        "SELECT publisher,resolution FROM catalogue_claims WHERE run_id=$1",
        [id],
      )
    ).rows;
  assert.deepEqual(await reviewRun(renamed), [
    { publisher: "renamed-museum", resolution: "missing_capture" },
  ]);
  await db.query(
    "UPDATE evidence_objects SET content_gzip='fixture' WHERE content_hash=$1",
    [renamedHash],
  );
  assert.deepEqual(await reviewRun(renamed), [
    { publisher: "renamed-museum", resolution: "unresolved_locality" },
  ]);

  const revertedHash = "e".repeat(64);
  await db.query("INSERT INTO evidence_objects (content_hash) VALUES ($1)", [
    revertedHash,
  ]);
  const reverted = await run(
    events[0],
    "2026-12-04",
    "complete",
    [claim("m", "2026-12-04")],
    { captureHashes: [revertedHash] },
  );
  assert.deepEqual(await reviewRun(reverted), [
    { publisher: "museum", resolution: "missing_capture" },
  ]);
  assert.ok(
    (await feed()).every((r) =>
      r.claims.every((c) => c.collection !== events[0].collection),
    ),
  );
  await db.query(
    "UPDATE evidence_objects SET content_gzip='fixture' WHERE content_hash=$1",
    [revertedHash],
  );
  assert.ok(
    (await feed()).some((r) => r.claims.some((c) => c.run === reverted)),
  );

  await db.query(
    "INSERT INTO catalogue_venue_aliases VALUES ($1,$2,$3,'paul-revere-house')",
    [events[0].collection, sharedRateKey, place],
  );
  await db.query(
    "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'legacy',$2)",
    [events[0].collection, { rateKey: sharedRateKey }],
  );
  const legacy = await run(
    { collection: events[0].collection, revision: "legacy" },
    "2026-12-05",
    "complete",
    [claim("m", "2026-12-05")],
  );
  assert.deepEqual(await reviewRun(legacy), [
    { publisher: null, resolution: "unresolved_publisher" },
  ]);

  await t.test(
    "Atlanta includes exact reviewed Georgia Tech venues in the date window",
    async () => {
      const collection = "url-100";
      const sourceKey = "calendar.gatech.edu";
      await db.query(
        "INSERT INTO collections (id,source_id,url,latest_revision) VALUES ($1,$2,'https://calendar.gatech.edu','test')",
        [collection, sharedRateKey],
      );
      await db.query(
        "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'test',$2)",
        [collection, { sourceKey, rateKey: sharedRateKey }],
      );
      const qualifying = [
        [
          "west",
          "Room 175, West Village Building",
          "gatech-west-village-concert-hall",
        ],
        [
          "ehmer",
          "Walter G. Ehmer Theater, Student Center",
          "gatech-ehmer-theater",
        ],
        [
          "ehmer-long",
          "Ehmer Theater, John Lewis Student Center, Georgia Tech",
          "gatech-ehmer-theater",
        ],
        ["couch", "Couch 115", "gatech-couch-building"],
      ];
      const atlantaClaim = (key, date, venue) =>
        claim(key, date, {
          location: { venue, basis: "publisher RSS location field" },
        });
      const snapshot = await run(
        { collection },
        "2026-12-01",
        "complete",
        [
          ...qualifying.map(([key, venue]) =>
            atlantaClaim(key, "2026-12-20", venue),
          ),
          atlantaClaim("outside", "2027-05-01", "Couch 115"),
          atlantaClaim("unknown", "2026-12-20", "Couch 116"),
        ],
        { accessOptions: { ignoreRobots: true } },
      );
      const listed = (await feed()).filter(
        (r) => r.city_id === "atlanta-ga-us",
      );
      assert.deepEqual(
        Object.fromEntries(
          listed.map((row) => [row.claims[0].record, row.venue_id]),
        ),
        Object.fromEntries(
          qualifying.map(([key, , venueId]) => [key, venueId]),
        ),
      );
      assert.ok(listed.every((row) => row.claims[0].run === snapshot));
      assert.deepEqual(
        (
          await db.query(
            "SELECT resolution FROM catalogue_claims WHERE run_id=$1 AND record_key='unknown'",
            [snapshot],
          )
        ).rows,
        [{ resolution: "unresolved_locality" }],
      );
    },
  );

  await t.test("Copley groups only reviewed sessions", async () => {
    const collection = "url-054";
    await db.query(
      "INSERT INTO collections (id,source_id,url,latest_revision) VALUES ($1,$2,'https://www.boston.gov/events','test')",
      [collection, sharedRateKey],
    );
    await db.query(
      "INSERT INTO collection_revisions (collection_id,revision,config) VALUES ($1,'test',$2)",
      [collection, { sourceKey: "boston.gov", rateKey: sharedRateKey }],
    );
    const dates = [5, 6, 12, 13, 19, 20].map(
      (day) => `2026-12-${String(day).padStart(2, "0")}`,
    );
    const ticket =
      "https://www.eventbrite.com/e/boston-parks-recreation-presents-wreath-making-with-vow-vine-florals-tickets-2005337558620?utm_campaign=social&utm_content=attendeeshare&utm_medium=discovery&utm_term=es1-listing-c&aff=ebdsshcopyurl";
    const announcement =
      "https://www.boston.gov/news/city-boston-announces-holidays-square-copley-square-park";
    const sourceClaim = (node, date, time) =>
      claim(`${node}:${date}:${time}`, date, {
        title: "Holidays on the Square at Copley Square Park",
        url: ticket,
        startLocal: `${date}T${time}`,
        location: {
          country: "United States",
          locality: "Boston",
          streetAddress: "Copley Square Park 560 Boylston Street",
          formattedAddress: "Copley Square Park 560 Boylston Street",
        },
      });
    const captured = dates.flatMap((date) => [
      sourceClaim("node-16688721", date, "02:00:00"),
      sourceClaim("node-16688731", date, "14:00:00"),
    ]);
    const snapshot = await run(
      { collection },
      "2026-12-01",
      "complete",
      captured,
    );
    const copley = async () =>
      (await feed()).filter((r) => r.venue_id === "copley-square-park");
    const listed = await copley();
    assert.deepEqual(
      listed.map((r) => r.start_date),
      dates,
    );
    for (const session of listed) {
      assert.equal(session.start_local, null);
      assert.deepEqual(
        session.claims.map((c) => c.start_local),
        [`${session.start_date}T02:00:00`, `${session.start_date}T14:00:00`],
      );
      for (const source of session.claims) {
        assert.equal(source.run, snapshot);
        assert.equal(source.listing_hash, hashes[0]);
        assert.equal(source.capture_hash, hashes[0]);
        assert.equal(source.edition_reference, announcement);
      }
    }

    const updated = sourceClaim("node-16688721", dates[0], "14:00:00");
    await run({ collection }, "2026-12-02", "complete", [
      updated,
      ...captured.slice(1),
    ]);
    const changed = (await copley()).filter((r) => r.start_date === dates[0]);
    assert.equal(changed.length, 2);
    const claims = changed.map((session) => session.claims[0]);
    assert.equal(
      claims.find((source) => source.record === updated.sourceRecordId)
        .edition_reference,
      null,
    );
    assert.equal(
      claims.find((source) => source.record === captured[1].sourceRecordId)
        .edition_reference,
      announcement,
    );
  });
  await t.test(
    "versioned place resolution and map use the same projected occurrences",
    async (t) => {
      const collection = "url-903",
        publisher = "campus.test",
        namespace = "livewhale:campus.test";
      await db.query(
        "INSERT INTO collections(id,source_id,url,latest_revision) VALUES ($1,$2,'https://campus.test','test')",
        [collection, sharedRateKey],
      );
      await db.query(
        "INSERT INTO collection_revisions VALUES ($1,'test',$2,DEFAULT)",
        [collection, { sourceKey: publisher }],
      );
      await db.query(
        "INSERT INTO venue_review_revisions VALUES ('r1','{}',now())",
      );
      await db.query(
        "INSERT INTO catalogue_venues(id,name,city_id,street_address,reference_url,venue_type,latitude,longitude,point_precision) VALUES ('pilot-building','Building','chicago-il-us','10 Test St','https://campus.test','building',41,-87,'building')",
      );
      for (const k of ["a", "b"]) {
        await db.query(
          "INSERT INTO catalogue_venues(id,name,city_id,street_address,reference_url,parent_id) VALUES($1,$1,'chicago-il-us','10 Test St','https://campus.test','pilot-building')",
          ["room-" + k],
        );
        await db.query(
          `INSERT INTO venue_native_reviews
            (collection_id,publisher,namespace,native_id,label,decision,venue_id,revision,details)
            VALUES($1,$2,$3,$4,$4,'accepted',$5,'r1','{}')`,
          [collection, publisher, namespace, k, "room-" + k],
        );
      }
      const site = (id, extra = {}) => ({
        namespace,
        nativeId: id,
        label: id,
        role: "site",
        attendance: "physical",
        ...extra,
      });
      const virtual = site("a", { role: "virtual", attendance: "online" });
      const sample = (id, places) =>
        claim(id, "2026-12-03", { location: null, placeClaims: places });
      const id = await run({ collection }, "2026-12-01", "complete", [
        sample("two", [
          site("a", { role: "stop" }),
          site("b", { role: "stop" }),
        ]),
        sample("hybrid", [site("a", { attendance: "hybrid" }), virtual]),
        sample("online", [virtual]),
        sample("withheld", [site("a", { attendance: "withheld" })]),
        sample("moved", [site("a", { address: { locality: "Denver" } })]),
        sample("renamed", [site("b", { label: "new name" })]),
        sample("address", [
          site("a", { location: { formattedAddress: "Other address" } }),
        ]),
      ]);
      const active = async () =>
        (
          await db.query(
            "SELECT id,record_key,outcome FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL ORDER BY id",
            [id],
          )
        ).rows;
      const before = await active();
      assert.equal(before.filter((p) => p.outcome === "conflict").length, 3);
      await db.query("SELECT resolve_venue_run($1)", [id]);
      assert.deepEqual(await active(), before);
      const map = await venuePage(
        db,
        "venues",
        new URLSearchParams({ from: "2026-12-01", city: "chicago-il-us" }),
      );
      assert.deepEqual(
        map.venues.map((v) => [v.id, v.occurrences, v.pin_source]),
        [
          ["room-a", 2, "parent"],
          ["room-b", 1, "parent"],
        ],
      );
      assert.equal(map.counts.mappedOccurrences, 2);
      const app = createService({
        readiness: async () => ({}),
        research: { poolFactory: () => new pg.Pool(clientConfig(url)) },
      });
      await new Promise((resolve) =>
        app.server.listen(0, "127.0.0.1", resolve),
      );
      t.after(() => app.close());
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(
        `http://127.0.0.1:${app.server.address().port}/?tab=venues&city=chicago-il-us&from=2026-12-01`,
      );
      const shared = page.locator(
        ".venue-map [aria-label='Shared point for pins 1, 2']",
      );
      await shared.waitFor();
      assert.equal(await page.locator(".venue-map circle").count(), 1);
      assert.equal(await shared.locator("text").textContent(), "1 / 2");
      for (const id of ["room-a", "room-b"])
        assert.match(
          await page
            .getByRole("link", { name: id, exact: true })
            .getAttribute("href"),
          new RegExp(`venue=${id}`),
        );
      const outside = await venuePage(
        db,
        "venues",
        new URLSearchParams({
          from: "2026-12-01",
          city: "chicago-il-us",
          bbox: "-80,30,-79,31",
        }),
      );
      assert.equal(outside.counts.mappedOccurrences, 0);
      const venue = await venuePage(
        db,
        "venue",
        new URLSearchParams({ from: "2026-12-01", venue: "room-a" }),
      );
      assert.deepEqual(
        venue.events.map((e) => e.occurrence_key.at(-1)).sort(),
        ["hybrid", "two"],
      );
      assert(venue.events.every((e) => e.sources[0].event));
      await t.test(
        "shared addresses require the reviewed wording and any reviewed occurrence",
        async () => {
          const place = site("b", {
            location: { formattedAddress: "Pavilion, Room B" },
          });
          const retained = sample("approved", [place]);
          const proof = {
            listingKey: "approved",
            recordKey: "approved",
            title: retained.title,
            url: retained.url,
            referenceUrl: "https://campus.test/review-approved",
            evidenceHash: "c".repeat(64),
          };
          const earlierProof = {
            ...proof,
            title: "Earlier title",
            url: "https://campus.test/earlier",
            referenceUrl: "https://campus.test/review-earlier",
            evidenceHash: "b".repeat(64),
          };
          const conditions = {
            occurrences: [earlierProof, proof],
          };
          const setReview = (matchContext) =>
            db.query(
              "UPDATE venue_native_reviews SET details=$1,match_context=$2 WHERE native_id='b'",
              [
                {
                  basis: "Verified shared address",
                  matchContext,
                  sourceAddresses: ["Pavilion, Room B"],
                },
                matchContext,
              ],
            );
          await setReview(conditions);
          const scoped = await run({ collection }, "2026-12-02", "complete", [
            retained,
            sample("absent", [site("b")]),
            sample("new-key", [place]),
            sample("moved", [
              site("b", { location: { formattedAddress: "Other building" } }),
            ]),
            sample("virtual", [
              site("b", { role: "virtual", attendance: "online" }),
            ]),
          ]);
          const results = async () =>
            Object.fromEntries(
              (
                await db.query(
                  "SELECT record_key,outcome FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL",
                  [scoped],
                )
              ).rows.map((r) => [r.record_key, r.outcome]),
            );
          assert.deepEqual(await results(), {
            approved: "resolved",
            absent: "ambiguous",
            "new-key": "ambiguous",
            moved: "conflict",
            virtual: "online",
          });
          const {
            rows: [{ id: eventId }],
          } = await db.query(
            "SELECT id FROM research_events WHERE run_id=$1 AND record_key='approved'",
            [scoped],
          );
          const apiRequests = [];
          const capture = (request) => {
            if (["xhr", "fetch"].includes(request.resourceType()))
              apiRequests.push(request.url());
          };
          page.on("request", capture);
          await page.goto(
            `http://127.0.0.1:${app.server.address().port}/?event=${eventId}`,
          );
          await page.getByText("Venue match evidence", { exact: true }).click();
          const reference = page.getByRole("link", { name: "Open reference" });
          assert.equal(
            await reference.getAttribute("href"),
            proof.referenceUrl,
          );
          await page.getByText(proof.evidenceHash, { exact: true }).waitFor();
          assert.deepEqual(apiRequests, [
            await page.locator("#page-json").evaluate((anchor) => anchor.href),
          ]);
          page.off("request", capture);
          for (const changed of [
            { url: "https://campus.test/replacement" },
            { title: "Changed title" },
          ]) {
            await setReview({ occurrences: [{ ...proof, ...changed }] });
            await db.query("SELECT resolve_venue_run($1)", [scoped]);
            assert.equal((await results()).approved, "ambiguous");
          }
          await setReview(conditions);
          await db.query("SELECT resolve_venue_run($1)", [scoped]);
          assert.equal((await results()).approved, "resolved");
          assert.equal(
            (
              await db.query(
                `SELECT id FROM venue_assignments
                 WHERE run_id=$1 AND record_key='approved'
                 AND outcome='resolved' AND retired_at IS NOT NULL`,
                [scoped],
              )
            ).rowCount,
            1,
          );
          await setReview({});
          await db.query("SELECT resolve_venue_run($1)", [scoped]);
          assert.equal((await results())["new-key"], "resolved");
          assert.equal((await results()).absent, "ambiguous");
          await db.query(
            "UPDATE venue_native_reviews SET details='{}',match_context=NULL WHERE native_id='b'",
          );
        },
      );
      await db.query("DELETE FROM venue_native_reviews WHERE native_id='a'");
      await db.query("SELECT resolve_venue_run($1)", [id]);
      assert.equal(
        (await active()).filter((p) => p.outcome === "resolved").length,
        1,
      );
      assert(
        (
          await db.query(
            "SELECT count(*)::int n FROM venue_assignments WHERE run_id=$1 AND retired_at IS NOT NULL",
            [id],
          )
        ).rows[0].n > 0,
      );
    },
  );
  await t.test(
    "an LA cancellation notice and a withdrawn agenda have distinct city statuses",
    async () => {
      const id = await run(laCity, "2026-12-01", "complete", [
        claim("notice", "2026-12-07", {
          warnings: ["source_marks_event_canceled"],
        }),
        claim("agenda", "2026-12-08", { warnings: ["source_agenda_canceled"] }),
        claim("meeting", "2026-12-09"),
      ]);
      const results = (await feed()).filter((r) => r.claims[0].run === id);
      assert.deepEqual(
        Object.fromEntries(results.map((r) => [r.claims[0].record, r.status])),
        {
          notice: "cancellation_reported",
          agenda: "check_publisher_status",
          meeting: "listed",
        },
      );
    },
  );
});
