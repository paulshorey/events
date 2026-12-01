import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseApi } from "../src/worker.mjs";
import { parseDocument } from "../src/adapters/document.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const config = {
  ...JSON.parse(read("../sources/registry.json")).find(
    (s) => s.id === "url-102",
  ),
  asOf: "2026-12-01",
};
const url = config.entrypoints[0].url.replaceAll("{asOf}", config.asOf);
const listing = read("fixtures/tulane-day.html");
const detail = read("fixtures/tulane-event.html");
const parseList = (html = listing) =>
  parseApi(html, url, config, { kind: "api" });
const task = parseList().nextRequests[0];
const parseDetail = (html = detail) =>
  parseDocument({ html, url: task.url, config, task });

test("Tulane binds one detail per title and follows only the next day-filtered page", () => {
  const p = parseList();
  assert.equal(p.terminal, false);
  assert.equal(p.nextRequests.length, 2);
  assert.deepEqual(p.sourceItemIds, [task.url]);
  assert.equal(p.nextRequests[1].url, url + "&page=1");
  assert.equal(
    parseList(
      listing.replace(/<ul class="js-pager__items pager".*?<\/ul>/s, ""),
    ).terminal,
    true,
  );
  for (const bad of [
    listing.replace("page=1", "page=7"),
    listing.replace("5D=2026-12-01", "5D=2026-12-02"),
    listing.replace('rel="next"', 'rel="prev"'),
    listing.replace('value="2026-12-01"', 'value=""'),
    listing.replace(/href="\/content\//g, 'href="https://example.com/content/'),
    listing.replace('class="views-row"', 'class="row"'),
  ])
    assert.throws(() => parseList(bad), { code: "contract_changed" });
});

test("Tulane node identity, time boundaries and room come from the linked event", () => {
  const {
    records: [event],
  } = parseDetail();
  assert.equal(event.sourceRecordId, "node:38594");
  assert.equal(event.startLocal, "2026-12-01T11:00:00-06:00");
  assert.equal(event.endLocal, "2026-12-01T13:00:00-06:00");
  assert.equal(event.location.venue, "LBC - 1st Floor, Main Hallway");
  assert.equal(event.location.locality, null);
  assert.equal(event.evidence.listingUrl, url);
  const virtual = parseDetail(
    detail.replace(event.location.venue, "Online via Zoom"),
  ).records[0];
  assert.equal(virtual.location, null);
  assert.ok(virtual.warnings.includes("virtual_location_present"));
  const application = parseDetail(
    detail.replace(
      event.location.venue,
      "Apply online: Visit the CPS website for more information",
    ),
  ).records[0];
  assert.equal(application.location, null);
  assert.equal(application.raw.room, null);
  assert.ok(!application.warnings.includes("virtual_location_present"));
  assert.equal(
    parseDetail(
      detail.replace(/<time datetime="2026-12-01T13[^<]*<\/time>/, ""),
    ).records[0].endDate,
    null,
  );
  for (const bad of [
    detail.replace("node-38594", "node"),
    detail.replace("content/tulane-", "content/unrelated-"),
    detail.replace("11:00:00-06:00", "10:00:00-06:00"),
    detail.replace("13:00:00-06:00", "13:00:00"),
    detail.replace(
      "1pm</time>",
      '1pm</time><time datetime="2026-12-01T18:00:00-06:00">6pm</time>',
    ),
  ])
    assert.throws(() => parseDetail(bad), { code: "contract_changed" });
});

test("a time tie across Drupal pages stays partial even with two distinct identities", () => {
  const first = parseList();
  const next = first.nextRequests.find((r) => r.kind === "api");
  const lastPage = listing
    .replace(/<ul class="js-pager__items pager".*?<\/ul>/s, "")
    .replaceAll("tulane-tuesday-cookies-hot-cocoa", "a-different-event");
  const result = parseApi(lastPage, next.url, config, next);
  assert.equal(result.terminal, true);
  assert.notDeepEqual(result.sourceItemIds, first.sourceItemIds);
  assert.deepEqual(result.issues, [
    {
      code: "tulane_pager_tied_start",
      previous: { url: task.url, start: task.meta.listingStart },
      current: { url: result.sourceItemIds[0], start: task.meta.listingStart },
    },
  ]);
  assert.deepEqual(
    parseApi(lastPage.replaceAll("T11:00", "T12:00"), next.url, config, next)
      .issues,
    [],
  );
  assert.equal(
    parseApi(lastPage.replaceAll("T11:00", "T10:00"), next.url, config, next)
      .issues[0].code,
    "tulane_listing_order_changed",
  );
  assert.equal(
    parseApi(lastPage, next.url, config, { meta: {} }).issues[0].code,
    "tulane_pager_boundary_unverified",
  );
});

test("a full Tulane page without the expected pager has an unverified end", () => {
  const row = listing.match(/<li class="views-row">.*?<\/li>/s)[0];
  const result = parseList(
    listing
      .replace(
        row,
        Array.from({ length: 10 }, (_, i) =>
          row.replaceAll("tulane-tuesday-cookies-hot-cocoa", `event-${i}`),
        ).join(""),
      )
      .replace(/<ul class="js-pager__items pager".*?<\/ul>/s, ""),
  );
  assert.equal(result.terminal, false);
  assert.equal(new Set(result.sourceItemIds).size, 10);
  assert.deepEqual(result.issues, [
    { code: "tulane_pager_terminal_unverified", rows: 10 },
  ]);
});
