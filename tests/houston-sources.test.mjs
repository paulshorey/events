import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registry } from "../src/registry.mjs";
import { parseDocument } from "../src/adapters/document.mjs";

const EXPECTED_HOUSTON_URLS = {
  "url-103": "https://www.discoverygreen.com/upcoming-events/",
  "url-104": "https://matchouston.org/calendar/list",
  "url-105": "https://houstonarboretum.org/events/list/",
  "url-106": "https://camh.org/event-calendar/",
  "url-107":
    "https://calendar.houstonlibrary.org/ical_subscribe.php?src=p&cid=15272",
  "url-108": "https://calendar.houstonlibrary.org/calendar/events",
  "url-109": "https://www.mcgonigels.com/Shows/",
  "url-110": "https://whiteoakmusichall.com/",
  "url-111": "https://houstonsymphony.org/performance-calendar/",
  "url-112": "https://performingartshouston.org/events/",
  "url-113": "https://downtownhouston.org/calendar",
  "url-114": "https://www.archwaygallery.com/music--dance--literary.html",
  "url-115": "https://levyparkhouston.org/events-calendar/list/?ical=1",
  "url-116": "https://memorialparkconservancy.org/visit/event-calendar/",
  "url-117": "https://www.thehobbycenter.org/events/list/?ical=1",
  "url-118": "https://www.cmhouston.org/events",
};

const EXPECTED_SEED_NAMES = {
  "url-103": "Discovery Green",
  "url-104": "MATCH",
  "url-105": "Houston Arboretum & Nature Center",
  "url-106": "Contemporary Arts Museum Houston",
  "url-109": "McGonigel’s Mucky Duck",
  "url-110": "White Oak Music Hall",
  "url-114": "Archway Gallery",
  "url-115": "Levy Park",
  "url-117": "Hobby Center for the Performing Arts",
  "url-118": "Children's Museum Houston",
};

test("imported events-houston calendars are registered without duplicating Visit Houston", async () => {
  const configs = await registry();
  const imported = configs.filter((c) => c.origin === "events-houston-import");
  assert.equal(imported.length, 16);
  assert.deepEqual(
    Object.fromEntries(imported.map((c) => [c.id, c.url])),
    EXPECTED_HOUSTON_URLS,
  );
  for (const entry of imported) {
    assert.equal(entry.group, "Houston");
    assert.equal(entry.cityMarket, "Houston");
    assert.equal(entry.timeZone, "America/Chicago");
    assert.equal(entry.enabled, false);
    assert.equal(entry.validationStatus, "needs-validation");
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
  assert.deepEqual(
    Object.fromEntries(discovery.venueSeeds.map((s) => [s.collectionId, s.name])),
    EXPECTED_SEED_NAMES,
  );
  for (const seed of discovery.venueSeeds) {
    const entry = byId.get(seed.collectionId);
    assert.ok(entry, `Missing registry entry ${seed.collectionId}`);
    assert.equal(entry.group, "Houston");
    assert.match(seed.website, /^https:\/\//);
    assert.equal(
      new URL(seed.website).hostname,
      new URL(entry.url).hostname,
      `Seed website host must match registry host for ${seed.collectionId}`,
    );
  }
});

test("imported Houston detailPattern regexes match relative and absolute same-site links while rejecting excluded slugs and off-host links", async () => {
  const configs = await registry();
  const byId = new Map(configs.map((c) => [c.id, c]));

  const matchConfig = byId.get("url-104");
  const matchParsed = parseDocument({
    url: matchConfig.url,
    config: matchConfig,
    html: `<html><body><main>
      <a href="/events/2026/relative-concert">Relative Concert</a>
      <a href="https://matchouston.org/events/2026/end-year-concert">Absolute Concert</a>
      <a href="https://other.example/events/2026/off-host-concert">Off-Host Concert</a>
    </main></body></html>`,
  });
  assert.deepEqual(
    matchParsed.nextRequests.map((r) => r.url),
    [
      "https://matchouston.org/events/2026/relative-concert",
      "https://matchouston.org/events/2026/end-year-concert",
    ],
  );

  const cmhConfig = byId.get("url-118");
  const cmhParsed = parseDocument({
    url: cmhConfig.url,
    config: cmhConfig,
    html: `<html><body><main>
      <a href="https://www.cmhouston.org/events/winter-wonderweek">Absolute Event</a>
      <a href="/events/science-saturday?ref=calendar">Relative Event With Query</a>
      <a href="/events/toddler-takeover?ref=calendar">Excluded Query Without Slash</a>
      <a href="/events/toddler-takeover/?ref=calendar">Excluded Query With Slash</a>
      <a href="https://www.cmhouston.org/events/spring-golf-classic?utm=1">Excluded Absolute</a>
      <a href="https://other.example/events/winter-wonderweek">Off-Host Event</a>
    </main></body></html>`,
  });
  assert.deepEqual(
    cmhParsed.nextRequests.map((r) => r.url),
    [
      "https://www.cmhouston.org/events/winter-wonderweek",
      "https://www.cmhouston.org/events/science-saturday?ref=calendar",
    ],
  );
});
