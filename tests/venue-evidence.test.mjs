import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { connect, migrate } from "../src/storage/postgres.mjs";
import { applyVenueReviews } from "../src/storage/venue-reviews.mjs";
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

test("City of Chicago footprint pins fall inside their archived official building polygons", () => {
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
});

test("Boston SAM venue pins match their archived official City of Boston SAM coordinates", () => {
  const bostonDirect = seed.venues.filter(
    (v) => v.cityId === "boston-ma-us" && v.latitude != null,
  );
  assert.ok(bostonDirect.length >= 25);
  const samRef = seed.references.find((r) =>
    r.url.includes("Live_SAM_Address"),
  );
  assert.ok(samRef);
  const sam = JSON.parse(bodies.get(samRef.hash));
  const points = sam.features.map((f) => ({
    lat: Number(f.geometry.y.toFixed(7)),
    lng: Number(f.geometry.x.toFixed(7)),
  }));
  for (const v of bostonDirect) {
    assert.equal(v.pointEvidenceHash, samRef.hash, v.id);
    assert.ok(
      points.some((p) => p.lat === v.latitude && p.lng === v.longitude),
      `missing SAM coordinate match for ${v.id}`,
    );
  }
});
