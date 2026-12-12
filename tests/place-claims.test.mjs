import assert from "node:assert/strict";
import test from "node:test";
import {
  bostonPlaceClaims,
  chicagoPlaceClaims,
  tribePlaceClaims,
} from "../src/place-claims.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { assessQuality } from "../src/quality.mjs";
import { registry } from "../src/registry.mjs";
import { eventRecord, recordFromJsonLd } from "../src/records.mjs";
import { matchDetailBindings } from "../src/event-fields.mjs";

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

test("Boston virtual meeting links emit online placeClaims without fabricating textLocation, and url-054 quality tolerates ~10% virtual listings", async () => {
  const boston = (await registry()).find((c) => c.id === "url-054");
  const html = `
    <h2 class="listing-group-title">December 8, 2026</h2>
    <div class="node-type-listing-page views-row"><article id="node-1" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">10:00am-11:00am</span><div class="title">BRJP Office Hours</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <a class="button" href="https://meet.google.com/urm-yccy-nmp">Event website</a></div>
    </article></div>
    <div class="node-type-listing-page views-row"><article id="node-2" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Zoom Workshop</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <a class="button" href="https://www.zoomgov.com/meeting/register/abc">Event website</a></div>
    </article></div>
    <div class="node-type-listing-page views-row"><article id="node-3" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">4:30pm-6:00pm</span><div class="title">ADU Virtual Budget Workshop</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <a class="button" href="https://docs.google.com/forms/d/e/test/viewform">Event website</a></div>
    </article></div>
    <div class="node-type-listing-page views-row"><article id="node-4" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">1:00pm-2:00pm</span><div class="title">City Hall Meeting</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/node/4">Event details</a></div>
    </article></div>`;
  const parsed = parseDocument({ html, url: boston.url, config: boston });
  assert.equal(parsed.records.length, 4);
  const [meet, zoom, form, physical] = parsed.records;
  assert.equal(meet.location, null);
  assert.deepEqual(meet.placeClaims, [
    {
      namespace: null,
      nativeId: null,
      label: null,
      attendance: "online",
      role: "virtual",
    },
  ]);
  assert.equal(zoom.location, null);
  assert.equal(zoom.placeClaims[0].attendance, "online");
  assert.equal(form.location, null);
  assert.equal(form.placeClaims[0].attendance, "unknown");
  assert.equal(physical.location.streetAddress, "1 City Hall Square");
  assert.equal(physical.placeClaims[0].attendance, "physical");
  assert.equal(
    bostonPlaceClaims(physical.location, "https://meet.google.com/x"),
    undefined,
  );

  const synthetic = [
    ...Array.from({ length: 295 }, () => physical),
    ...Array.from({ length: 34 }, () => meet),
  ];
  const passed = assessQuality(
    synthetic,
    [{ observedCount: 329, rejected: 0 }],
    boston.quality,
  );
  assert.equal(passed.status, "passed");

  const brokenDom = Array.from({ length: 20 }, () => form);
  const failed = assessQuality(
    brokenDom,
    [{ observedCount: 20, rejected: 0 }],
    boston.quality,
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.failures[0].field, "textLocation");
});

test("TEC tribePlaceClaims preserves native venue ID, normalized US country, formatted address, and virtual/withheld/missing states", () => {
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
  assert.equal(
    physical.location.formattedAddress,
    "1501 N. Kingsbury St., Chicago, IL, 60642",
  );
  assert.equal(physical.address.streetAddress, undefined);
  assert.equal(physical.address.locality, "Chicago");
  assert.equal(physical.address.region, "IL");
  assert.equal(physical.address.country, "US");
  assert.equal(physical.url, "https://www.choosechicago.com/venue/io-theater/");

  const [online] = tribePlaceClaims(
    { id: 55, venue: "Online" },
    "tec:example.org",
  );
  assert.equal(online.attendance, "online");
  assert.equal(online.role, "virtual");
  assert.equal(online.nativeId, "55");

  const [withheld] = tribePlaceClaims(
    { id: 56, venue: "TBA" },
    "tec:example.org",
  );
  assert.equal(withheld.attendance, "withheld");

  const [missing] = tribePlaceClaims({}, "tec:example.org");
  assert.equal(missing.attendance, "unknown");
  assert.equal(missing.nativeId, null);
});
