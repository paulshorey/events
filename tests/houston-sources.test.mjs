import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry } from "../src/registry.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { parseDetail } from "../src/adapters/detail.mjs";
import { Journal } from "../src/storage/journal.mjs";
import { work, optionsFor, parseApi } from "../src/worker.mjs";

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

const SAMPLE_LEVY_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Levy Park//Fixture//EN",
  "BEGIN:VEVENT",
  "UID:levy-yoga-2026-12-20@levyparkhouston.org",
  "DTSTART;TZID=America/Chicago:20261220T090000",
  "DTEND;TZID=America/Chicago:20261220T100000",
  "SUMMARY:Morning Yoga at Levy Park",
  "LOCATION:Levy Park, 3801 Eastside St, Houston, TX 77098",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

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

test("imported Houston path-matched detail discovery strips fragments, guards self-links, preserves legacy raw-href matching, and keeps exact detail URL identity", async () => {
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

  // Legacy sources without detailPatternTarget continue testing raw href values.
  const legacyParsed = parseDocument({
    url: matchConfig.url,
    config: { ...matchConfig, detailPatternTarget: undefined },
    html: `<html><body><main>
      <a href="/events/2026/root-relative-concert">Root-Relative Concert</a>
      <a href="https://matchouston.org/events/2026/end-year-concert">Absolute Concert</a>
    </main></body></html>`,
  });
  assert.deepEqual(
    legacyParsed.nextRequests.map((r) => r.url),
    ["https://matchouston.org/events/2026/root-relative-concert"],
  );

  const cmhConfig = byId.get("url-118");
  // Self-link guard exercised on a current URL whose pathname itself matches detailPattern.
  const selfLinkParsed = parseDocument({
    url: "https://www.cmhouston.org/events/science-saturday",
    config: cmhConfig,
    html: `<html><body><main>
      <a href="/events/science-saturday#top">Self Link Matching Pattern</a>
      <a href="/events/other-show#info">Other Event</a>
    </main></body></html>`,
  });
  assert.deepEqual(
    selfLinkParsed.nextRequests.map((r) => r.url),
    ["https://www.cmhouston.org/events/other-show"],
  );

  const cmhParsed = parseDocument({
    url: cmhConfig.url,
    config: cmhConfig,
    html: `<html><body><main>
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

const EMPTY_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Houston Public Library//Fixture//EN",
  "END:VCALENDAR",
  "",
].join("\r\n");

test("unconfigured Houston iCalendar feeds stay non-complete across ordinary runs, empty feeds, and probation until qualified, while url-045 remains complete", async (t) => {
  const configs = await registry();
  const hplIcs = configs.find((c) => c.id === "url-107");
  const levy = configs.find((c) => c.id === "url-115");
  const houstonCity = configs.find((c) => c.id === "url-045");

  // Direct parseIcs assertions: unconfigured feed is non-terminal/unverified;
  // explicit api-query coverage opt-in (even without quality) is terminal/api-query.
  const unconfiguredParsed = parseApi(
    SAMPLE_LEVY_ICS,
    levy.entrypoints[0].url,
    levy,
    {},
  );
  assert.equal(unconfiguredParsed.terminal, false);
  assert.equal(unconfiguredParsed.coverage, "unverified");
  const apiQueryOptIn = parseApi(
    SAMPLE_LEVY_ICS,
    levy.entrypoints[0].url,
    { ...levy, coverage: "api-query" },
    {},
  );
  assert.equal(apiQueryOptIn.terminal, true);
  assert.equal(apiQueryOptIn.coverage, "api-query");

  const dir = await mkdtemp(join(tmpdir(), "events-houston-ics-"));
  let now = 1_800_000_000_000;
  const j = new Journal(":memory:", () => now);
  t.after(() => {
    j.close();
    return rm(dir, { recursive: true, force: true });
  });

  j.register([hplIcs, levy, houstonCity]);
  const capture = { path: "/saved/feed.ics", hash: "fixture-ics" };
  const serving = (url, body = SAMPLE_LEVY_ICS) => () => ({
    fetch: async () => ({ body, url, capture }),
    close: async () => {},
  });
  const runOnce = async (config, { body = SAMPLE_LEVY_ICS, build = "test-build" } = {}) => {
    now += 1000;
    const job = j.enqueue(
      config.id,
      optionsFor(config, { asOf: "2026-12-11" }, build),
    );
    const [result] = await work(j, {
      root: dir,
      build,
      transportFactory: serving(config.entrypoints[0].url, body),
    });
    return { runId: job.runId, result, run: j.run(job.runId) };
  };

  // Valid empty VCALENDAR on an unconfigured feed ends in repair_needed (never complete).
  const emptyFeed = await runOnce(hplIcs, { body: EMPTY_ICS });
  assert.equal(emptyFeed.result.status, "repair_needed");
  assert.equal(emptyFeed.run.error.code, "no_event_contract_found");
  assert.equal(j.collection(hplIcs.id).last_complete, null);

  // Configured City of Houston feed still completes normally.
  const cityRun = await runOnce(houstonCity);
  assert.equal(cityRun.result.status, "complete");
  assert.equal(cityRun.run.result.quality.status, "passed");

  // Unconfigured Levy Park feed stays partial on an ordinary run and never sets last_complete.
  const ordinary = await runOnce(levy);
  assert.equal(ordinary.result.status, "partial");
  assert.equal(ordinary.run.result.quality.status, "unconfigured");
  assert.equal(j.collection(levy.id).last_complete, null);

  // Resuming the open ticket's evidence run keeps it partial and open.
  const ticket = j.repairs().find((r) => r.collection_id === levy.id);
  assert.equal(ticket.status, "open");
  now += 1000;
  j.resume(ordinary.runId, { maxPages: 200 });
  const [resumed] = await work(j, {
    root: dir,
    build: "test-build",
    transportFactory: serving(levy.entrypoints[0].url),
  });
  assert.equal(resumed.status, "partial");
  assert.equal(
    j.repairs().find((r) => r.id === ticket.id).status,
    "open",
  );

  // Claiming and placing the unconfigured feed on fresh probation still cannot close it after two runs.
  const claim1 = j.claimRepair(ticket.id, "engineer");
  j.probation(ticket.id, claim1.token, "test-build");
  const prob1 = await runOnce(levy);
  assert.equal(prob1.result.status, "partial");
  assert.equal(
    j.repairs().find((r) => r.id === ticket.id).status,
    "open",
  );
  const claim2 = j.claimRepair(ticket.id, "engineer");
  j.probation(ticket.id, claim2.token, "test-build");
  const prob2 = await runOnce(levy);
  assert.equal(prob2.result.status, "partial");
  assert.deepEqual(j.resolveRepairs("test-build"), []);
  assert.equal(j.collection(levy.id).last_complete, null);

  // Once a quality policy is configured on a new revision, two passing runs close probation.
  const qualifiedLevy = {
    ...levy,
    quality: {
      scope: "levy-park-ics-v1",
      minRecords: 1,
      minCoverage: { startBoundary: 1, endBoundary: 1, textLocation: 1 },
      maxRejectedRate: 0,
    },
  };
  j.register([qualifiedLevy]);
  const claim3 = j.claimRepair(ticket.id, "engineer");
  j.probation(ticket.id, claim3.token, "test-build");
  const pass1 = await runOnce(qualifiedLevy);
  const pass2 = await runOnce(qualifiedLevy);
  assert.equal(pass1.result.status, "complete");
  assert.equal(pass1.run.result.quality.status, "passed");
  assert.equal(pass2.result.status, "complete");
  assert.equal(pass2.run.result.quality.status, "passed");
  assert.deepEqual(j.resolveRepairs("test-build"), [ticket.id]);
  assert.equal(
    j.repairs().find((r) => r.id === ticket.id).status,
    "closed",
  );
});
