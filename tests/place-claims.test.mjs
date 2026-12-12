import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chicagoPlaceClaims,
  tribePlaceClaims,
} from "../src/place-claims.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { assessQuality } from "../src/quality.mjs";
import { registry } from "../src/registry.mjs";
import { eventRecord, recordFromJsonLd } from "../src/records.mjs";
import { matchDetailBindings } from "../src/event-fields.mjs";
import { Journal } from "../src/storage/journal.mjs";
import { work, optionsFor } from "../src/worker.mjs";

const config = {
  id: "url-096",
  sourceKey: "events.uchicago.edu",
  url: "https://events.uchicago.edu/",
  group: "Chicago",
  categoryHints: [],
};
const facts = {
  id: "talk",
  title: "Library talk",
  url: "https://events.uchicago.edu/event/7",
  startDate: "2026-12-08",
  endDate: "2026-12-08",
};
const listing = { url: config.url };
const detail = { url: facts.url };
const hall = {
  name: "Hall",
  streetAddress: "1 Main St",
  locality: "Chicago",
  geo: { latitude: 41.79, longitude: -87.6 },
};
const studio = {
  name: "Studio",
  streetAddress: "2 Main St",
  locality: "Chicago",
};
const live = {
  location_title: "Gallery",
  location: "Logan Center, Gallery",
  location_id: 77,
  location_latitude: 41.7,
  location_longitude: -87.6,
};

test("Chicago differentiates physical, hybrid, online, withheld, and missing place claims", () => {
  const [physical] = chicagoPlaceClaims(live);
  assert.equal(physical.namespace, "livewhale:events.uchicago.edu");
  assert.equal(physical.nativeId, "77");
  assert.deepEqual(physical.coordinates, { latitude: 41.7, longitude: -87.6 });
  assert.equal(physical.location.formattedAddress, "Logan Center, Gallery");
  assert.equal(physical.label, "Gallery");
  const hybrid = chicagoPlaceClaims({
    ...live,
    is_online: 1,
    online_type: "Hybrid",
  });
  assert.deepEqual(
    hybrid.map((c) => [c.attendance, c.role, c.nativeId]),
    [
      ["hybrid", "site", "77"],
      ["hybrid", "virtual", null],
    ],
  );
  const [online] = chicagoPlaceClaims({
    ...live,
    is_online: 1,
    online_type: "Online only",
  });
  assert.equal(online.nativeId, "77");
  assert.equal(online.attendance, "online");
  assert.equal(online.role, "virtual");
  assert.equal(online.coordinates, undefined);
  const notice = '<a href="/login">Log in to view details</a>';
  const [redacted] = chicagoPlaceClaims({
    location_id: notice,
    location_title: notice,
    is_online: 1,
    online_type: "Online only",
  });
  assert.equal(redacted.nativeId, null);
  assert.equal(redacted.label, "Log in to view details");
  assert.equal(redacted.role, "virtual");
  assert.equal(
    chicagoPlaceClaims({
      location: "TBA *Please note the unusual location*",
    })[0].attendance,
    "withheld",
  );
  assert.equal(chicagoPlaceClaims({})[0].attendance, "unknown");
  const [idOnly] = chicagoPlaceClaims({ location_id: 41 });
  assert.equal(idOnly.nativeId, "41");
  assert.equal(idOnly.attendance, "unknown");
});

test("structured places preserve individual aliases, explicit roles, rooms and virtual participation", () => {
  const places = [
    { ...hall, role: "stop", room: "Room 2", building: "Hall" },
    { ...studio, role: "alternative" },
    { "@type": "VirtualLocation", name: "Stream" },
  ];
  const r = recordFromJsonLd(
    config,
    {
      name: facts.title,
      url: facts.url,
      startDate: facts.startDate,
      eventAttendanceMode: "https://schema.org/MixedEventAttendanceMode",
      location: places,
      placeClaims: [{ namespace: "forged", nativeId: "1" }],
    },
    listing,
  );
  assert.equal(r.location.venue, "Hall");
  assert.deepEqual(
    r.placeClaims.map((c) => [c.role, c.attendance, c.label]),
    [
      ["stop", "hybrid", "Hall"],
      ["alternative", "hybrid", "Studio"],
      ["virtual", "hybrid", "Stream"],
    ],
  );
  assert.equal(r.placeClaims[0].location.streetAddress, "1 Main St");
  assert.equal(r.placeClaims[1].location.streetAddress, "2 Main St");
  assert.equal(r.placeClaims[1].coordinates, undefined);
  assert.equal(r.placeClaims[0].room, "Room 2");
  assert.equal(r.placeClaims[0].building, "Hall");
  assert.equal(r.placeClaims[0].address.locality, "Chicago");
  assert.equal(r.placeClaims[2].location, undefined);
  assert.equal(r.placeClaims[0].nativeId, null);
  const remote = recordFromJsonLd(
    config,
    {
      name: facts.title,
      url: facts.url,
      startDate: facts.startDate,
      location: hall,
      eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
    },
    listing,
  );
  assert.deepEqual(
    remote.placeClaims.map((c) => [c.role, c.attendance, c.coordinates]),
    [["virtual", "online", undefined]],
  );
});

test("detail projection replaces moved places and preserves the listing's places when a detail has no evidence", () => {
  const event = (e, source) => eventRecord(config, { ...facts, ...e }, source);
  const original = event({ location: [hall, studio] }, listing);
  const empty = event({}, detail);
  const updated = event(
    { location: { "@type": "VirtualLocation", name: "Stream" } },
    detail,
  );
  assert.deepEqual(
    matchDetailBindings([original], [empty], config).enrichments[0].placeClaims,
    original.placeClaims,
  );
  const merged = matchDetailBindings([original], [updated], config)
    .enrichments[0];
  assert.equal(merged.placeClaims.length, 1);
  assert.equal(merged.placeClaims[0].role, "virtual");
  assert.deepEqual(merged.fieldEvidence.placeClaims, detail);
  const first = event(
    { startDate: "2026-12-08T09:00:00", location: studio },
    detail,
  );
  const second = event(
    { startDate: "2026-12-08T11:00:00", location: hall },
    detail,
  );
  const projected = matchDetailBindings([original], [first, second], {
    ...config,
    expandSameDaySessions: true,
  }).expansions;
  assert.deepEqual(
    projected[0].records.map((r) => r.placeClaims.map((c) => c.label)),
    [["Studio"], ["Hall"]],
  );
});

const bostonCardTemplates = {
  physical: (id = "node-4", title = "City Hall Meeting") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">1:00pm-2:00pm</span><div class="title">${title}</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/node/${id}">Event details</a></div>
    </article></div>`,
  virtualStreet: (id = "node-v", label = "VIRTUAL") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">3:00pm-4:00pm</span><div class="title">Virtual Hearing</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">${label}</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/node/${id}">Event details</a></div>
    </article></div>`,
  withheld: (id = "node-tbd") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">4:00pm-5:00pm</span><div class="title">Withheld Site Event</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">TBD</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/node/${id}">Event details</a></div>
    </article></div>`,
  dimock: (id = "node-5") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">12:30pm-2:30pm</span><div class="title">Build Your Credit</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">30 Dimock Street</span>
        <span itemprop="addressLocality">Roxbury</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Join us every <strong>2nd</strong> Thursday of the month from <strong>12:30 p.m. - 2:30 p.m</strong>. for this recurring workshop!</p>
        <p>Join us every <strong>3rd </strong>Wednesday of the month from <strong>7:00 p.m. - 8:00 p.m</strong>. for this workshop offered virtually!</p></div>
        <a class="button" href="https://us02web.zoom.us/meeting/register/528lo8LoQcu7HfD8RsJMVg#/registration">Event website</a></div>
    </article></div>`,
  onlineOnlyCommaReg: (id = "node-6") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Civic Workshop</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>This workshop is online only, for registration. Meet at City Hall.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/comma-reg">Event website</a></div>
    </article></div>`,
  virtualCheckIn: (id = "node-7") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">City Hall Orientation</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Virtual workshop check-in is required before arrival at City Hall.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/check-in">Event website</a></div>
    </article></div>`,
  registrationInPersonAndOnline: (id = "node-8") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">6:00pm-7:30pm</span><div class="title">Community Planning Forum</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Registration is available in person and online. The workshop meets at City Hall.</p></div>
        <a class="button" href="/node/${id}">Event details</a>
        <a class="button" href="https://www.zoomgov.com/meeting/register/dual-link">Join Zoom</a></div>
    </article></div>`,
  emptyWithVirtualCopy: (id = "node-9") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">4:30pm-6:00pm</span><div class="title">ADU Budget Workshop</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <div class="description"><p>Sign up for a virtual budget workshop!</p></div>
        <a class="button" href="https://meet.google.com/urm-yccy-nmp">Event website</a></div>
    </article></div>`,
};
const stripBostonAddress = (card) =>
  card.replace(
    /<div itemprop="address">[\s\S]*?<\/div>/,
    '<ul class="sb"><li class="sb-i"></li></ul>',
  );
const stripBostonLocality = (card) =>
  card.replace(/<span itemprop="addressLocality">[\s\S]*?<\/span>/, "");

test("Boston structured place claims enforce physicalLocation and physicalCity floors without prose-based address exemptions", async () => {
  const boston = (await registry()).find((c) => c.id === "url-054");
  assert.equal(boston.quality.minCoverage.physicalLocation, 0.85);
  assert.equal(boston.quality.minCoverage.physicalCity, 0.85);

  const html = `
    <h2 class="listing-group-title">December 8, 2026</h2>
    ${bostonCardTemplates.physical("node-1")}
    ${bostonCardTemplates.virtualStreet("node-2", "VIRTUAL")}
    ${bostonCardTemplates.virtualStreet("node-3", "VIRTUAL VISIT BIT.LY/BPLWESTEND")}
    ${bostonCardTemplates.withheld("node-4")}
    ${bostonCardTemplates.dimock("node-5")}
    ${bostonCardTemplates.onlineOnlyCommaReg("node-6")}
    ${stripBostonAddress(bostonCardTemplates.onlineOnlyCommaReg("node-6b"))}
    ${stripBostonAddress(bostonCardTemplates.virtualCheckIn("node-7"))}
    ${bostonCardTemplates.registrationInPersonAndOnline("node-8")}
    ${bostonCardTemplates.emptyWithVirtualCopy("node-9")}
    <div class="node-type-listing-page views-row"><article id="node-10" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">3:00pm-4:00pm</span><div class="title">Broken Street Selector</div></div>
      <div class="event-details"><div itemprop="address">
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span><span itemprop="postalCode">02108</span></div>
        <a class="button" href="/node/10">Event details</a></div>
    </article></div>
    ${stripBostonLocality(bostonCardTemplates.physical("node-11"))}`;
  const parsed = parseDocument({ html, url: boston.url, config: boston });
  assert.equal(parsed.records.length, 12);
  const [
    physical,
    virtualCard,
    bplWestEndVirtual,
    withheldCard,
    dimockCard,
    commaRegSurviving,
    commaRegLost,
    virtualCheckInLost,
    regInPersonOnlineCard,
    emptyVirtualCopy,
    streetMissingOnly,
    localityLostCard,
  ] = parsed.records;

  // Explicit physical addresses remain physical — never discarded or converted
  // to hybrid based on description prose or secondary video links.
  for (const card of [
    physical,
    dimockCard,
    commaRegSurviving,
    regInPersonOnlineCard,
  ]) {
    assert.ok(card.location.streetAddress);
    assert.deepEqual(
      card.placeClaims.map((c) => [c.attendance, c.role]),
      [["physical", "site"]],
    );
  }
  assert.equal(regInPersonOnlineCard.url, "https://www.boston.gov/node/node-8");

  // Only explicit structured virtual street labels become online-only.
  for (const card of [virtualCard, bplWestEndVirtual]) {
    assert.deepEqual(
      card.placeClaims.map((c) => [c.attendance, c.role]),
      [["online", "virtual"]],
    );
  }

  // Withheld ("TBD") stays withheld and does NOT satisfy physicalLocation.
  assert.equal(withheldCard.placeClaims[0].attendance, "withheld");
  const withheldCheck = assessQuality(
    [
      ...Array.from({ length: 25 }, () => physical),
      ...Array.from({ length: 5 }, () => withheldCard),
    ],
    [{ observedCount: 30, rejected: 0 }],
    boston.quality,
  );
  assert.equal(withheldCheck.metrics.rates.textLocation, 1);
  assert.equal(withheldCheck.status, "failed");
  assert.equal(withheldCheck.failures[0].field, "physicalLocation");

  // Missing address blocks ALWAYS stay unknown in the physicalLocation
  // denominator regardless of video links, registration/check-in prose, or
  // virtual wording in the description.
  for (const lost of [commaRegLost, virtualCheckInLost, emptyVirtualCopy]) {
    assert.equal(lost.location, null);
    assert.equal(lost.placeClaims[0].attendance, "unknown");
    const check = assessQuality(
      [
        ...Array.from({ length: 25 }, () => physical),
        ...Array.from({ length: 5 }, () => lost),
      ],
      [{ observedCount: 30, rejected: 0 }],
      boston.quality,
    );
    assert.equal(check.status, "failed");
    assert.equal(check.failures[0].field, "physicalLocation");
  }

  // All-online runs score 0 on physicalLocation/physicalCity and fail.
  const allOnlineCheck = assessQuality(
    [bplWestEndVirtual, ...Array.from({ length: 29 }, () => virtualCard)],
    [{ observedCount: 30, rejected: 0 }],
    boston.quality,
  );
  assert.equal(allOnlineCheck.metrics.rates.physicalLocation, 0);
  assert.equal(allOnlineCheck.metrics.rates.physicalCity, 0);
  assert.equal(allOnlineCheck.status, "failed");

  // Locality/region/postal-only fallback still has truthy location (textLocation),
  // but fails physicalLocation when the street selector breaks.
  assert.ok(streetMissingOnly.location);
  assert.equal(streetMissingOnly.location.streetAddress, null);
  const streetRegression = assessQuality(
    Array.from({ length: 30 }, () => streetMissingOnly),
    [{ observedCount: 30, rejected: 0 }],
    boston.quality,
  );
  assert.equal(streetRegression.metrics.rates.textLocation, 1);
  assert.equal(streetRegression.metrics.rates.physicalLocation, 0);
  assert.equal(streetRegression.status, "failed");
  assert.equal(streetRegression.failures[0].field, "physicalLocation");

  // Sole { attendance: "hybrid", role: "virtual" } claim (LiveWhale hybrid
  // without a site) stays in the physicalLocation denominator as missing site.
  const hybridVirtualOnly = {
    ...physical,
    location: null,
    placeClaims: [
      {
        namespace: "livewhale:events.uchicago.edu",
        nativeId: null,
        label: null,
        attendance: "hybrid",
        role: "virtual",
      },
    ],
  };
  const hybridMissingSiteCheck = assessQuality(
    [
      ...Array.from({ length: 25 }, () => physical),
      ...Array.from({ length: 5 }, () => hybridVirtualOnly),
    ],
    [{ observedCount: 30, rejected: 0 }],
    boston.quality,
  );
  assert.equal(hybridMissingSiteCheck.status, "failed");
  assert.equal(hybridMissingSiteCheck.failures[0].field, "physicalLocation");

  // Sources that did NOT opt into minCoverage.physicalLocation (e.g. UChicago)
  // are unaffected by physicalLocation baseline drops when legacy rates hold.
  const uchicago = (await registry()).find((c) => c.id === "url-096");
  const unknownClaimWithLegacyLoc = {
    ...physical,
    placeClaims: [
      {
        namespace: "livewhale:events.uchicago.edu",
        nativeId: null,
        label: "Online?",
        attendance: "unknown",
        role: "site",
      },
    ],
  };
  const chiBaseline = assessQuality(
    Array.from({ length: 100 }, () => physical),
    [{ observedCount: 100, rejected: 0 }],
    uchicago.quality,
  );
  const chiUnclassifiedOnline = assessQuality(
    [
      ...Array.from({ length: 70 }, () => physical),
      ...Array.from({ length: 30 }, () => unknownClaimWithLegacyLoc),
    ],
    [{ observedCount: 100, rejected: 0 }],
    uchicago.quality,
    chiBaseline,
  );
  assert.equal(chiUnclassifiedOnline.baselineCompared, true);
  assert.equal(chiUnclassifiedOnline.metrics.rates.textLocation, 1);
  assert.equal(chiUnclassifiedOnline.metrics.rates.physicalLocation, 0.7);
  assert.equal(chiUnclassifiedOnline.status, "passed");

  // Real Dec 8 shape (206 physical + 91 structured virtual + 34 missing):
  // raw textLocation is 89.73% (<90%), while physicalLocation and physicalCity
  // are 206/240 = 85.83% (>=85%) and pass.
  const dec8Like = [
    ...Array.from({ length: 206 }, () => physical),
    ...Array.from({ length: 91 }, () => virtualCard),
    ...Array.from({ length: 34 }, () => emptyVirtualCopy),
  ];
  const dec8Passed = assessQuality(
    dec8Like,
    [{ observedCount: 331, rejected: 0 }],
    boston.quality,
  );
  assert.equal(dec8Passed.status, "passed");
  assert.ok(dec8Passed.metrics.rates.textLocation < 0.9);
  assert.ok(dec8Passed.metrics.rates.physicalLocation >= 0.85);
  assert.ok(dec8Passed.metrics.rates.physicalCity >= 0.85);

  // Growing structured virtual share (100% addressed baseline -> 60% physical +
  // 40% structured virtual) keeps physicalLocation and physicalCity at 100%
  // and must not trip raw textLocation/city baseline drops.
  const allAddressedBaseline = assessQuality(
    Array.from({ length: 100 }, () => physical),
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
  );
  const higherOnlineShare = assessQuality(
    [
      ...Array.from({ length: 60 }, () => physical),
      ...Array.from({ length: 40 }, () => virtualCard),
    ],
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    allAddressedBaseline,
  );
  assert.equal(higherOnlineShare.baselineCompared, true);
  assert.equal(higherOnlineShare.metrics.rates.physicalLocation, 1);
  assert.equal(higherOnlineShare.metrics.rates.physicalCity, 1);
  assert.equal(higherOnlineShare.status, "passed");

  // Mixed legacy baseline (92% raw city / 8% online without physicalCity recorded):
  // a candidate dropping physical locality to 75% (streets intact) MUST fail
  // minCoverage.physicalCity on the first pass AND on retry — never normalizing
  // the broken locality rate as a new baseline.
  const mixedLegacyBaseline = structuredClone(
    assessQuality(
      [
        ...Array.from({ length: 92 }, () => physical),
        ...Array.from({ length: 8 }, () => ({
          ...virtualCard,
          location: null,
        })),
      ],
      [{ observedCount: 100, rejected: 0 }],
      boston.quality,
    ),
  );
  delete mixedLegacyBaseline.metrics.rates.physicalCity;
  delete mixedLegacyBaseline.metrics.rates.physicalLocation;
  const localityDrop75 = assessQuality(
    [
      ...Array.from({ length: 75 }, () => physical),
      ...Array.from({ length: 25 }, () => localityLostCard),
    ],
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    mixedLegacyBaseline,
  );
  assert.equal(localityDrop75.metrics.rates.physicalLocation, 1);
  assert.equal(localityDrop75.metrics.rates.physicalCity, 0.75);
  assert.equal(localityDrop75.status, "failed");
  assert.equal(localityDrop75.failures[0].rule, "minCoverage");
  assert.equal(localityDrop75.failures[0].field, "physicalCity");

  // Against a current baseline recording physicalCity = 1.0, locality loss also
  // trips maxCoverageDrop on physicalCity.
  const localityRegressed = assessQuality(
    Array.from({ length: 100 }, () => localityLostCard),
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    allAddressedBaseline,
  );
  assert.equal(localityRegressed.metrics.rates.physicalLocation, 1);
  assert.equal(localityRegressed.metrics.rates.physicalCity, 0);
  assert.equal(localityRegressed.status, "failed");
  assert.ok(
    localityRegressed.failures.some(
      (f) => f.rule === "maxCoverageDrop" && f.field === "physicalCity",
    ),
  );
});

test("Boston url-054 repair holds through probation, reopens on address or locality regression, and resolves only after two qualifying runs", async (t) => {
  const boston = (await registry()).find((c) => c.id === "url-054");
  const root = await mkdtemp(join(tmpdir(), "events-boston-probation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.parse("2026-12-11T12:00:00.000Z");
  const j = new Journal(":memory:", () => now);
  t.after(() => j.close());

  const makeCards = (physCount, virtualCount, missingCount) => {
    const cards = [];
    for (let i = 0; i < physCount; i++) {
      cards.push(bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`));
    }
    for (let i = 0; i < virtualCount; i++) {
      cards.push(bostonCardTemplates.virtualStreet(`node-v${i}`, "VIRTUAL"));
    }
    for (let i = 0; i < missingCount; i++) {
      cards.push(bostonCardTemplates.emptyWithVirtualCopy(`node-u${i}`));
    }
    return `<h2 class="listing-group-title">December 11, 2026</h2>${cards.join("")}`;
  };

  // 26 physical + 4 structured VIRTUAL + 4 missing:
  // raw textLocation = 30/34 (88.2% < 90% old gate),
  // physicalLocation = physicalCity = 26/30 (86.7% >= 85% new gate).
  const validHtml = makeCards(26, 4, 4);
  const streetLostHtml = `<h2 class="listing-group-title">December 11, 2026</h2>${Array.from(
    { length: 30 },
    (_, i) =>
      `<div class="node-type-listing-page views-row"><article id="node-s${i}" class="calendar-listing-wrapper">
        <div class="teaser"><span class="time-range">1:00pm-2:00pm</span><div class="title">Street Lost ${i}</div></div>
        <div class="event-details"><div itemprop="address">
          <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
          <a class="button" href="/node/s${i}">Event details</a></div></article></div>`,
  ).join("")}`;
  const localityLostHtml = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    ...Array.from({ length: 22 }, (_, i) =>
      bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
    ),
    ...Array.from({ length: 8 }, (_, i) =>
      stripBostonLocality(bostonCardTemplates.physical(`node-nl${i}`)),
    ),
  ].join("")}`;
  const serve = (body) => () => ({
    fetch: async () => ({
      body,
      url: boston.url,
      capture: { path: "/saved/boston.html", hash: "fixture-boston" },
    }),
    close: async () => {},
  });

  // Start with the pre-fix textLocation 0.90 config failing on 30/34 (88.2%).
  const oldBoston = {
    ...boston,
    quality: {
      ...boston.quality,
      minCoverage: {
        startDate: 1,
        endDate: 0.9,
        textLocation: 0.9,
        startTime: 0.95,
        endTime: 0.9,
      },
    },
  };
  j.register([oldBoston]);
  j.configure(boston.id, true);
  const opts = (build) => optionsFor(boston, { asOf: "2026-12-11" }, build);
  const failJob = j.enqueue(boston.id, opts("build-old"));
  const [failed] = await work(j, {
    root,
    runId: failJob.runId,
    build: "build-old",
    transportFactory: serve(validHtml),
  });
  assert.equal(failed.status, "repair_needed");
  assert.equal(j.due().find((s) => s.id === boston.id).action, "held");

  // Registering the repaired candidate leaves the repair held.
  j.register([boston]);
  assert.equal(j.due().find((s) => s.id === boston.id).action, "held");

  // Probation + one complete qualifying run is insufficient.
  const repair = j.repairs()[0];
  j.probation(repair.id, j.claimRepair(repair.id, "eng").token, "build-new");
  now += 1000;
  const pass1 = j.enqueue(boston.id, opts("build-new"));
  const [r1] = await work(j, {
    root,
    runId: pass1.runId,
    build: "build-new",
    transportFactory: serve(validHtml),
  });
  assert.equal(r1.status, "complete");
  assert.deepEqual(j.resolveRepairs("build-new"), []);
  assert.equal(j.due().find((s) => s.id === boston.id).action, "held");

  // Verify street-only loss, locality loss (73.3% < 85%), withheld TBD, and
  // address-stripped registration/check-in/comma variants all fail and reopen
  // probation — including repeated retries after probation restarts.
  const commaRegBroken = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    ...Array.from({ length: 25 }, (_, i) =>
      bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      stripBostonAddress(bostonCardTemplates.onlineOnlyCommaReg(`node-c${i}`)),
    ),
  ].join("")}`;
  const checkInBroken = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    ...Array.from({ length: 25 }, (_, i) =>
      bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      stripBostonAddress(bostonCardTemplates.virtualCheckIn(`node-ci${i}`)),
    ),
  ].join("")}`;
  const withheldBroken = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    ...Array.from({ length: 25 }, (_, i) =>
      bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      bostonCardTemplates.withheld(`node-tbd${i}`),
    ),
  ].join("")}`;
  const regressions = [
    { html: streetLostHtml, field: "physicalLocation" },
    { html: localityLostHtml, field: "physicalCity" },
    { html: localityLostHtml, field: "physicalCity" },
    { html: withheldBroken, field: "physicalLocation" },
    { html: checkInBroken, field: "physicalLocation" },
    { html: checkInBroken, field: "physicalLocation" },
    { html: commaRegBroken, field: "physicalLocation" },
    { html: commaRegBroken, field: "physicalLocation" },
  ];
  for (const [idx, reg] of regressions.entries()) {
    if (idx > 0) {
      now += 1000;
      j.probation(repair.id, j.claimRepair(repair.id, "eng").token, "build-new");
    }
    now += 1000;
    const badJob = j.enqueue(boston.id, opts("build-new"));
    const [badRes] = await work(j, {
      root,
      runId: badJob.runId,
      build: "build-new",
      transportFactory: serve(reg.html),
    });
    assert.equal(badRes.status, "repair_needed");
    assert.equal(
      j.run(badJob.runId).result.quality.failures[0].field,
      reg.field,
    );
    assert.equal(j.repairs()[0].status, "open");
    assert.deepEqual(j.resolveRepairs("build-new"), []);
  }

  // Two all-online retries (structured virtual street labels) must NOT close
  // an address repair.
  const allOnlineHtml = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    bostonCardTemplates.virtualStreet(
      "node-bpl0",
      "VIRTUAL VISIT BIT.LY/BPLWESTEND",
    ),
    ...Array.from({ length: 29 }, (_, i) =>
      bostonCardTemplates.virtualStreet(`node-on${i}`, "VIRTUAL"),
    ),
  ].join("")}`;
  now += 1000;
  j.probation(repair.id, j.claimRepair(repair.id, "eng").token, "build-new");
  for (let i = 0; i < 2; i++) {
    now += 1000;
    const onlineJob = j.enqueue(boston.id, opts("build-new"));
    const [onlineRes] = await work(j, {
      root,
      runId: onlineJob.runId,
      build: "build-new",
      transportFactory: serve(allOnlineHtml),
    });
    assert.equal(onlineRes.status, "repair_needed");
    assert.equal(
      j.run(onlineJob.runId).result.quality.failures[0].field,
      "physicalLocation",
    );
    assert.equal(j.repairs()[0].status, "open");
    assert.deepEqual(j.resolveRepairs("build-new"), []);
  }

  // Fresh probation requires TWO NEW qualifying runs (first retry alone cannot
  // combine with the pre-failure pass).
  now += 1000;
  j.probation(repair.id, j.claimRepair(repair.id, "eng").token, "build-new");
  const retryIds = [];
  for (let i = 0; i < 2; i++) {
    now += 1000;
    const job = j.enqueue(boston.id, opts("build-new"));
    retryIds.push(job.runId);
    const [res] = await work(j, {
      root,
      runId: job.runId,
      build: "build-new",
      transportFactory: serve(validHtml),
    });
    assert.equal(res.status, "complete");
    if (i === 0) {
      assert.deepEqual(j.resolveRepairs("build-new"), []);
      assert.equal(j.due().find((s) => s.id === boston.id).action, "held");
    }
  }
  assert.deepEqual(j.resolveRepairs("build-new"), [repair.id]);
  assert.notEqual(j.due().find((s) => s.id === boston.id).action, "held");
  const closedAction = j.db
    .prepare(
      "SELECT payload FROM actions WHERE kind='repair_closed' ORDER BY id DESC LIMIT 1",
    )
    .get();
  assert.deepEqual(JSON.parse(closedAction.payload).validationRuns, retryIds);
});

test("TEC tribePlaceClaims preserves native venue ID, streetAddress, exact alias signature, normalized US country, and virtual/conflicting/withheld/missing states", () => {
  const [physical] = tribePlaceClaims(
    {
      id: 91714,
      venue: "iO Theater",
      address: "1501 N. Kingsbury St.",
      city: "Chicago",
      stateprovince: "IL",
      country: "United States",
      zip: "60642",
      url: "https://www.choosechicago.com/venue/io-theater/",
    },
    "tec:choosechicago.com",
  );
  assert.equal(physical.namespace, "tec:choosechicago.com");
  assert.equal(physical.nativeId, "91714");
  assert.equal(physical.label, "iO Theater");
  assert.equal(physical.attendance, "physical");
  assert.equal(physical.location.streetAddress, "1501 N. Kingsbury St.");
  assert.equal(physical.location.formattedAddress, "1501 N. Kingsbury St.");
  assert.equal(physical.address.streetAddress, "1501 N. Kingsbury St.");
  assert.equal(physical.address.locality, "Chicago");
  assert.equal(physical.address.region, "IL");
  assert.equal(physical.address.country, "US");
  assert.equal(physical.url, "https://www.choosechicago.com/venue/io-theater/");

  // Exact signature compatibility with pre-existing paulreverehouse.org alias.
  const [revere] = tribePlaceClaims(
    {
      id: 821,
      venue: "The Paul Revere House",
      address: "19 N Square",
      city: "Boston",
      stateprovince: "MA",
      zip: "02113",
    },
    "tec:paulreverehouse.org",
  );
  const sig = Object.fromEntries(
    Object.entries(revere.location).filter(
      ([k, v]) => v != null && k !== "basis" && k !== "address",
    ),
  );
  assert.deepEqual(sig, {
    venue: "The Paul Revere House",
    streetAddress: "19 N Square",
    formattedAddress: "19 N Square",
    locality: "Boston",
    region: "MA",
    postalCode: "02113",
  });

  const [online] = tribePlaceClaims(
    { id: 55, venue: "Online" },
    "tec:example.org",
  );
  assert.equal(online.attendance, "online");
  assert.equal(online.role, "virtual");
  assert.equal(online.nativeId, "55");

  // Address-only virtual venue with locality must stay online, not physical.
  const [onlineWithCity] = tribePlaceClaims(
    { id: 901, venue: "", address: "Online", city: "Chicago", state: "IL" },
    "tec:choosechicago.com",
  );
  assert.equal(onlineWithCity.attendance, "online");
  assert.equal(onlineWithCity.role, "virtual");
  assert.equal(onlineWithCity.label, "Online");
  assert.equal(onlineWithCity.nativeId, "901");

  // Non-empty venue name paired with an explicit virtual street ("Online") must
  // NOT emit a physical claim whose streetAddress is "Online".
  const [conflicting] = tribePlaceClaims(
    {
      id: 902,
      venue: "Community Workshop",
      address: "Online",
      city: "Chicago",
      state: "IL",
    },
    "tec:choosechicago.com",
  );
  assert.equal(conflicting.attendance, "unknown");
  assert.equal(conflicting.role, "site");
  assert.equal(conflicting.label, "Community Workshop");
  assert.equal(conflicting.location, undefined);
  assert.equal(conflicting.address, undefined);
  assert.equal(conflicting.nativeId, "902");

  const [withheld] = tribePlaceClaims(
    { id: 56, venue: "TBA" },
    "tec:example.org",
  );
  assert.equal(withheld.attendance, "withheld");

  const [missing] = tribePlaceClaims({}, "tec:example.org");
  assert.equal(missing.attendance, "unknown");
  assert.equal(missing.nativeId, null);
});
