import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registry } from "../src/registry.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { parseDetail } from "../src/adapters/detail.mjs";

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
  }
  const visitHouston = configs.filter(
    (c) => c.url === "https://www.visithoustontexas.com/events/",
  );
  assert.equal(visitHouston.length, 1);
  assert.equal(visitHouston[0].id, "url-043");
});

test("Houston city discovery config preserves venue layers, search queries, venue seed labels, and valid collection links", async () => {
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

  const matchSeed = discovery.venueSeeds.find((s) => s.collectionId === "url-104");
  assert.deepEqual(matchSeed.virtualLocations, ["Virtual Event"]);
  assert.deepEqual(matchSeed.onsiteRooms, [
    "Gallery",
    "Matchbox 1",
    "Matchbox 2",
    "Matchbox 3",
    "Matchbox 4",
  ]);
  const whiteOakSeed = discovery.venueSeeds.find(
    (s) => s.collectionId === "url-110",
  );
  assert.equal(whiteOakSeed.listingFormat, "ticketweb");
});

test("imported Houston path-matched detail discovery strips fragments, deduplicates resolved links, and keeps exact detail URL identity", async () => {
  const configs = await registry();
  const byId = new Map(configs.map((c) => [c.id, c]));

  const matchConfig = byId.get("url-104");
  const matchParsed = parseDocument({
    url: matchConfig.url,
    config: matchConfig,
    html: `<html><body><main>
      <a href="/events/2026/root-relative-concert">Root-Relative Concert</a>
      <a href="../events/2026/end-year-concert">Dot-Dot Relative Concert</a>
      <a href="//matchouston.org/events/2026/end-year-concert#tickets">Protocol-Relative With Fragment</a>
      <a href="https://matchouston.org/events/2026/end-year-concert">Absolute Duplicate Concert</a>
      <a href="https://other.example/events/2026/off-host-concert">Off-Host Concert</a>
    </main></body></html>`,
  });
  assert.deepEqual(
    matchParsed.nextRequests.map((r) => r.url),
    [
      "https://matchouston.org/events/2026/root-relative-concert",
      "https://matchouston.org/events/2026/end-year-concert",
    ],
  );

  const cmhConfig = byId.get("url-118");
  const cmhParsed = parseDocument({
    url: cmhConfig.url,
    config: cmhConfig,
    html: `<html><body><main>
      <a href="/events#top">Self Link With Fragment</a>
      <a href="https://www.cmhouston.org/events/science-saturday">Canonical Event</a>
      <a href="/events/science-saturday#tickets">Canonical Event Fragment Duplicate</a>
      <a href="/events/science-saturday?performance=matinee#tickets">Query-Bearing Performance With Fragment</a>
      <a href="/events/toddler-takeover?ref=calendar">Excluded Query Without Slash</a>
      <a href="/events/toddler-takeover/?ref=calendar">Excluded Query With Slash</a>
      <a href="https://www.cmhouston.org/events/spring-golf-classic?utm=1">Excluded Absolute</a>
      <a href="https://other.example/events/science-saturday">Off-Host Event</a>
    </main></body></html>`,
  });
  const queuedUrls = cmhParsed.nextRequests.map((r) => r.url);
  assert.deepEqual(queuedUrls, [
    "https://www.cmhouston.org/events/science-saturday",
    "https://www.cmhouston.org/events/science-saturday?performance=matinee",
  ]);

  const detailHtml = `<html><head><script type="application/ld+json">${JSON.stringify([
    {
      "@context": "https://schema.org",
      "@type": "Event",
      name: "Science Saturday",
      url: "https://www.cmhouston.org/events/science-saturday",
      startDate: "2026-12-19T10:00:00-06:00",
      endDate: "2026-12-19T14:00:00-06:00",
      location: {
        "@type": "Place",
        name: "Children's Museum Houston",
        address: {
          "@type": "PostalAddress",
          streetAddress: "1500 Binz Street",
          addressLocality: "Houston",
          addressRegion: "TX",
        },
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "Event",
      name: "Science Saturday (Matinee)",
      url: "https://www.cmhouston.org/events/science-saturday?performance=matinee",
      startDate: "2026-12-19T13:00:00-06:00",
      endDate: "2026-12-19T15:00:00-06:00",
      location: {
        "@type": "Place",
        name: "Children's Museum Houston",
      },
    },
  ])}</script></head><body><main><h1>Science Saturday</h1></main></body></html>`;

  const fromCanonical = parseDetail({
    html: detailHtml,
    url: queuedUrls[0],
    config: cmhConfig,
  });
  const fromQuery = parseDetail({
    html: detailHtml,
    url: queuedUrls[1],
    config: cmhConfig,
  });
  assert.deepEqual(
    fromCanonical.records.map((r) => ({ title: r.title, url: r.url })),
    [
      {
        title: "Science Saturday",
        url: "https://www.cmhouston.org/events/science-saturday",
      },
    ],
  );
  assert.deepEqual(
    fromQuery.records.map((r) => ({ title: r.title, url: r.url })),
    [
      {
        title: "Science Saturday (Matinee)",
        url: "https://www.cmhouston.org/events/science-saturday?performance=matinee",
      },
    ],
  );
});
