import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { MIGRATIONS_DIR, connect, migrate } from "../src/storage/postgres.mjs";
import {
  applyVenueReviews,
  replayVenueRun,
  runLatestVenueReplay,
} from "../src/storage/venue-reviews.mjs";
import { tribePlaceClaims } from "../src/place-claims.mjs";
import { eventRecord } from "../src/records.mjs";
import { matchDetailBindings } from "../src/event-fields.mjs";
import { disposableDatabase } from "./helpers/postgres.mjs";

const reviewUrl = new URL("../sources/venue-reviews.json", import.meta.url);
const seed = JSON.parse(await readFile(reviewUrl));
const bodies = new Map();

for (const reference of seed.references) {
  const body = gunzipSync(await readFile(new URL(reference.path, reviewUrl)));
  assert.equal(createHash("sha256").update(body).digest("hex"), reference.hash);
  assert.equal(body.byteLength, reference.bytes);
  bodies.set(reference.hash, body);
}

test("review revisions update city metadata and withdraw superseded map context and alias decisions", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());
  await migrate(db);
  const dir = await mkdtemp(join(tmpdir(), "events-venue-revision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, "review.json"));
  async function apply(doc) {
    await writeFile(file, JSON.stringify(doc));
    await db.query("BEGIN");
    try {
      await applyVenueReviews(db, file);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  }
  const chicago = seed.cities.find((city) => city.id === "chicago-il-us");
  const directory = seed.references.find((ref) =>
    ref.url.endsWith("/uchicago-directory"),
  );
  await db.query(`
    INSERT INTO sources(id) VALUES ('example.test');
    INSERT INTO collections(id,source_id,url,latest_revision)
      VALUES ('url-901','example.test','https://example.test','r1');
    INSERT INTO collection_revisions(collection_id,revision,config)
      VALUES ('url-901','r1','{"sourceKey":"example.test"}');
    INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
      VALUES ('00000000-0000-0000-0000-000000000001','url-901','r1','example.test','partial','{}',1,0,now(),now(),'{}');
    INSERT INTO evidence_objects(content_hash) VALUES (repeat('a',64));
    INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
      VALUES ('00000000-0000-0000-0000-000000000001',1,'https://example.test','listing',0,'done',1,'{}',repeat('a',64));
    INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id)
      VALUES ('00000000-0000-0000-0000-000000000001','event',1,
              '{"title":"Example event","startDate":"2026-12-01","location":{"venue":"Hall"}}','test','url-901');
    INSERT INTO import_receipts(run_id,digest,run_status,counts)
      VALUES ('00000000-0000-0000-0000-000000000001','test','partial','{}');`);
  const initial = {
    references: [
      { ...directory, path: new URL(directory.path, reviewUrl).href },
    ],
    cities: [
      { ...chicago, name: "Chicago (initial)", timeZone: "America/New_York" },
    ],
    venues: [],
    mappings: [],
    aliases: [
      {
        collectionId: "url-901",
        publisher: "example.test",
        signature: { venue: "Hall" },
        decision: "ambiguous",
      },
    ],
  };
  await apply(initial);
  const cities = () =>
    db.query(
      "SELECT name, time_zone FROM catalogue_cities WHERE id='chicago-il-us'",
    );
  const contexts = () =>
    db.query(
      "SELECT evidence_hash, jsonb_array_length(footprints) AS count FROM venue_map_context WHERE city_id='chicago-il-us'",
    );
  assert.deepEqual((await cities()).rows, [
    { name: "Chicago (initial)", time_zone: "America/New_York" },
  ]);
  const map = (await contexts()).rows[0];
  assert.equal(map.evidence_hash, directory.hash);
  assert(map.count > 0);
  const currentOutcomes = async () =>
    (
      await db.query(
        "SELECT outcome FROM venue_assignments WHERE collection_id='url-901' AND retired_at IS NULL",
      )
    ).rows;
  assert.deepEqual(await currentOutcomes(), [{ outcome: "ambiguous" }]);
  await assert.rejects(
    apply({
      ...initial,
      references: [{ ...initial.references[0], hash: "invalid" }],
    }),
    /checksum mismatch/,
  );
  const scoped = (matchContext, sourceAddresses) =>
    apply({
      ...initial,
      mappings: [{ nativeId: "test", matchContext, sourceAddresses }],
    });
  await assert.rejects(
    scoped({ occurences: [] }, ["Room A"]),
    /Invalid contextual venue review/,
  );
  await assert.rejects(
    scoped({}, []),
    /Contextual venue review needs source location text/,
  );
  await assert.rejects(
    scoped(
      {
        occurrences: [
          {
            listingKey: "event",
            recordKey: "event",
            title: "Example event",
            url: "https://example.test",
            referenceUrl: "https://example.test/wrong",
            evidenceHash: directory.hash,
          },
        ],
      },
      ["Room A"],
    ),
    /Unverified occurrence-specific venue review/,
  );
  assert.deepEqual((await contexts()).rows, [map]);
  await apply({ ...initial, references: [], cities: [chicago], aliases: [] });
  assert.deepEqual((await cities()).rows, [
    { name: "Chicago", time_zone: "America/Chicago" },
  ]);
  assert.deepEqual((await contexts()).rows, []);
  assert.deepEqual(await currentOutcomes(), [{ outcome: "unresolved" }]);
  assert.equal(
    (
      await db.query(
        "SELECT id FROM venue_assignments WHERE outcome='ambiguous' AND retired_at IS NOT NULL",
      )
    ).rowCount,
    1,
  );
  assert.equal(
    (await db.query("SELECT revision FROM venue_review_revisions")).rowCount,
    2,
  );
});

function insideRing(longitude, latitude, ring) {
  let inside = false;
  for (let i = 1; i < ring.length; i++) {
    const [x1, y1] = ring[i - 1];
    const [x2, y2] = ring[i];
    if (
      y1 > latitude !== y2 > latitude &&
      longitude < x1 + ((latitude - y1) * (x2 - x1)) / (y2 - y1)
    ) {
      inside = !inside;
    }
  }
  return inside;
}

test("reviewed UChicago building points fall inside the identified official footprint", () => {
  for (const v of seed.venues.filter((v) => v.footprintId)) {
    const directory = JSON.parse(bodies.get(v.evidenceHash));
    const section = directory.scene.sections[v.directorySectionId];
    assert.ok(section.geofeatureIds.includes(v.footprintId), v.name);
    assert.equal(section.mapView.center.lat, v.latitude, v.name);
    assert.equal(section.mapView.center.lng, v.longitude, v.name);
    const drawing = directory.scene.geofeatures[v.footprintId];
    const geometry =
      drawing.drawFeatures ?? JSON.parse(bodies.get(v.pointEvidenceHash));
    const polygons = geometry.features.flatMap(({ geometry: shape }) => {
      if (shape.type === "Polygon") return [shape.coordinates];
      if (shape.type === "MultiPolygon") return shape.coordinates;
      return [];
    });
    assert.ok(
      polygons.some(
        ([outline, ...holes]) =>
          insideRing(v.longitude, v.latitude, outline) &&
          !holes.some((hole) => insideRing(v.longitude, v.latitude, hole)),
      ),
      v.name,
    );
  }
});

test("Chicago review covers every physical ID from the pilot, preserving address and point conflicts", () => {
  const reviews = seed.mappings.filter((m) => m.collectionId === "url-096");
  assert.equal(new Set(reviews.map((m) => m.nativeId)).size, 96);
  assert.equal(
    reviews.reduce((n, m) => n + m.affected, 0),
    572,
  );
  const venues = new Map(seed.venues.map((v) => [v.id, v]));
  for (const m of reviews) {
    assert.ok(m.sourceExample.captureHash.match(/^[a-f0-9]{64}$/));
    if (m.decision !== "accepted") continue;
    assert.ok(venues.has(m.venueId), m.label);
    assert.ok(bodies.has(m.evidenceHash), m.label);
    assert.ok(m.sourceAddresses.length > 0, m.label);
  }
  const native = (id) => reviews.find((m) => m.nativeId === id);
  assert.deepEqual(native("104").sourcePoints, native("690").sourcePoints);
  assert.equal(native("104").decision, "ambiguous");
  assert.equal(native("690").decision, "ambiguous");
  assert.equal(native("1258").venueId, "uchicago-peck-n161");
  assert.deepEqual(native("1258").sourceAddresses, [
    "Medical Campus, Peck Pavilion, Room N-161",
  ]);
  assert.ok(native("1258").matchContext);
  assert.equal(venues.get(native("1258").venueId).streetAddress, "");
  assert.match(venues.get(native("1258").venueId).addressNote, /920/);
  const faraco = reviews.filter((m) => m.venueId === "uchicago-faraco-commons");
  assert.equal(
    faraco.reduce((count, m) => count + m.affected, 0),
    8,
  );
  const dateFormat = new Intl.DateTimeFormat("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  });
  for (const m of faraco) {
    assert.equal(m.matchContext.occurrences.length, m.affected);
    assert.ok(
      m.matchContext.occurrences.some(
        (occurrence) => occurrence.recordKey === m.sourceExample.recordKey,
      ),
    );
    for (const o of m.matchContext.occurrences) {
      const evidence = bodies
        .get(o.evidenceHash)
        .toString()
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
      const speaker = o.title.split(" (")[0];
      const date = dateFormat.format(new Date(o.recordKey.split("|")[1]));
      assert.ok(evidence.includes(speaker), o.title);
      assert.ok(evidence.includes(date), o.recordKey);
      assert.ok(evidence.includes("Faraco Family Commons, Room 105"), o.title);
    }
  }
  const gallery = venues.get(native("461").venueId);
  assert.notEqual(gallery.id, venues.get(native("464").venueId).id);
  assert.equal(gallery.latitude, undefined);
  assert.equal(venues.get(gallery.parentId).precision, "building");
});

test("the Javits building pin falls inside the city's named footprint", () => {
  const v = seed.venues.find((v) => v.id === "nyc-javits-center");
  const [building] = JSON.parse(bodies.get(v.pointEvidenceHash));
  assert.equal(building.bin, "1067973");
  assert.equal(building.name, "Jacob Javits Convention Center");
  assert.equal(v.precision, "building");
  assert.ok(
    building.the_geom.coordinates.some(
      ([outline, ...holes]) =>
        insideRing(v.longitude, v.latitude, outline) &&
        !holes.some((ring) => insideRing(v.longitude, v.latitude, ring)),
    ),
  );
});

const archivedStreetEquivalents = new Map([
  ["city hall sq", "city hall plz"],
  ["s dusable lake shore dr", "s lake shore dr"],
]);

function normalizeStreetTokens(street) {
  const normalized = street
    .toLowerCase()
    .replace(/^\s*\d+\s+/, "")
    .replace(/\bla\s+salle\b/g, "lasalle")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\bnorth\b/g, "n")
    .replace(/\bsouth\b/g, "s")
    .replace(/\beast\b/g, "e")
    .replace(/\bwest\b/g, "w")
    .replace(/\bstreet\b/g, "st")
    .replace(/\bavenue\b/g, "ave")
    .replace(/\bdrive\b/g, "dr")
    .replace(/\broad\b/g, "rd")
    .replace(/\bsquare\b/g, "sq")
    .replace(/\bplaza\b/g, "plz")
    .replace(/\bhighway\b/g, "hwy")
    .replace(/\bboulevard\b/g, "blvd")
    .replace(/\bparkway\b/g, "pkwy")
    .replace(/\s+/g, " ")
    .trim();
  return archivedStreetEquivalents.get(normalized) ?? normalized;
}

test("City of Chicago footprint pins fall inside their archived official building polygons and match building address range, parity, and street name", () => {
  const chicagoFootprintVenues = seed.venues.filter((v) => v.chicagoBldgId);
  assert.ok(chicagoFootprintVenues.length >= 25);
  for (const v of chicagoFootprintVenues) {
    const rows = JSON.parse(bodies.get(v.pointEvidenceHash));
    const building = rows.find(
      (r) => String(r.bldg_id) === String(v.chicagoBldgId),
    );
    assert.ok(
      building,
      `missing Chicago building ${v.chicagoBldgId} for ${v.id}`,
    );
    assert.equal(v.precision, "building", v.id);
    const num = Number((v.streetAddress.match(/^\d+/) ?? [])[0]);
    const low = Number(building.f_add1),
      high = Number(building.t_add1);
    assert.ok(
      Number.isFinite(num) && num >= low && num <= high,
      `${v.id} (${v.streetAddress}) outside ${low}-${high} for bldg ${v.chicagoBldgId}`,
    );
    assert.equal(
      num % 2,
      low % 2,
      `${v.id} (${v.streetAddress}) street parity mismatch vs ${low}-${high} (${building.bldg_name1})`,
    );
    assert.equal(
      normalizeStreetTokens(v.streetAddress),
      normalizeStreetTokens(
        `${building.pre_dir1 ?? ""} ${building.st_name1 ?? ""} ${building.st_type1 ?? ""}`,
      ),
      `${v.id} street name mismatch vs ${building.st_name1}`,
    );
    const polys =
      building.the_geom.type === "MultiPolygon"
        ? building.the_geom.coordinates
        : [building.the_geom.coordinates];
    assert.ok(
      polys.some(
        ([outline, ...holes]) =>
          insideRing(v.longitude, v.latitude, outline) &&
          !holes.some((ring) => insideRing(v.longitude, v.latitude, ring)),
      ),
      `point outside polygon for ${v.id} (bldg ${v.chicagoBldgId})`,
    );
  }
  const nederlander = seed.venues.find(
    (v) => v.id === "chicago-nederlander-theatre",
  );
  const orientalBuilding = seed.venues.find(
    (v) => v.id === nederlander.parentId,
  );
  assert.equal(orientalBuilding.chicagoBldgId, "814395");
  const nedEvidence = bodies.get(nederlander.evidenceHash).toString("utf8");
  assert.match(nedEvidence, /Oriental Theatre/i);
  assert.match(nedEvidence, /24\s*W/i);
  const apollo = seed.venues.find((v) => v.id === "chicago-apollo-theater");
  assert.equal(apollo.latitude, undefined);
  assert.equal(apollo.chicagoBldgId, undefined);
  const reidMapping = seed.mappings.find(
    (m) => m.collectionId === "url-039" && m.nativeId === "1370806",
  );
  assert.equal(reidMapping.decision, "ambiguous");
  assert.equal(reidMapping.venueId, null);
});

test("Boston SAM venue pins match their specific archived official City of Boston SAM address ID, street name, and coordinates", () => {
  const bostonDirect = seed.venues.filter(
    (v) => v.cityId === "boston-ma-us" && v.latitude != null,
  );
  assert.ok(bostonDirect.length >= 25);
  const samRef = seed.references.find((r) =>
    r.url.includes("Live_SAM_Address"),
  );
  assert.ok(samRef);
  const sam = JSON.parse(bodies.get(samRef.hash));
  const bySamId = new Map(
    sam.features.map((f) => [
      f.attributes.sam_address_id,
      {
        fullAddress: String(f.attributes.full_address),
        lat: Number(f.geometry.y.toFixed(7)),
        lng: Number(f.geometry.x.toFixed(7)),
      },
    ]),
  );
  assert.equal(normalizeStreetTokens("19 North Square"), "n sq");
  assert.equal(normalizeStreetTokens("19 North Sq"), "n sq");
  assert.notEqual(
    normalizeStreetTokens("19 North Square"),
    normalizeStreetTokens("19 South Square"),
  );
  assert.notEqual(
    normalizeStreetTokens("230 North Michigan Avenue"),
    normalizeStreetTokens("230 South Michigan Avenue"),
  );
  for (const v of bostonDirect) {
    assert.equal(v.pointEvidenceHash, samRef.hash, v.id);
    assert.ok(v.bostonSamId != null, `missing bostonSamId for ${v.id}`);
    const samPoint = bySamId.get(v.bostonSamId);
    assert.ok(samPoint, `missing SAM feature ${v.bostonSamId} for ${v.id}`);
    assert.equal(v.latitude, samPoint.lat, `lat mismatch for ${v.id}`);
    assert.equal(v.longitude, samPoint.lng, `lng mismatch for ${v.id}`);
    const num = (v.streetAddress.match(/^\d+/) ?? [])[0];
    assert.ok(
      num && samPoint.fullAddress.startsWith(num + " "),
      `${v.id} (${v.streetAddress}) does not match SAM ${v.bostonSamId} (${samPoint.fullAddress})`,
    );
    assert.equal(
      normalizeStreetTokens(v.streetAddress),
      normalizeStreetTokens(samPoint.fullAddress),
      `${v.id} (${v.streetAddress}) street name mismatch vs SAM ${v.bostonSamId} (${samPoint.fullAddress})`,
    );
  }
});

test("frozen TEC replay recovers base-format listing claims, preserves detail projections, rejects duplicates, and enforces street guards", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());
  await migrate(db);
  const prhConfig = {
    id: "url-099",
    sourceKey: "paulreverehouse.org",
    url: "https://www.paulreverehouse.org/events/",
    apiEndpoint:
      "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events",
    adapter: "tribe",
    group: "Boston",
    cityMarket: "Boston",
    timeZone: "America/New_York",
    categoryHints: ["museum"],
  };
  const apiUrl =
    "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events?per_page=50&page=1";
  const tecVenue = {
    id: 821,
    venue: "The Paul Revere House",
    address: "19 N Square",
    city: "Boston",
    stateprovince: "MA",
    zip: "02113",
    url: "https://www.paulreverehouse.org/venue/the-paul-revere-house/",
  };
  const tecBody = JSON.stringify({
    total: 3,
    total_pages: 1,
    events: [
      {
        id: 18091,
        title: "Craft Demo",
        url: "https://www.paulreverehouse.org/event/craft-demo/",
        start_date: "2026-12-05 11:00:00",
        end_date: "2026-12-05 15:00:00",
        venue: tecVenue,
      },
      {
        id: 18092,
        title: "Detail-Replaced Talk",
        url: "https://www.paulreverehouse.org/event/detail-talk/",
        start_date: "2026-12-06 11:00:00",
        end_date: "2026-12-06 15:00:00",
        venue: tecVenue,
      },
      {
        id: 18093,
        title: "Detail-Inherited Talk",
        url: "https://www.paulreverehouse.org/event/detail-inherited/",
        start_date: "2026-12-07 11:00:00",
        end_date: "2026-12-07 15:00:00",
        venue: tecVenue,
      },
    ],
  });
  const tecHash = createHash("sha256").update(tecBody).digest("hex");
  const detailHash = createHash("sha256").update("detail-html").digest("hex");
  const detailUrl = "https://www.paulreverehouse.org/event/detail-talk/";
  const inheritedDetailUrl =
    "https://www.paulreverehouse.org/event/detail-inherited/";
  const inheritedDetailHash = createHash("sha256")
    .update("detail-time-only-html")
    .digest("hex");

  // Base-format record emitted by eventRecord() without tribePlaceClaims has
  // generic unscoped placeClaims (namespace: null, nativeId: null).
  const baseRecord = (id, title, date = "2026-12-05") =>
    eventRecord(
      prhConfig,
      {
        id: String(id),
        title,
        url: `https://www.paulreverehouse.org/event/${id}/`,
        startDate: date,
        endDate: date,
        location: {
          venue: "The Paul Revere House",
          address: "19 N Square",
          locality: "Boston",
          region: "MA",
          postalCode: "02113",
          basis: "source venue",
        },
      },
      { url: apiUrl, jsonPath: `$.events[id=${id}]`, contentHash: tecHash },
    );
  const listing1 = baseRecord(18091, "Craft Demo", "2026-12-05");
  const listing2 = baseRecord(18092, "Detail-Replaced Talk", "2026-12-06");
  const listing3 = baseRecord(18093, "Detail-Inherited Talk", "2026-12-07");
  assert.equal(listing1.placeClaims[0].namespace, null);
  assert.equal(listing1.placeClaims[0].nativeId, null);

  const runId = "00000000-0000-0000-0000-000000000099";
  await db.query("INSERT INTO sources(id) VALUES ('paulreverehouse.org')");
  await db.query(
    "INSERT INTO collections(id,source_id,url,latest_revision) VALUES ('url-099','paulreverehouse.org',$1,'rev1')",
    [prhConfig.url],
  );
  await db.query(
    "INSERT INTO collection_revisions(collection_id,revision,config) VALUES ('url-099','rev1',$1)",
    [prhConfig],
  );
  await db.query("INSERT INTO venue_review_revisions VALUES ('r-tec','{}',now())");
  await db.query(
    `INSERT INTO venue_native_reviews
       (collection_id,publisher,namespace,native_id,label,decision,venue_id,revision,details)
       VALUES ('url-099','paulreverehouse.org','tec:paulreverehouse.org','821',
               'The Paul Revere House','accepted','paul-revere-house','r-tec',$1)`,
    [{ sourceAddresses: ["19 N Square"], sourceStreets: ["19 N Square"] }],
  );
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
       VALUES ($1,'url-099','rev1','paulreverehouse.org','complete','{"asOf":"2026-12-01"}',3,10,now(),now(),'{}')`,
    [runId],
  );
  await db.query("INSERT INTO evidence_objects(content_hash) VALUES ($1)", [
    tecHash,
  ]);
  await db.query(
    "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES ($1,11,$2),($3,21,$4)",
    [
      detailHash,
      gzipSync("detail-html"),
      inheritedDetailHash,
      gzipSync("detail-time-only-html"),
    ],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
       VALUES ($1,1,$2,'api',0,'done',1,'{}',$3),
              ($1,2,$4,'detail',1,'done',1,'{}',$5),
              ($1,3,$6,'detail',1,'done',1,'{}',$7)`,
    [
      runId,
      apiUrl,
      tecHash,
      detailUrl,
      detailHash,
      inheritedDetailUrl,
      inheritedDetailHash,
    ],
  );
  await db.query(
    `INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id)
     VALUES ($1,'18091',1,$2,'h1','url-099'),
            ($1,'18092',1,$3,'h2','url-099'),
            ($1,'18093',1,$4,'h3','url-099')`,
    [runId, listing1, listing2, listing3],
  );
  // Detail 18092 replaces placeClaims with Online via production mergeDetail.
  const [replacedEnrichment] = matchDetailBindings(
    [listing2],
    [
      eventRecord(
        prhConfig,
        {
          id: "18092",
          title: "Detail-Replaced Talk",
          url: listing2.url,
          startDate: "2026-12-06",
          endDate: "2026-12-06",
          attendanceMode: "https://schema.org/OnlineEventAttendanceMode",
          location: { "@type": "VirtualLocation", name: "Online" },
        },
        { url: detailUrl, contentHash: detailHash },
      ),
    ],
    prhConfig,
  ).enrichments;
  // Detail 18093 updates only time and inherits the listing's place and capture.
  const [inheritedEnrichment] = matchDetailBindings(
    [listing3],
    [
      eventRecord(
        prhConfig,
        {
          id: "18093",
          title: "Detail-Inherited Talk",
          url: listing3.url,
          startDate: "2026-12-07",
          endDate: "2026-12-07",
          startLocal: "2026-12-07T13:00:00",
          endLocal: "2026-12-07T14:00:00",
        },
        { url: inheritedDetailUrl, contentHash: inheritedDetailHash },
      ),
    ],
    prhConfig,
  ).enrichments;
  await db.query(
    `INSERT INTO observation_enrichments(run_id,record_key,page_id,payload,payload_hash)
     VALUES ($1,'18092',2,$2,'hd2'),($1,'18093',3,$3,'hd3')`,
    [runId, replacedEnrichment, inheritedEnrichment],
  );
  await db.query(
    `INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'d1','complete','{}')`,
    [runId],
  );

  // 1. Missing capture bytes must fail replay cleanly.
  await assert.rejects(
    replayVenueRun(db, runId),
    /Missing frozen venue capture/,
  );

  // 2. Backfill capture bytes and replay: listing (18091) AND inherited-place
  // enrichment (18093) both recover native ID 821, while detail-replaced
  // enrichment (18092) preserves its online claim.
  await db.query(
    "UPDATE evidence_objects SET byte_size=$2,content_gzip=$3 WHERE content_hash=$1",
    [tecHash, Buffer.byteLength(tecBody), gzipSync(tecBody)],
  );
  const firstReplay = await replayVenueRun(db, runId);
  assert.equal(firstReplay.restored, 2);

  const active = async () =>
    (
      await db.query(
        `SELECT id,record_key,projection,outcome,venue_id,claim->>'namespace' AS ns,claim->>'nativeId' AS nid
         FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL ORDER BY record_key`,
        [runId],
      )
    ).rows;
  const afterFirst = await active();
  assert.deepEqual(
    afterFirst.map(({ record_key, projection, outcome, venue_id, ns, nid }) => ({
      record_key,
      projection,
      outcome,
      venue_id,
      ns,
      nid,
    })),
    [
      {
        record_key: "18091",
        projection: "listing",
        outcome: "resolved",
        venue_id: "paul-revere-house",
        ns: "tec:paulreverehouse.org",
        nid: "821",
      },
      {
        record_key: "18092",
        projection: "enriched",
        outcome: "online",
        venue_id: null,
        ns: null,
        nid: null,
      },
      {
        record_key: "18093",
        projection: "enriched",
        outcome: "resolved",
        venue_id: "paul-revere-house",
        ns: "tec:paulreverehouse.org",
        nid: "821",
      },
    ],
  );

  // 3. Repeating replay is idempotent (same active row IDs).
  await replayVenueRun(db, runId);
  assert.deepEqual(await active(), afterFirst);

  // 4. Street-address guard: removing sourceStreets triggers conflict on "19 N Square"
  // vs catalogue "19 North Square"; changed street also triggers conflict.
  await db.query(
    "UPDATE venue_native_reviews SET details=$1 WHERE native_id='821'",
    [{ sourceAddresses: ["19 N Square"] }],
  );
  await db.query("SELECT resolve_venue_run($1)", [runId]);
  assert.equal(
    (await active()).find((r) => r.record_key === "18091").outcome,
    "conflict",
  );
  // Restoring sourceStreets for "19 N Square" resolves again.
  await db.query(
    "UPDATE venue_native_reviews SET details=$1 WHERE native_id='821'",
    [{ sourceAddresses: ["19 N Square"], sourceStreets: ["19 N Square"] }],
  );
  await db.query("SELECT resolve_venue_run($1)", [runId]);
  assert.equal(
    (await active()).find((r) => r.record_key === "18091").outcome,
    "resolved",
  );
  // A live claim with a changed street address ("21 N Square") conflicts.
  const movedClaim = tribePlaceClaims(
    { ...tecVenue, address: "21 N Square" },
    "tec:paulreverehouse.org",
  );
  const movedRun = "00000000-0000-0000-0000-000000000098";
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
     VALUES ($1,'url-099','rev1','paulreverehouse.org','complete','{"asOf":"2026-12-01"}',1,10,now(),now(),'{}')`,
    [movedRun],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
     VALUES ($1,1,$2,'api',0,'done',1,'{}',$3)`,
    [movedRun, apiUrl, tecHash],
  );
  await db.query(
    `INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id)
     VALUES ($1,'18099',1,$2,'hm','url-099')`,
    [
      movedRun,
      { ...listing1, sourceRecordId: "18099", placeClaims: movedClaim },
    ],
  );
  await db.query(
    `INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'dm','complete','{}')`,
    [movedRun],
  );
  assert.equal(
    (
      await db.query(
        "SELECT outcome FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL",
        [movedRun],
      )
    ).rows[0].outcome,
    "conflict",
  );

  // 5. Duplicate event IDs in a frozen TEC capture are rejected as ambiguous.
  const dupBody = JSON.stringify({
    total: 2,
    total_pages: 1,
    events: [
      { id: 18091, title: "A", venue: tecVenue },
      { id: 18091, title: "B", venue: { ...tecVenue, id: 999, venue: "Other" } },
    ],
  });
  const dupHash = createHash("sha256").update(dupBody).digest("hex");
  const dupRun = "00000000-0000-0000-0000-000000000097";
  await db.query(
    "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES ($1,$2,$3)",
    [dupHash, Buffer.byteLength(dupBody), gzipSync(dupBody)],
  );
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
       VALUES ($1,'url-099','rev1','paulreverehouse.org','complete','{"asOf":"2026-12-01"}',1,10,now(),now(),'{}')`,
    [dupRun],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
       VALUES ($1,1,$2,'api',0,'done',1,'{}',$3)`,
    [dupRun, apiUrl, dupHash],
  );
  await db.query(
    `INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id)
       VALUES ($1,'18091',1,$2,'hd1','url-099')`,
    [
      dupRun,
      {
        ...listing1,
        evidence: { ...listing1.evidence, contentHash: dupHash },
      },
    ],
  );
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'dd','complete','{}')",
    [dupRun],
  );
  await assert.rejects(
    replayVenueRun(db, dupRun),
    /Ambiguous duplicate TEC event ID/,
  );
});

test("latest batch replay isolates a missing-capture TEC failure, skips non-API rows, and replays later candidates", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());
  await migrate(db);

  const mkConfig = (id, sourceKey, apiEndpoint) => ({
    id,
    sourceKey,
    url: `https://${sourceKey}/events/`,
    apiEndpoint,
    adapter: "tribe",
    group: "Boston",
    cityMarket: "Boston",
    timeZone: "America/New_York",
    categoryHints: ["museum"],
  });
  const badCfg = mkConfig(
    "url-991",
    "broken-tec.example",
    "https://broken-tec.example/wp-json/tribe/events/v1/events",
  );
  const goodCfg = {
    ...mkConfig(
      "url-099",
      "paulreverehouse.org",
      "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events",
    ),
    // Empty apiFormat takes the default TEC parser path and must match in --latest.
    apiFormat: "",
  };
  const badRunId = "00000000-0000-0000-0000-000000000001";
  const goodRunId = "00000000-0000-0000-0000-000000000002";
  const goodApiUrl =
    "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events?per_page=50&page=1";
  const goodBody = JSON.stringify({
    total: 1,
    total_pages: 1,
    events: [
      {
        id: 28091,
        title: "Craft Demo",
        url: "https://www.paulreverehouse.org/event/28091/",
        start_date: "2026-12-05 11:00:00",
        venue: {
          id: 821,
          venue: "The Paul Revere House",
          address: "19 N Square",
          city: "Boston",
          stateprovince: "MA",
          zip: "02113",
        },
      },
    ],
  });
  const goodHash = createHash("sha256").update(goodBody).digest("hex");
  const missingBody = JSON.stringify({
    total: 1,
    total_pages: 1,
    events: [
      {
        id: 1,
        title: "Recovered",
        url: "https://broken-tec.example/event/1/",
        start_date: "2026-12-05 10:00:00",
        venue: { id: 42, venue: "Some Hall", city: "Boston", stateprovince: "MA" },
      },
    ],
  });
  const missingHash = createHash("sha256").update(missingBody).digest("hex");
  const htmlHash = createHash("sha256").update("<html>listing</html>").digest("hex");

  await db.query(
    "INSERT INTO sources(id) VALUES ('broken-tec.example'),('paulreverehouse.org')",
  );
  for (const cfg of [badCfg, goodCfg]) {
    await db.query(
      "INSERT INTO collections(id,source_id,url,latest_revision) VALUES ($1,$2,$3,'rev1')",
      [cfg.id, cfg.sourceKey, cfg.url],
    );
    await db.query(
      "INSERT INTO collection_revisions(collection_id,revision,config) VALUES ($1,'rev1',$2)",
      [cfg.id, cfg],
    );
  }
  await db.query("INSERT INTO venue_review_revisions VALUES ('r-batch','{}',now())");
  await db.query(
    `INSERT INTO venue_native_reviews
      (collection_id,publisher,namespace,native_id,label,decision,venue_id,revision,details)
     VALUES ('url-099','paulreverehouse.org','tec:paulreverehouse.org','821',
             'The Paul Revere House','accepted','paul-revere-house','r-batch',$1)`,
    [{ sourceAddresses: ["19 N Square"], sourceStreets: ["19 N Square"] }],
  );
  await db.query("INSERT INTO evidence_objects(content_hash) VALUES ($1)", [
    missingHash,
  ]);
  await db.query(
    "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES ($1,$2,$3),($4,$5,$6)",
    [
      goodHash,
      Buffer.byteLength(goodBody),
      gzipSync(goodBody),
      htmlHash,
      20,
      gzipSync("<html>listing</html>"),
    ],
  );

  // Lower-UUID candidate: already indexed with generic claims, missing capture bytes.
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
     VALUES ($1,'url-991','rev1','broken-tec.example','complete','{"asOf":"2026-12-01"}',1,5,now(),now(),'{}')`,
    [badRunId],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
     VALUES ($1,1,$2,'api',0,'done',1,'{}',$3)`,
    [badRunId, badCfg.apiEndpoint, missingHash],
  );
  const badRecord = eventRecord(
    badCfg,
    {
      id: "1",
      title: "Broken",
      url: "https://broken-tec.example/event/1/",
      startDate: "2026-12-05",
      location: { venue: "Some Hall", basis: "source venue" },
    },
    { url: badCfg.apiEndpoint, jsonPath: "$.events[id=1]", contentHash: missingHash },
  );
  await db.query(
    "INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id) VALUES ($1,'1',1,$2,'hb','url-991')",
    [badRunId, badRecord],
  );
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'db1','complete','{}')",
    [badRunId],
  );

  // Higher-UUID candidate: already indexed with generic claims on an API page +
  // an excluded non-API HTML listing row on page 2.
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
     VALUES ($1,'url-099','rev1','paulreverehouse.org','complete','{"asOf":"2026-12-01"}',2,5,now(),now(),'{}')`,
    [goodRunId],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
     VALUES ($1,1,$2,'api',0,'done',1,'{}',$3),
            ($1,2,'https://www.paulreverehouse.org/events/','listing',0,'done',1,'{}',$4)`,
    [goodRunId, goodApiUrl, goodHash, htmlHash],
  );
  const goodApiRecord = eventRecord(
    goodCfg,
    {
      id: "28091",
      title: "Craft Demo",
      url: "https://www.paulreverehouse.org/event/28091/",
      startDate: "2026-12-05",
      location: {
        venue: "The Paul Revere House",
        address: "19 N Square",
        locality: "Boston",
        region: "MA",
        postalCode: "02113",
        basis: "source venue",
      },
    },
    { url: goodApiUrl, jsonPath: "$.events[id=28091]", contentHash: goodHash },
  );
  const nonApiRecord = eventRecord(
    goodCfg,
    {
      id: "html-1",
      title: "HTML Listing",
      url: "https://www.paulreverehouse.org/event/html-1/",
      startDate: "2026-12-05",
      location: { venue: "Unknown HTML Venue", basis: "scraped" },
    },
    { url: "https://www.paulreverehouse.org/events/", contentHash: htmlHash },
  );
  await db.query(
    `INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id)
     VALUES ($1,'28091',1,$2,'hg1','url-099'),($1,'html-1',2,$3,'hg2','url-099')`,
    [goodRunId, goodApiRecord, nonApiRecord],
  );
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'dg1','complete','{}')",
    [goodRunId],
  );

  // Batch replay isolates badRunId failure and still replays goodRunId cleanly.
  const batch = await runLatestVenueReplay(db);
  assert.equal(batch.failures.length, 1);
  assert.equal(batch.failures[0].run, badRunId);
  assert.match(batch.failures[0].error, /Missing frozen venue capture/);
  assert.equal(batch.reports.length, 1);
  assert.equal(batch.reports[0].run, goodRunId);
  assert.equal(batch.reports[0].restored, 1);

  const goodRows = (
    await db.query(
      `SELECT record_key,outcome,venue_id,claim->>'namespace' AS ns,claim->>'nativeId' AS nid
       FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL ORDER BY record_key`,
      [goodRunId],
    )
  ).rows;
  assert.deepEqual(goodRows, [
    {
      record_key: "28091",
      outcome: "resolved",
      venue_id: "paul-revere-house",
      ns: "tec:paulreverehouse.org",
      nid: "821",
    },
    {
      record_key: "html-1",
      outcome: "unresolved",
      venue_id: null,
      ns: null,
      nid: null,
    },
  ]);

  // Next batch run skips already-replayed goodRunId and only retries badRunId.
  const retry = await runLatestVenueReplay(db);
  assert.equal(retry.reports.length, 0);
  assert.deepEqual(
    retry.failures.map((f) => f.run),
    [badRunId],
  );

  // Backfill badRunId capture bytes: retry succeeds and the following batch is empty.
  await db.query(
    "UPDATE evidence_objects SET byte_size=$2,content_gzip=$3 WHERE content_hash=$1",
    [missingHash, Buffer.byteLength(missingBody), gzipSync(missingBody)],
  );
  const recovered = await runLatestVenueReplay(db);
  assert.equal(recovered.failures.length, 0);
  assert.equal(recovered.reports.length, 1);
  assert.equal(recovered.reports[0].run, badRunId);
  assert.equal(recovered.reports[0].restored, 1);
  const settled = await runLatestVenueReplay(db);
  assert.deepEqual(settled, { reports: [], failures: [] });
});

test("upgrading from migration 014 through 016 refreshes enriched assignments that inherited a previously replayed listing capture", async (t) => {
  const url = await disposableDatabase(t);
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());

  const mig014 = await mkdtemp(join(tmpdir(), "events-mig-014-"));
  t.after(() => rm(mig014, { recursive: true, force: true }));
  await cp(MIGRATIONS_DIR, mig014, { recursive: true });
  await rm(join(mig014, "015_inherited_replay_claims.sql"));
  await rm(join(mig014, "016_refresh_inherited_replay_runs.sql"));
  await migrate(db, { dir: mig014 });

  const cfg = {
    id: "url-099",
    sourceKey: "paulreverehouse.org",
    url: "https://www.paulreverehouse.org/events/",
    apiEndpoint:
      "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events",
    adapter: "tribe",
    group: "Boston",
    cityMarket: "Boston",
    timeZone: "America/New_York",
    categoryHints: ["museum"],
  };
  const runId = "00000000-0000-0000-0000-000000000014";
  const apiUrl =
    "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events?per_page=50&page=1";
  const detailUrl = "https://www.paulreverehouse.org/event/38091/";
  const apiBody = JSON.stringify({
    total: 1,
    total_pages: 1,
    events: [
      {
        id: 38091,
        title: "Partial Then Enriched",
        url: detailUrl,
        start_date: "2026-12-05 11:00:00",
        venue: {
          id: 821,
          venue: "The Paul Revere House",
          address: "19 N Square",
          city: "Boston",
          stateprovince: "MA",
          zip: "02113",
        },
      },
    ],
  });
  const apiHash = createHash("sha256").update(apiBody).digest("hex");
  const detailHash = createHash("sha256").update("time-detail").digest("hex");
  const listing = eventRecord(
    cfg,
    {
      id: "38091",
      title: "Partial Then Enriched",
      url: detailUrl,
      startDate: "2026-12-05",
      endDate: "2026-12-05",
      location: {
        venue: "The Paul Revere House",
        address: "19 N Square",
        locality: "Boston",
        region: "MA",
        postalCode: "02113",
        basis: "source venue",
      },
    },
    { url: apiUrl, jsonPath: "$.events[id=38091]", contentHash: apiHash },
  );

  await db.query("INSERT INTO sources(id) VALUES ('paulreverehouse.org')");
  await db.query(
    "INSERT INTO collections(id,source_id,url,latest_revision) VALUES ('url-099','paulreverehouse.org',$1,'rev1')",
    [cfg.url],
  );
  await db.query(
    "INSERT INTO collection_revisions(collection_id,revision,config) VALUES ('url-099','rev1',$1)",
    [cfg],
  );
  await db.query("INSERT INTO venue_review_revisions VALUES ('r14','{}',now())");
  await db.query(
    `INSERT INTO venue_native_reviews
      (collection_id,publisher,namespace,native_id,label,decision,venue_id,revision,details)
     VALUES ('url-099','paulreverehouse.org','tec:paulreverehouse.org','821',
             'The Paul Revere House','accepted','paul-revere-house','r14',$1)`,
    [{ sourceAddresses: ["19 N Square"], sourceStreets: ["19 N Square"] }],
  );
  await db.query(
    "INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES ($1,$2,$3),($4,11,$5)",
    [apiHash, Buffer.byteLength(apiBody), gzipSync(apiBody), detailHash, gzipSync("time-detail")],
  );
  await db.query(
    `INSERT INTO extraction_runs(id,collection_id,config_revision,source_key,status,options,requests,active_ms,created_at,journal_updated_at,origin)
     VALUES ($1,'url-099','rev1','paulreverehouse.org','partial','{"asOf":"2026-12-01"}',1,5,now(),now(),'{}')`,
    [runId],
  );
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
     VALUES ($1,1,$2,'api',0,'done',1,'{}',$3)`,
    [runId, apiUrl, apiHash],
  );
  await db.query(
    "INSERT INTO source_observations(run_id,record_key,page_id,payload,payload_hash,collection_id) VALUES ($1,'38091',1,$2,'h1','url-099')",
    [runId, listing],
  );
  // First receipt (partial listing) followed by replay under migration 014.
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'d1','partial','{}')",
    [runId],
  );
  const replayed = await runLatestVenueReplay(db);
  assert.equal(replayed.reports.length, 1);

  // Later receipt adds a time-only detail enrichment that inherits listing place.
  const [enriched] = matchDetailBindings(
    [listing],
    [
      eventRecord(
        cfg,
        {
          id: "38091",
          title: "Partial Then Enriched",
          url: detailUrl,
          startDate: "2026-12-05",
          endDate: "2026-12-05",
          startLocal: "2026-12-05T11:00:00",
          endLocal: "2026-12-05T15:00:00",
        },
        { url: detailUrl, contentHash: detailHash },
      ),
    ],
    cfg,
  ).enrichments;
  await db.query(
    `INSERT INTO run_pages(run_id,page_id,url,kind,depth,state,tries,meta,content_hash)
     VALUES ($1,2,$2,'detail',1,'done',1,'{}',$3)`,
    [runId, detailUrl, detailHash],
  );
  await db.query(
    "INSERT INTO observation_enrichments(run_id,record_key,page_id,payload,payload_hash) VALUES ($1,'38091',2,$2,'hd')",
    [runId, enriched],
  );
  await db.query(
    "INSERT INTO import_receipts(run_id,digest,run_status,counts) VALUES ($1,'d2','complete','{}')",
    [runId],
  );

  // Under migration 014, the enriched assignment stopped using the saved replay claim.
  const under014 = (
    await db.query(
      "SELECT projection,outcome,claim->>'namespace' AS ns,claim->>'nativeId' AS nid FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL",
      [runId],
    )
  ).rows[0];
  assert.equal(under014.projection, "enriched");
  assert.equal(under014.ns, null);
  assert.equal(under014.nid, null);

  // Applying migrations 015 + 016 automatically refreshes the stored assignment.
  assert.deepEqual((await migrate(db)).applied, [
    "015_inherited_replay_claims.sql",
    "016_refresh_inherited_replay_runs.sql",
  ]);
  const after016 = (
    await db.query(
      "SELECT projection,outcome,venue_id,claim->>'namespace' AS ns,claim->>'nativeId' AS nid FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL",
      [runId],
    )
  ).rows[0];
  assert.deepEqual(after016, {
    projection: "enriched",
    outcome: "resolved",
    venue_id: "paul-revere-house",
    ns: "tec:paulreverehouse.org",
    nid: "821",
  });
});
