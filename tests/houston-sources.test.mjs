import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registry } from "../src/registry.mjs";

test("imported events-houston calendars are registered without duplicating Visit Houston", async () => {
  const configs = await registry();
  const imported = configs.filter((c) => c.origin === "events-houston-import");
  assert.equal(imported.length, 16);
  assert.deepEqual(
    imported.map((c) => c.id),
    Array.from({ length: 16 }, (_, i) => `url-${String(103 + i).padStart(3, "0")}`),
  );
  for (const entry of imported) {
    assert.equal(entry.group, "Houston");
    assert.equal(entry.cityMarket, "Houston");
    assert.equal(entry.timeZone, "America/Chicago");
    assert.equal(entry.enabled, false);
    assert.match(
      await readFile(new URL(`../${entry.script}`, import.meta.url), "utf8"),
      new RegExp(`scraperMain\\('${entry.id}'`),
    );
  }
  const visitHouston = configs.filter(
    (c) => c.url === "https://www.visithoustontexas.com/events/",
  );
  assert.equal(visitHouston.length, 1);
  assert.equal(visitHouston[0].id, "url-043");
});

test("Houston city discovery config preserves venue layers, search queries, and valid collection links", async () => {
  const configs = await registry();
  const byId = new Map(configs.map((c) => [c.id, c]));
  const discovery = JSON.parse(
    await readFile(
      new URL("../sources/city-discovery/houston.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(discovery.cityId, "houston-tx-us");
  assert.equal(discovery.group, "Houston");
  assert.equal(discovery.timeZone, "America/Chicago");
  assert.deepEqual(discovery.center, [29.7604, -95.3698]);
  assert.equal(discovery.radiusMiles, 30);
  assert.equal(discovery.municipalVenueLayers.length, 2);
  assert.equal(discovery.overpassEndpoints.length, 3);
  assert.equal(discovery.searchQueries.length, 5);
  assert.equal(discovery.venueSeeds.length, 10);

  for (const layer of discovery.municipalVenueLayers) {
    assert.match(layer.url, /^https:\/\//);
    assert.ok(layer.nameField);
  }
  for (const match of discovery.existingRegistryMatches) {
    const entry = byId.get(match.collectionId);
    assert.ok(entry, `Missing registry entry ${match.collectionId}`);
    assert.equal(entry.url, match.url);
  }
  for (const seed of discovery.venueSeeds) {
    const entry = byId.get(seed.collectionId);
    assert.ok(entry, `Missing registry entry ${seed.collectionId}`);
    assert.equal(entry.group, "Houston");
    assert.match(seed.website, /^https:\/\//);
  }
});
