import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

const reviewUrl = new URL("../sources/venue-reviews.json", import.meta.url);
const seed = JSON.parse(await readFile(reviewUrl));
const bodies = new Map();

for (const reference of seed.references) {
  const body = gunzipSync(await readFile(new URL(reference.path, reviewUrl)));
  assert.equal(createHash("sha256").update(body).digest("hex"), reference.hash);
  assert.equal(body.byteLength, reference.bytes);
  bodies.set(reference.hash, body);
}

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
  assert.equal(native("1258").decision, "ambiguous");
  const gallery = venues.get(native("461").venueId);
  assert.notEqual(gallery.id, venues.get(native("464").venueId).id);
  assert.equal(gallery.latitude, undefined);
  assert.equal(venues.get(gallery.parentId).precision, "building");
});
