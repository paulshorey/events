import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        <a class="button" href="/${id}">Event details</a></div>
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
  hybrid: (id = "node-6") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">6:00pm-7:30pm</span><div class="title">Community Planning Forum</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Attend in-person or virtually via Zoom.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/hybrid-test">Event website</a></div>
    </article></div>`,
  pluralWeekday: (id = "node-10") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">12:30pm-2:30pm</span><div class="title">Plural Weekday Series</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Second Thursdays at 12:30 p.m., third Wednesdays via Zoom.</p></div>
        <a class="button" href="https://us02web.zoom.us/meeting/register/plural">Event website</a></div>
    </article></div>`,
  hybridTitleOnly: (id = "node-11") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">5:00pm-6:00pm</span><div class="title">Hybrid Planning Forum</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/title-hybrid">Event website</a></div>
    </article></div>`,
  withheld: (id = "node-12") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">4:00pm-5:00pm</span><div class="title">Withheld Site Event</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">TBD</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/${id}">Event details</a></div>
    </article></div>`,
  hybridWithheld: (id = "node-13") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">5:00pm-6:00pm</span><div class="title">Hybrid Planning Forum</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">TBD</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/tbd-hybrid">Event website</a></div>
    </article></div>`,
  onlineOnlyMultiDay: (id = "node-14") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">10:00am-11:00am</span><div class="title">Remote Clinic</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <div class="description"><p>Online-only clinic on Mondays and Wednesdays.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/online-only">Event website</a></div>
    </article></div>`,
  neutralZoom: (id = "node-15") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">1:00pm-2:00pm</span><div class="title">Neighborhood Office Hours</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="https://us02web.zoom.us/meeting/register/neutral">Event website</a></div>
    </article></div>`,
  registrationOnlineOnly: (id = "node-16") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Community Clinic</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Registration must be completed online only.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/reg-only">Event website</a></div>
    </article></div>`,
  onlineOnlyEventRegistration: (id = "node-18") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Civic Workshop</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Online-only event registration opens Monday.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/reg-prefix">Event website</a></div>
    </article></div>`,
  registrationOfferedOnlineOnly: (id = "node-19") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Neighborhood Briefing</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Registration is offered online only.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/reg-offered">Event website</a></div>
    </article></div>`,
  bplWestEndVirtual: (id = "node-17") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">3:00pm-4:00pm</span><div class="title">West End Virtual Visit</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">VIRTUAL VISIT BIT.LY/BPLWESTEND</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="/${id}">Event details</a></div>
    </article></div>`,
  virtualCheckIn: (id = "node-20") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">City Hall Orientation</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Virtual workshop check-in is required before arrival at City Hall.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/check-in">Event website</a></div>
    </article></div>`,
  onlineOnlyForRegistration: (id = "node-21") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Civic Workshop</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>This workshop is online only for registration. Meet at City Hall.</p></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/online-reg">Event website</a></div>
    </article></div>`,
  hybridDualLinks: (id = "node-22") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">6:00pm-7:30pm</span><div class="title">Community Planning Forum</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <div class="description"><p>Attend in person or virtually via Zoom.</p></div>
        <a class="button" href="/node/22">Event details</a>
        <a class="button" href="https://www.zoomgov.com/meeting/register/dual-link">Join Zoom</a></div>
    </article></div>`,
  hybridTopicTitle: (id = "node-23") =>
    `<div class="node-type-listing-page views-row"><article id="${id}" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">6:00pm-7:30pm</span><div class="title">Planning for Hybrid Work</div></div>
      <div class="event-details"><div itemprop="address"><span itemprop="streetAddress">1 City Hall Square</span>
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
        <a class="button" href="https://www.zoomgov.com/meeting/register/hybrid-work">Event website</a></div>
    </article></div>`,
};
const stripBostonAddress = (card) =>
  card.replace(
    /<div itemprop="address">[\s\S]*?<\/div>/,
    '<ul class="sb"><li class="sb-i"></li></ul>',
  );
const stripBostonLocality = (card) =>
  card.replace(/<span itemprop="addressLocality">[\s\S]*?<\/span>/, "");

test("Boston card evidence classifies virtual and hybrid listings while physicalLocation keeps a 90% floor against address regressions", async () => {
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
      <div class="teaser"><span class="time-range">4:30pm-6:00pm</span><div class="title">ADU Budget Workshop</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <div class="description"><p>Sign up for a virtual budget workshop!</p></div>
        <a class="button" href="https://docs.google.com/forms/d/e/test/viewform">Event website</a></div>
    </article></div>
    <div class="node-type-listing-page views-row"><article id="node-3b" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">2:30pm-4:30pm</span><div class="title">Economic Mobility Workshop</div></div>
      <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
        <div class="description"><p>More and more of life happens online: job applications, benefits, taxes.</p></div>
        <a class="button" href="https://docs.google.com/forms/d/e/other/viewform">Event website</a></div>
    </article></div>
    ${bostonCardTemplates.physical("node-4")}
    ${bostonCardTemplates.dimock("node-5")}
    ${bostonCardTemplates.hybrid("node-6")}
    <div class="node-type-listing-page views-row"><article id="node-7" class="calendar-listing-wrapper">
      <div class="teaser"><span class="time-range">3:00pm-4:00pm</span><div class="title">Broken Street Selector</div></div>
      <div class="event-details"><div itemprop="address">
        <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span><span itemprop="postalCode">02108</span></div>
        <a class="button" href="/node/7">Event details</a></div>
    </article></div>
    ${stripBostonAddress(bostonCardTemplates.dimock("node-8"))}
    ${stripBostonAddress(bostonCardTemplates.hybrid("node-9"))}
    ${stripBostonAddress(bostonCardTemplates.pluralWeekday("node-10"))}
    ${stripBostonAddress(bostonCardTemplates.hybridTitleOnly("node-11"))}
    ${bostonCardTemplates.withheld("node-12")}
    ${bostonCardTemplates.hybridWithheld("node-13")}
    ${bostonCardTemplates.onlineOnlyMultiDay("node-14")}
    ${stripBostonAddress(bostonCardTemplates.neutralZoom("node-15"))}
    ${stripBostonAddress(bostonCardTemplates.registrationOnlineOnly("node-16"))}
    ${bostonCardTemplates.bplWestEndVirtual("node-17")}
    ${stripBostonAddress(bostonCardTemplates.onlineOnlyEventRegistration("node-18"))}
    ${stripBostonAddress(bostonCardTemplates.registrationOfferedOnlineOnly("node-19"))}
    ${stripBostonAddress(bostonCardTemplates.virtualCheckIn("node-20"))}
    ${bostonCardTemplates.onlineOnlyForRegistration("node-21")}
    ${stripBostonAddress(bostonCardTemplates.onlineOnlyForRegistration("node-21b"))}
    ${bostonCardTemplates.hybridDualLinks("node-22")}
    ${bostonCardTemplates.hybridTopicTitle("node-23")}
    ${stripBostonLocality(bostonCardTemplates.physical("node-24"))}`;
  const parsed = parseDocument({ html, url: boston.url, config: boston });
  assert.equal(parsed.records.length, 26);
  const [
    meetNoText,
    zoomNoText,
    virtualForm,
    unknownForm,
    physical,
    dimockThursday,
    sameSessionHybrid,
    streetMissingOnly,
    dimockAddressLost,
    hybridAddressLost,
    pluralWeekdayLost,
    hybridTitleLost,
    withheldCard,
    hybridWithheldCard,
    onlineOnlyMultiDayCard,
    neutralZoomAddressLost,
    registrationOnlineOnlyCard,
    bplWestEndVirtualCard,
    onlineOnlyEventRegCard,
    regOfferedOnlineOnlyCard,
    virtualCheckInLost,
    onlineOnlyRegSurviving,
    onlineOnlyRegLost,
    hybridDualLinksCard,
    hybridTopicCard,
    localityLostCard,
  ] = parsed.records;
  // A video-meeting URL alone (with no positive online-only event wording)
  // remains unknown so a lost address on a neutral card cannot masquerade as online.
  assert.equal(meetNoText.location, null);
  assert.equal(meetNoText.placeClaims[0].attendance, "unknown");
  assert.equal(zoomNoText.location, null);
  assert.equal(zoomNoText.placeClaims[0].attendance, "unknown");
  assert.equal(virtualForm.location, null);
  assert.deepEqual(virtualForm.placeClaims, [
    {
      namespace: null,
      nativeId: null,
      label: null,
      attendance: "online",
      role: "virtual",
    },
  ]);
  assert.equal(unknownForm.location, null);
  assert.equal(unknownForm.placeClaims[0].attendance, "unknown");
  assert.equal(physical.location.streetAddress, "1 City Hall Square");
  assert.equal(physical.placeClaims[0].attendance, "physical");
  // Archived 30 Dimock card places the virtual session on a different day
  // (3rd Wednesday) than the 2nd Thursday occurrence, so do not mark it hybrid.
  assert.equal(dimockThursday.location.streetAddress, "30 Dimock Street");
  assert.deepEqual(
    dimockThursday.placeClaims.map((c) => [c.attendance, c.role]),
    [["physical", "site"]],
  );
  // A card offering both attendance modes for the same session emits hybrid,
  // even when a canonical /node/ details link is preferred for record.url.
  assert.deepEqual(
    sameSessionHybrid.placeClaims.map((c) => [c.attendance, c.role]),
    [
      ["hybrid", "site"],
      ["hybrid", "virtual"],
    ],
  );
  assert.equal(hybridDualLinksCard.url, "https://www.boston.gov/node/22");
  assert.deepEqual(
    hybridDualLinksCard.placeClaims.map((c) => [c.attendance, c.role]),
    [
      ["hybrid", "site"],
      ["hybrid", "virtual"],
    ],
  );
  // A topic title mentioning "Hybrid Work" is not same-session hybrid attendance.
  assert.deepEqual(
    hybridTopicCard.placeClaims.map((c) => [c.attendance, c.role]),
    [["physical", "site"]],
  );
  // A surviving physical street address is never discarded for "online only for
  // registration" text even when the card links to Zoom.
  assert.equal(onlineOnlyRegSurviving.location.streetAddress, "1 City Hall Square");
  assert.deepEqual(
    onlineOnlyRegSurviving.placeClaims.map((c) => [c.attendance, c.role]),
    [["physical", "site"]],
  );
  // Losing the address block on mixed-session, hybrid, plural-weekday,
  // hybrid-titled, neutral-Zoom, check-in, or registration-only cards stays
  // unknown in the physicalLocation denominator and fails the 90% floor.
  for (const lost of [
    dimockAddressLost,
    hybridAddressLost,
    pluralWeekdayLost,
    hybridTitleLost,
    neutralZoomAddressLost,
    registrationOnlineOnlyCard,
    onlineOnlyEventRegCard,
    regOfferedOnlineOnlyCard,
    virtualCheckInLost,
    onlineOnlyRegLost,
  ]) {
    assert.equal(lost.location, null);
    assert.equal(lost.placeClaims[0].attendance, "unknown");
    const check = assessQuality(
      [
        ...Array.from({ length: 85 }, () => physical),
        ...Array.from({ length: 15 }, () => lost),
      ],
      [{ observedCount: 100, rejected: 0 }],
      boston.quality,
    );
    assert.equal(check.status, "failed");
    assert.equal(check.failures[0].field, "physicalLocation");
  }
  // Legacy Boston virtual street label is recognized as online, not physical.
  assert.equal(bplWestEndVirtualCard.placeClaims[0].attendance, "online");
  assert.equal(bplWestEndVirtualCard.placeClaims[0].role, "virtual");
  const soleVirtualLabelCheck = assessQuality(
    [
      bplWestEndVirtualCard,
      ...Array.from({ length: 29 }, () => virtualForm),
    ],
    [{ observedCount: 30, rejected: 0 }],
    boston.quality,
  );
  assert.equal(soleVirtualLabelCheck.metrics.rates.physicalLocation, 0);
  assert.equal(soleVirtualLabelCheck.status, "failed");
  // An explicit physical address is never discarded by description text alone.
  assert.equal(
    bostonPlaceClaims(
      dimockThursday.location,
      "https://us02web.zoom.us/meeting/register/test",
      "This workshop is online only for registration. Meet at City Hall.",
    ),
    undefined,
  );
  // Locality/region/postal-only fallback still has truthy location (textLocation),
  // but fails physicalLocation when street selector breaks.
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

  // Withheld address ("TBD") — standalone or with hybrid title + Zoom link —
  // must stay withheld and NOT count as usable physicalLocation.
  for (const withheldItem of [withheldCard, hybridWithheldCard]) {
    assert.equal(withheldItem.placeClaims[0].attendance, "withheld");
    const withheldCheck = assessQuality(
      [
        ...Array.from({ length: 25 }, () => physical),
        ...Array.from({ length: 5 }, () => withheldItem),
      ],
      [{ observedCount: 30, rejected: 0 }],
      boston.quality,
    );
    assert.equal(withheldCheck.metrics.rates.textLocation, 1);
    assert.ok(withheldCheck.metrics.rates.physicalLocation < 0.9);
    assert.equal(withheldCheck.status, "failed");
    assert.equal(withheldCheck.failures[0].field, "physicalLocation");
  }

  // Explicit online-only wording takes precedence over multi-weekday schedules
  // when there is no conflicting in-person or hybrid wording.
  assert.equal(onlineOnlyMultiDayCard.location, null);
  assert.equal(onlineOnlyMultiDayCard.placeClaims[0].attendance, "online");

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

  // Raw textLocation stays 295/329 (89.67%), while physicalLocation passes at 100%.
  const synthetic = [
    ...Array.from({ length: 295 }, () => physical),
    ...Array.from({ length: 34 }, () => virtualForm),
  ];
  const passed = assessQuality(
    synthetic,
    [{ observedCount: 329, rejected: 0 }],
    boston.quality,
  );
  assert.equal(passed.status, "passed");
  assert.equal(passed.metrics.fields.textLocation, 295);
  assert.ok(passed.metrics.rates.textLocation < 0.9);
  assert.equal(passed.metrics.rates.physicalLocation, 1);

  // Growing online share (100% addressed baseline -> 75% addressed + 25% online)
  // keeps physicalLocation at 100% and must not trip raw textLocation/city drop.
  const allAddressedBaseline = assessQuality(
    Array.from({ length: 100 }, () => physical),
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
  );
  const higherOnlineShare = assessQuality(
    [
      ...Array.from({ length: 75 }, () => physical),
      ...Array.from({ length: 25 }, () => virtualForm),
    ],
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    allAddressedBaseline,
  );
  assert.equal(higherOnlineShare.baselineCompared, true);
  assert.equal(higherOnlineShare.metrics.rates.textLocation, 0.75);
  assert.equal(higherOnlineShare.metrics.rates.physicalLocation, 1);
  assert.equal(higherOnlineShare.metrics.rates.physicalCity, 1);
  assert.equal(higherOnlineShare.status, "passed");

  // Losing addressLocality while streetAddress survives MUST fail baseline
  // drop on physicalCity (both against a current baseline and a legacy baseline
  // that only recorded raw city).
  const localityRegressed = assessQuality(
    Array.from({ length: 100 }, () => localityLostCard),
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    allAddressedBaseline,
  );
  assert.equal(localityRegressed.metrics.rates.physicalLocation, 1);
  assert.equal(localityRegressed.metrics.rates.physicalCity, 0);
  assert.equal(localityRegressed.status, "failed");
  assert.equal(localityRegressed.failures[0].rule, "maxCoverageDrop");
  assert.equal(localityRegressed.failures[0].field, "physicalCity");

  const legacyBaseline = structuredClone(allAddressedBaseline);
  delete legacyBaseline.metrics.rates.physicalCity;
  assert.equal(
    assessQuality(
      [
        ...Array.from({ length: 75 }, () => physical),
        ...Array.from({ length: 25 }, () => virtualForm),
      ],
      [{ observedCount: 100, rejected: 0 }],
      boston.quality,
      legacyBaseline,
    ).status,
    "passed",
  );
  const legacyLocalityDrop = assessQuality(
    Array.from({ length: 100 }, () => localityLostCard),
    [{ observedCount: 100, rejected: 0 }],
    boston.quality,
    legacyBaseline,
  );
  assert.equal(legacyLocalityDrop.status, "failed");
  assert.equal(legacyLocalityDrop.failures[0].field, "physicalCity");

  // Losing addresses on 31 physical records (80.2% raw textLocation) MUST fail.
  const regressed = [
    ...Array.from({ length: 264 }, () => physical),
    ...Array.from({ length: 31 }, () => unknownForm),
    ...Array.from({ length: 34 }, () => virtualForm),
  ];
  const regressedCheck = assessQuality(
    regressed,
    [{ observedCount: 329, rejected: 0 }],
    boston.quality,
  );
  assert.equal(regressedCheck.status, "failed");
  assert.equal(regressedCheck.failures[0].field, "physicalLocation");
});

test("Boston url-054 repair holds through probation, reopens on regression, and resolves only after two qualifying runs", async (t) => {
  const boston = (await registry()).find((c) => c.id === "url-054");
  const root = await mkdtemp(join(tmpdir(), "events-boston-probation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.parse("2026-12-11T12:00:00.000Z");
  const j = new Journal(":memory:", () => now);
  t.after(() => j.close());

  const makeCards = (physCount, onlineCount, missingCount) => {
    const cards = [];
    for (let i = 0; i < physCount; i++) {
      cards.push(bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`));
    }
    for (let i = 0; i < onlineCount; i++) {
      cards.push(`<div class="node-type-listing-page views-row"><article id="node-v${i}" class="calendar-listing-wrapper">
        <div class="teaser"><span class="time-range">10:00am-11:00am</span><div class="title">Virtual Workshop ${i}</div></div>
        <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
          <div class="description"><p>Sign up for a virtual budget workshop!</p></div>
          <a class="button" href="https://docs.google.com/forms/d/e/v${i}/viewform">Event website</a></div></article></div>`);
    }
    for (let i = 0; i < missingCount; i++) {
      cards.push(`<div class="node-type-listing-page views-row"><article id="node-u${i}" class="calendar-listing-wrapper">
        <div class="teaser"><span class="time-range">2:00pm-3:00pm</span><div class="title">Missing Addr ${i}</div></div>
        <div class="event-details"><ul class="sb"><li class="sb-i"></li></ul>
          <a class="button" href="https://docs.google.com/forms/d/e/u${i}/viewform">Event website</a></div></article></div>`);
    }
    return `<h2 class="listing-group-title">December 11, 2026</h2>${cards.join("")}`;
  };

  const validHtml = makeCards(25, 4, 1);
  // Street-only regression: addressLocality/Region remain, streetAddress is lost.
  const streetLostHtml = `<h2 class="listing-group-title">December 11, 2026</h2>${Array.from(
    { length: 25 },
    (_, i) =>
      `<div class="node-type-listing-page views-row"><article id="node-s${i}" class="calendar-listing-wrapper">
        <div class="teaser"><span class="time-range">1:00pm-2:00pm</span><div class="title">Street Lost ${i}</div></div>
        <div class="event-details"><div itemprop="address">
          <span itemprop="addressLocality">Boston</span><span itemprop="addressRegion">MA</span></div>
          <a class="button" href="/node/s${i}">Event details</a></div></article></div>`,
  ).join("")}`;
  const serve = (body) => () => ({
    fetch: async () => ({
      body,
      url: boston.url,
      capture: { path: "/saved/boston.html", hash: "fixture-boston" },
    }),
    close: async () => {},
  });

  // Start with the pre-fix textLocation 0.90 config failing on 25/30 (83.3%).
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
  const opts = (build) =>
    optionsFor(boston, { asOf: "2026-12-11" }, build);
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

  // Verify street-only loss AND full address loss on shared dimock, plural-weekday,
  // and hybrid cards each fail specifically on physicalLocation and reopen probation.
  const addressLossFixtures = [
    streetLostHtml,
    `<h2 class="listing-group-title">December 11, 2026</h2>${[
      ...Array.from({ length: 25 }, (_, i) =>
        bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        stripBostonAddress(bostonCardTemplates.dimock(`node-d${i}`)),
      ),
    ].join("")}`,
    `<h2 class="listing-group-title">December 11, 2026</h2>${[
      ...Array.from({ length: 25 }, (_, i) =>
        bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        stripBostonAddress(bostonCardTemplates.pluralWeekday(`node-w${i}`)),
      ),
    ].join("")}`,
    `<h2 class="listing-group-title">December 11, 2026</h2>${[
      ...Array.from({ length: 25 }, (_, i) =>
        bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        stripBostonAddress(bostonCardTemplates.hybrid(`node-h${i}`)),
      ),
    ].join("")}`,
    `<h2 class="listing-group-title">December 11, 2026</h2>${[
      ...Array.from({ length: 25 }, (_, i) =>
        bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        bostonCardTemplates.hybridWithheld(`node-tbd${i}`),
      ),
    ].join("")}`,
    // Neutral physical cards with a Zoom link whose address block disappears
    // must fail physicalLocation (25/30 = 83.3%) rather than passing as online.
    `<h2 class="listing-group-title">December 11, 2026</h2>${[
      ...Array.from({ length: 25 }, (_, i) =>
        bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        stripBostonAddress(bostonCardTemplates.neutralZoom(`node-nz${i}`)),
      ),
    ].join("")}`,
    // Registration and check-in wording variants whose address disappears must
    // stay in the physicalLocation denominator and fail (reopening probation).
    ...[
      bostonCardTemplates.registrationOnlineOnly,
      bostonCardTemplates.onlineOnlyEventRegistration,
      bostonCardTemplates.registrationOfferedOnlineOnly,
      bostonCardTemplates.virtualCheckIn,
      bostonCardTemplates.onlineOnlyForRegistration,
    ].map(
      (tpl, variant) =>
        `<h2 class="listing-group-title">December 11, 2026</h2>${[
          ...Array.from({ length: 25 }, (_, i) =>
            bostonCardTemplates.physical(`node-p${i}`, `City Hall ${i}`),
          ),
          ...Array.from({ length: 5 }, (_, i) =>
            stripBostonAddress(tpl(`node-reg${variant}-${i}`)),
          ),
        ].join("")}`,
    ),
  ];
  // Include a repeated check-in/registration failure after probation restarts
  // to verify two retries of the same broken page cannot close the repair.
  addressLossFixtures.push(
    addressLossFixtures.at(-2),
    addressLossFixtures.at(-1),
  );
  for (const [idx, badHtml] of addressLossFixtures.entries()) {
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
      transportFactory: serve(badHtml),
    });
    assert.equal(badRes.status, "repair_needed");
    assert.equal(
      j.run(badJob.runId).result.quality.failures[0].field,
      "physicalLocation",
    );
    assert.equal(j.repairs()[0].status, "open");
    assert.deepEqual(j.resolveRepairs("build-new"), []);
  }

  // Two all-online retries (including the legacy VIRTUAL VISIT BIT.LY/BPLWESTEND
  // street label + 29 explicit online cards) must NOT close an address repair.
  const allOnlineHtml = `<h2 class="listing-group-title">December 11, 2026</h2>${[
    bostonCardTemplates.bplWestEndVirtual("node-bpl0"),
    ...Array.from({ length: 29 }, (_, i) =>
      bostonCardTemplates.onlineOnlyMultiDay(`node-on${i}`),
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

test("TEC tribePlaceClaims preserves native venue ID, streetAddress, exact alias signature, normalized US country, and virtual/withheld/missing states", () => {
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

  const [withheld] = tribePlaceClaims(
    { id: 56, venue: "TBA" },
    "tec:example.org",
  );
  assert.equal(withheld.attendance, "withheld");

  const [missing] = tribePlaceClaims({}, "tec:example.org");
  assert.equal(missing.attendance, "unknown");
  assert.equal(missing.nativeId, null);
});
