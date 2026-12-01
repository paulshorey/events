import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registry } from "../src/registry.mjs";
import { parseApi } from "../src/worker.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { assessQuality } from "../src/quality.mjs";

const configs = await registry();
const config = (id, extra = {}) => ({
  ...configs.find((c) => c.id === id),
  asOf: "2026-11-05",
  ...extra,
});
const fixture = (name) =>
  readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8");

// Build a small page envelope around original publisher rows. The checked-in
// capture is an excerpt of a 100-row page and cannot establish a terminal count.
async function chicagoPage() {
  const excerpt = JSON.parse(await fixture("uchicago-live.json"));
  const extra = JSON.parse(await fixture("uchicago-occurrences.json"));
  const data = [...excerpt.data, ...extra];
  const c = config("url-096", { apiPageSize: data.length });
  const url = c.entrypoints[0].url.replaceAll("{asOf}", c.asOf);
  const body = {
    meta: {
      ...excerpt.meta,
      per_page: data.length,
      total_results: data.length + 1,
      total_pages: 2,
      page: 1,
    },
    links: { self: url, next: url + "?page=2" },
    data,
  };
  return { c, url, body };
}

test("UChicago accounts for display copies, event-local clocks and online-only locations", async () => {
  const { c, url, body } = await chicagoPage();
  const r = parseApi(JSON.stringify(body), url, c, {});
  assert.equal(r.coverage, "api-query");
  assert.equal(r.terminal, false);
  assert.equal(r.nextRequests[0].url, url + "?page=2");
  assert.equal(r.nextRequests[0].kind, "api");
  assert.equal(r.expectedTotal, 7);
  assert.equal(r.sourceItemIds.length, 6);
  assert.equal(r.records.length, 5);
  assert.deepEqual(r.excluded, [
    {
      id: "282129|2026-11-05T00:00:00-06:00",
      index: 0,
      reason: "ambiguous_multiday_display",
    },
  ]);
  assert.equal(r.rejected, 0);
  assert.equal(assessQuality(r.records, [r], c.quality).status, "passed");
  const allDay = r.records.find((e) => e.allDay);
  assert.equal(allDay.startDate, "2026-12-12");
  assert.equal(allDay.startLocal, null);
  assert.equal(allDay.endDate, null);
  const recurring = r.records.find((e) => e.raw.id === 276647);
  assert.equal(recurring.startLocal, "2026-11-05T09:00:00-06:00");
  assert.match(recurring.location.formattedAddress, /Neubauer/);
  assert.ok(recurring.warnings.includes("recurring_series_occurrence"));
  const france = r.records.find((e) => e.raw.id === 283030);
  assert.equal(france.sourceRecordId, "283030|2026-11-12T02:30:00-06:00");
  assert.equal(france.startLocal, "2026-11-12T09:30:00+01:00");
  assert.equal(france.endLocal, "2026-11-12T17:00:00+01:00");
  assert.equal(france.timeZone, "Europe/Brussels");
  assert.equal(france.location.locality, null);
  const online = r.records.find((e) => e.raw.id === 278284);
  assert.equal(online.location, null);
  assert.equal(online.geoCoordinates, null);
  assert.ok(online.warnings.includes("online_or_hybrid_event"));
  assert.deepEqual(online.raw.campus, body.data[5].event_types_campus);
  // A malformed source date remains attributable to a row in the capture.
  body.data[5].repeats_start = "invalid";
  const broken = parseApi(JSON.stringify(body), url, c, {});
  assert.equal(broken.rejected, 1);
  assert.equal(broken.issues[0].index, 5);
  assert.equal(
    assessQuality(broken.records, [broken], c.quality).status,
    "failed",
  );
});

test("UChicago accepts a reconciled last page and rejects cursor, count, scope and identity drift", async () => {
  const { c, url, body } = await chicagoPage();
  const next = url + "?page=2";
  const last = {
    meta: { ...body.meta, page: 2 },
    links: { self: next, next: null },
    data: body.data.slice(-1),
  };
  const result = parseApi(JSON.stringify(last), next, c, {});
  assert.equal(result.terminal, true);
  assert.deepEqual(result.nextRequests, []);
  const stale = { ...body.data[0], date_iso: "2026-11-01T00:00:00-05:00", date2_iso: null };
  const bad = [
    { ...body, data: [stale, ...body.data.slice(1)] },
    { ...body, data: body.data.slice(1) },
    {
      ...body,
      links: { self: url, next: "https://elsewhere.example/?page=2" },
    },
    {
      ...body,
      links: { self: url, next: new URL("/live/json/events?page=2", url).href },
    },
    { ...body, links: { self: url, next: url + "?page=3" } },
    { ...body, meta: { ...body.meta, page: 2 } },
    { ...body, meta: { ...body.meta, total_pages: 12 } },
    { ...body, data: body.data.map((e, i) => (i ? e : { ...e, id: null })) },
  ];
  for (const page of bad)
    assert.throws(() => parseApi(JSON.stringify(page), url, c, {}), {
      code: "contract_changed",
    });
  assert.throws(() => parseApi("<html>", url, c, {}), {
    code: "contract_changed",
  });
});

test("Houston iCalendar feed excludes past events, maps zones and unfolds lines", async () => {
  const c = config("url-045"),
    url = c.entrypoints[0].url;
  const r = parseApi(await fixture("houston-city.ics"), url, c, {});
  assert.equal(r.excluded.pastEvents, 1);
  assert.equal(r.records.length, 2);
  const show = r.records.find((x) => x.title.startsWith("Why You Like It"));
  assert.equal(show.startLocal, "2026-11-06T19:30:00");
  assert.equal(show.endLocal, "2026-11-06T21:45:00");
  assert.equal(show.timeZone, "America/Chicago");
  assert.equal(show.timeZoneLabel, "Central Standard Time");
  assert.equal(show.location.venue, "Miller Outdoor Theatre");
  assert.equal(show.location.formattedAddress, "Miller Outdoor Theatre, 6000 Hermann Park Drive");
  assert.equal(show.raw.mapUrl, "https://goo.gl/maps/er3jcSMrC7fNsjoCA");
  assert.match(show.url, /^https:\/\/www\.houstontx\.gov\/events\/#ics-event=[0-9a-f]{16}$/);
  // DTEND of a DATE value is exclusive: a one-day holiday ends the same day.
  const holiday = r.records.find((x) => x.title === "City Holiday");
  assert.equal(holiday.allDay, true);
  assert.equal(holiday.startDate, "2026-11-11");
  assert.equal(holiday.endDate, "2026-11-11");
  assert.equal(holiday.startLocal, null);
  assert.equal(r.terminal, true);
  assert.deepEqual(r.issues, []);
});

test("iCalendar events with an unknown TZID are reported rather than converted by guesswork", async () => {
  const c = config("url-045"),
    url = c.entrypoints[0].url;
  const text = (await fixture("houston-city.ics")).replace(
    "DTSTART;TZID=Central Standard Time:20261106T193000",
    "DTSTART;TZID=Mystery Standard Time:20261106T193000",
  );
  const r = parseApi(text, url, c, {});
  assert.equal(r.records.length, 1);
  assert.ok(r.issues.some((i) => i.code === "events_with_unmapped_time_zone"));
  assert.throws(() => parseApi("not a calendar", url, c, {}), { code: "contract_changed" });
});

test("houston.com converts the structured UTC instant to venue-local time and ignores a zero-length end", async () => {
  const c = config("url-047");
  const r = parseDocument({
    html: await fixture("houston-com-event.html"),
    url: "https://houston.com/events/bowling-for-soup-zu74h1ok",
    config: c,
    task: { depth: 1, kind: "detail", meta: {} },
  });
  assert.equal(r.records.length, 1);
  const e = r.records[0];
  // 2026-11-06T00:30Z is 6:30 PM on November 5 in Central time.
  assert.equal(e.startDate, "2026-11-05");
  assert.equal(e.startLocal, "2026-11-05T18:30:00");
  assert.equal(e.endLocal, null);
  assert.equal(e.endDate, null);
  assert.equal(e.timeZone, "America/Chicago");
  assert.ok(e.warnings.includes("utc_instant_converted_to_collection_time_zone"));
  assert.equal(e.raw.sourceUtc.startDate, "2026-11-06T00:30:00.000Z");
  assert.equal(e.location.venue, "House of Blues Houston");
  assert.equal(e.geoCoordinates.latitude, 29.75377797);
});

test("the houston.com sitemap yields only event detail tasks and never claims completeness", async () => {
  const c = config("url-047");
  const r = parseApi(
    await fixture("houston-com-sitemap.xml"),
    "https://houston.com/events-sitemap.xml",
    c,
    {},
  );
  assert.equal(r.records.length, 0);
  assert.equal(r.coverage, "discovery");
  assert.equal(r.terminal, false);
  assert.ok(r.nextRequests.length >= 2);
  for (const n of r.nextRequests) {
    assert.equal(n.kind, "detail");
    assert.match(new URL(n.url).pathname, /^\/events\/[a-z0-9]/);
  }
  assert.ok(!r.nextRequests.some((n) => /not-an-event|\/events$/.test(n.url)));
  assert.throws(() => parseApi("<html></html>", "https://houston.com/x.xml", c, {}), {
    code: "contract_changed",
  });
});

test("Chicago Parks listing: yearless cards become detail tasks, never guessed years", async () => {
  const c = config("url-042");
  const html = await fixture("chicago-parks-page.html");
  const r = parseDocument({
    html,
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(r.rejected, 0);
  assert.equal(r.observedCount, 3);
  assert.equal(r.records.length, 0);
  const details = r.nextRequests.filter((n) => n.kind === "detail");
  assert.equal(details.length, 3);
  assert.ok(details.every((d) => d.meta.undatedListing));
  assert.equal(details[0].meta.listingDate, "Nov 5");
  // Page 0 with a next link is verified but not terminal.
  assert.equal(r.coverage, "verified-list");
  assert.equal(r.terminal, false);
  assert.ok(r.nextRequests.some((n) => n.kind === "listing" && /page=1$/.test(n.url)));
});

test("Chicago Parks pager: the last page is terminal and a page mismatch fails closed", async () => {
  const c = config("url-042");
  const html = await fixture("chicago-parks-page.html");
  const noNext = html.replace(/<li class="page-item pager__item--next">.*?<\/li>/s, "");
  const last = parseDocument({
    html: noNext,
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(last.terminal, true);
  assert.equal(last.coverage, "verified-list");
  // The server ignored ?page=7 and served the first page again.
  const mismatch = parseDocument({
    html,
    url: `${c.url}?page=7`,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.notEqual(mismatch.coverage, "verified-list");
  assert.equal(mismatch.terminal, false);
  assert.ok(mismatch.issues.some((i) => i.code === "pager_contract_unverified"));
});

test("Chicago Parks detail states the year and clock; a conflicting calendar link is flagged", async () => {
  const c = config("url-042");
  const html = await fixture("chicago-parks-detail.html");
  const url = "https://www.chicagoparkdistrict.com/events/dancing-on-the-spot-berger";
  const r = parseDocument({
    html,
    url,
    config: c,
    task: { depth: 1, kind: "detail", meta: {} },
  });
  assert.equal(r.records.length, 1);
  const e = r.records[0];
  assert.equal(e.startDate, "2026-11-07");
  assert.equal(e.startLocal, "2026-11-07T19:30:00");
  assert.equal(e.endLocal, "2026-11-07T21:00:00");
  assert.equal(e.location.venue, "Berger (Albert) Park");
  assert.equal(e.location.postalCode, "60660");
  assert.deepEqual(
    e.categoryTags.map((t) => t.label),
    ["Dance", "Night Out in the Parks"],
  );
  assert.equal(e.raw.fee, "$15.00");
  assert.deepEqual(e.warnings, []);
  const changed = html.replace("Saturday, 7:30 PM - 9:00 PM", "Saturday, 8:30 PM - 9:00 PM");
  const conflict = parseDocument({
    html: changed,
    url,
    config: c,
    task: { depth: 1, kind: "detail", meta: {} },
  }).records[0];
  assert.ok(conflict.warnings.includes("calendar_link_conflicts_with_visible_datetime"));
  // An overnight clock range is not given an invented end date.
  const overnight = parseDocument({
    html: html.replace("Saturday, 7:30 PM - 9:00 PM", "Saturday, 10:00 PM - 1:00 AM"),
    url,
    config: c,
    task: { depth: 1, kind: "detail", meta: {} },
  }).records[0];
  assert.equal(overnight.endLocal, null);
  assert.ok(overnight.warnings.includes("end_time_requires_date_review"));
});

test("Houston holds past recurring masters, detached exceptions and ambiguous clock boundaries", async () => {
  const base = await fixture("houston-city.ics"), c = config("url-045");
  const parse = (body) => parseApi(body, c.entrypoints[0].url, c, {});
  for (const prop of ["RRULE:FREQ=YEARLY", "RDATE:20261118T090000", "RECURRENCE-ID:20251105T090000"]) {
    const body = base.replace("SUMMARY:Consolidated City Council Meeting", prop + "\nSUMMARY:Consolidated City Council Meeting");
    assert.ok(parse(body).issues.some(i => i.code === "recurrence_rule_not_expanded"));
  }
  const date = "DTSTART;TZID=Central Standard Time:20261106T193000";
  for (const start of ["DTSTART:20261106T193000", "DTSTART:20261106T193000Z"]) {
    const r = parse(base.replace(date, start));
    assert.ok(r.issues.some(i => i.code === "events_with_unmapped_time_zone"));
  }
  assert.ok(parse(base.replace("DTEND;VALUE=DATE:20261112","DTEND;VALUE=DATE:20261110")).rejected);
  assert.ok(parse(base.replace("DTEND;VALUE=DATE:20261112","DTEND;VALUE=DATE:20261111")).rejected);
});

test("Houston reads event properties outside alarms and checks time zones and UIDs", async () => {
  const base = await fixture("houston-city.ics"), c = config("url-045");
  const parse = (body) => parseApi(body, c.entrypoints[0].url, c, {});
  const show = base.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g)
    .find((event) => event.includes("SUMMARY:Why You Like It"));
  const alarm = ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "TRIGGER:-PT15M",
    "DURATION:PT2M", "REPEAT:3", "END:VALARM"].join("\n");
  const withAlarm = base.replace(show, show.replace("END:VEVENT", `${alarm}\nEND:VEVENT`));
  assert.deepEqual(parse(withAlarm).records, parse(base).records);
  assert.throws(() => parse(withAlarm.replace("END:VALARM", "")), { code: "contract_changed" });

  const badZone = base.replace(show, show.replaceAll("Central Standard Time", "America/Houstonn"));
  const unknown = parse(badZone);
  assert.equal(unknown.records.length, 1);
  assert.ok(unknown.issues.some(i => i.code === "events_with_unmapped_time_zone"));

  const changedStart = show.replaceAll("20261106", "20261107");
  const duplicate = parse(base.replace(show, `${show}\n${changedStart}`));
  assert.equal(duplicate.records.length, 2);
  assert.ok(duplicate.issues.some(i => i.code === "duplicate_calendar_identity"));
});

test("Houston omits safely past unzoned entries and holds an unsupported event duration", async () => {
  const base = await fixture("houston-city.ics"), c = config("url-045");
  const parse = (body, asOf) => parseApi(body, c.entrypoints[0].url, { ...c, asOf }, {});
  const show = base.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g)
    .find((event) => event.includes("SUMMARY:Why You Like It"));
  for (const suffix of ["", "Z"]) {
    const unzoned = show.replace(/(DTSTART|DTEND);TZID=Central Standard Time:(\d{8}T\d{6})/g, `$1:$2${suffix}`);
    assert.ok(parse(base.replace(show, unzoned), "2026-11-07").issues.some(i => i.code === "events_with_unmapped_time_zone"));
    const old = parse(base.replace(show, unzoned), "2026-11-08");
    assert.deepEqual(old.issues, []);
    assert.equal(old.excluded.pastEvents, 2);
  }
  const duration = parse(base.replace(show, show.replace(/DTEND[^\n]+/, "DURATION:PT2H")), "2026-11-05");
  assert.equal(duration.rejected, 0);
  assert.ok(duration.issues.some(i => i.code === "calendar_duration_not_expanded"));
});

test("Paul Revere House reconciles the captured count and keeps adjacent sessions distinct", async () => {
  const c = config("url-099", { asOf: "2026-12-01" });
  const url = `${c.apiEndpoint}?per_page=50&page=1&start_date=${c.asOf}`;
  const data = JSON.parse(await fixture("paul-revere-house-events.json"));
  // A publisher-relative event URL should resolve to that publisher's site.
  data.events[0].url = new URL(data.events[0].url).pathname;
  const page = parseApi(JSON.stringify(data), url, c, {});
  assert.equal(page.terminal, true);
  assert.equal(page.expectedTotal, 5);
  assert.equal(page.records.length, page.expectedTotal);
  assert.equal(assessQuality(page.records, [page], c.quality).status, "passed");
  const [first, second] = page.records;
  assert.equal(first.title, second.title);
  assert.notEqual(first.sourceRecordId, second.sourceRecordId);
  assert.deepEqual([first.startDate, second.startDate], ["2026-12-05", "2026-12-06"]);
  for (const event of page.records) {
    assert.equal(new URL(event.url).origin, new URL(c.url).origin);
    assert.equal(event.timeZone, "America/New_York");
    assert.equal(event.location.locality, "Boston");
    assert.equal(event.marketCity, "Boston");
  }
});
