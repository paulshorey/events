import assert from "node:assert/strict";
import test from "node:test";
import { chicagoPlaceClaims } from "../src/place-claims.mjs";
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
