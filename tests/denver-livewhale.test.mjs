import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Journal } from "../src/storage/journal.mjs";
import { parseApi, optionsFor } from "../src/worker.mjs";
import { registry } from "../src/registry.mjs";
import { liveWhaleWindowUrl } from "../src/adapters/livewhale.mjs";

// Selected factual fields from the DU calendar response captured Dec 1, 2026.
// ID 22167's detail markup describes a Feb 18 afternoon fair but exposes a
// November–February structured span (the Dec 1 API row is a daily projection).
const samples = JSON.parse(
  readFileSync(new URL("./fixtures/denver-livewhale.json", import.meta.url)),
);
const config = {
  ...(await registry()).find((c) => c.id === "url-101"),
  asOf: "2026-12-01",
  apiPageSize: 3,
};
const url = liveWhaleWindowUrl(config, config.asOf);
function page(n) {
  return {
    meta: {
      type: "events",
      total_results: 5,
      total_pages: 2,
      page: n,
      per_page: 3,
      response_fields: ["location", "event_types", "last_modified"],
    },
    links: {
      self: n === 1 ? url : url + "?page=2",
      next: n === 1 ? url + "?page=2" : null,
    },
    data: structuredClone(n === 1 ? samples.slice(0, 3) : samples.slice(3)),
  };
}
const parse = (data, endpoint = url) =>
  parseApi(JSON.stringify(data), endpoint, config, {});
test("Denver defaults the query date to the publisher's local day", (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-12-01T06:30:00Z"),
  });
  assert.equal(config.timeZone, "America/Denver");
  assert.equal(optionsFor(config, {}).asOf, "2026-11-30");
});
test("Denver seeds the bounded query and conserves source identities across pages and exclusions", () => {
  const journal = new Journal(":memory:");
  try {
    journal.register([config]);
    const run = journal.enqueue(
      config.id,
      optionsFor(config, { asOf: config.asOf }),
    );
    assert.equal(journal.pages(run.runId)[0].url, url);
  } finally {
    journal.close();
  }
  assert.match(
    liveWhaleWindowUrl(config, "2028-02-24"),
    /end_date\/2028-03-08\//,
  );
  const first = parse(page(1)),
    next = first.nextRequests[0];
  assert.equal(first.terminal, false);
  assert.equal(first.expectedTotal, 5);
  assert.deepEqual(first.excluded, [
    { id: "22167", reason: "ambiguous_multiday_display", index: 0 },
  ]);
  const second = parse(page(2), next.url);
  assert.equal(second.terminal, true);
  assert.equal(second.nextRequests.length, 0);
  assert.equal(first.sourceItemIds.length + second.sourceItemIds.length, 5);
  const [away, online] = first.records,
    [withheld, tbd] = second.records;
  assert.equal(away.sourceRecordId, "19486");
  assert.equal(away.startLocal, "2026-12-01T19:00:00-07:00");
  assert.equal(away.location.formattedAddress, "Colorado Springs, Colo.");
  assert.equal(away.location.locality, null);
  assert.equal(away.placeClaims[0].role, "away");
  assert.equal(online.placeClaims[0].role, "virtual");
  assert.equal(online.location, null);
  assert.ok(online.warnings.includes("online_or_hybrid_event"));
  for (const r of [withheld, tbd]) {
    assert.equal(r.location, null);
    assert.equal(r.geoCoordinates, null);
    assert.equal(r.placeClaims[0].attendance, "withheld");
    assert.ok(r.warnings.includes("physical_location_withheld_or_unconfirmed"));
  }
});
test("Denver prevents false completion on count, scope, cursor and row drift", () => {
  for (const change of [
    (p) => (p.links.next = null),
    (p) => (p.links.next = url + "?page=1"),
    (p) =>
      (p.links.next =
        url.replace("calendar.du.edu", "example.org") + "?page=2"),
    (p) =>
      (p.links.next =
        url.replace("end_date/2026-12-14", "end_date/2027-01-01") + "?page=2"),
    (p) => (p.meta.page = 2),
    (p) => (p.meta.total_pages = 3),
    (p) => p.meta.response_fields.pop(),
    (p) => p.data.pop(),
    (p) => delete p.data[0].id,
  ]) {
    const data = page(1);
    change(data);
    assert.throws(() => parse(data), { code: "contract_changed" });
  }
  const data = page(1);
  data.data[1].date_iso = "2026-12-15T19:00:00-07:00";
  assert.deepEqual(parse(data).issues, [
    { code: "invalid_livewhale_fields", id: "19486", index: 1 },
  ]);
});
test("Denver excludes a timed display row when its native start conflicts", () => {
  const data = page(1);
  data.data[1].repeats_start = "2026-11-29 02:00:00";
  const result = parse(data);
  assert.ok(result.sourceItemIds.includes("19486"));
  assert.ok(
    !result.records.some((record) => record.sourceRecordId === "19486"),
  );
  assert.deepEqual(result.excluded.at(-1), {
    id: "19486",
    reason: "ambiguous_multiday_display",
    index: 1,
  });
});
test("Denver keeps genuine all-day dates and distinguishes recurring occurrences across windows", () => {
  const data = page(1);
  const item = data.data[0];
  item.repeats_start = item.repeats_end = null;
  item.repeats = "weekly";
  item.is_canceled = 1;
  let record = parse(data).records[0];
  assert.equal(record.startDate, "2026-12-01");
  assert.equal(record.startLocal, null);
  assert.equal(record.endDate, null);
  assert.equal(record.allDay, true);
  assert.equal(record.sourceRecordId, "22167|2026-12-01T00:00:00-07:00");
  assert.ok(record.warnings.includes("source_marks_event_canceled"));
  item.date_iso = "2026-12-08T00:00:00-07:00";
  record = parse(data).records[0];
  assert.equal(record.sourceRecordId, "22167|2026-12-08T00:00:00-07:00");
});
