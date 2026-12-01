import test from "node:test";
import assert from "node:assert/strict";
import {
  readTulaneRun,
  compareTulaneCoverage,
} from "../src/research/tulane-coverage.mjs";

const site = "https://events.tulane.edu/content/";
const scope = [{ kind: "api", url: "https://events.tulane.edu/?day={asOf}" }];
const sourceUrl = "https://tulane.campuslabs.com/engage";
const start = "2026-12-01T19:00:00-06:00",
  end = "2026-12-01T20:00:00-06:00";
const node = (id, slug, title = "Piano concert") => ({
  sourceRecordId: "node:" + id,
  url: site + slug,
  title,
  startLocal: start,
  endLocal: end,
  evidence: { contentHash: "detail-" + id },
});
function run(runId, links, nodes, asOf = "2026-12-01") {
  return readTulaneRun(
    {
      run: () => ({
        collection_id: "url-102",
        config: { apiFormat: "tulane-drupal", entrypoints: scope },
        result: { issues: [{ code: "tulane_pager_tied_start" }] },
        options: { asOf },
        status: "partial",
      }),
      pages: () =>
        links.map((ids, i) => ({
          id: i + 1,
          kind: "api",
          state: "done",
          content_hash: "list-" + i,
          result: {
            method: "tulane-drupal-day",
            observedCount: ids.length,
            sourceItemIds: ids.map((id) => site + id),
          },
        })),
      records: () => nodes,
    },
    runId,
  );
}
const first = run(
  "a",
  [["old", "repeat"], ["repeat"]],
  [node(1, "old"), node(2, "repeat", "Poster fair")],
);
const second = run(
  "b",
  [["renamed", "missing"]],
  [node(1, "renamed"), node(3, "missing", "Poster fair")],
);
const item = (
  id,
  title,
  start = "Wed, 02 Dec 2026 01:00:00 GMT",
  end = "Wed, 02 Dec 2026 02:00:00 GMT",
) =>
  `<item><guid>${sourceUrl}/event/${id}</guid><link>${sourceUrl}/event/${id}</link><title>${title}</title><start xmlns="events">${start}</start><end xmlns="events">${end}</end></item>`;
const xml = (items) =>
  Buffer.from(
    `<rss><channel><link>${sourceUrl}/events</link><title>Tulane University Public Events</title><category>Public Events</category><lastBuildDate>Tue, 01 Dec 2026 22:05:43 GMT</lastBuildDate>${items.join("")}</channel></rss>`,
  );

test("compares independent journaled listing URLs and Drupal node IDs without altering their coverage", () => {
  const report = compareTulaneCoverage(first, second);
  assert.equal(report.evidenceOnly, true);
  assert.deepEqual(
    report.runs.map((r) => r.status),
    ["partial", "partial"],
  );
  assert.deepEqual(report.runs[0].repeatedLinks, [
    { url: site + "repeat", pageIds: [1, 2] },
  ]);
  assert.deepEqual(
    report.drupalMembership.onlyInSecondListing.map((i) => i.url),
    [site + "renamed", site + "missing"],
  );
  assert.deepEqual(
    report.drupalMembership.nodesOnlyInSecond.map((i) => i.nodeId),
    ["node:3"],
  );
  assert.equal(report.drupalMembership.combinedDistinctLinks, 4);
  assert.equal(report.drupalMembership.combinedDistinctNodes, 3);
  assert.throws(() => compareTulaneCoverage(first, first), /distinct/);
  assert.throws(
    () => compareTulaneCoverage(first, run("b", [], [], "2026-12-05")),
    /same date/,
  );
  assert.throws(
    () => compareTulaneCoverage(first, { ...second, scope: [] }),
    /entrypoints/,
  );
});

test("keeps WaveSync candidate associations and unknown IDs separate across the Central day boundary", () => {
  const report = compareTulaneCoverage(
    first,
    second,
    xml([
      item(100, "Poster fair"), // Same title and both instants on two Drupal nodes.
      item(101, "Piano concert", "Wed, 02 Dec 2026 01:30:00 GMT"), // Different start.
      item(
        102,
        "Prior day",
        "Mon, 30 Nov 2026 22:00:00 GMT",
        "Tue, 01 Dec 2026 06:00:00 GMT",
      ),
      item(
        103,
        "Ongoing",
        "Tue, 01 Sep 2026 05:00:00 GMT",
        "Fri, 01 Jan 2027 06:00:00 GMT",
      ),
    ]),
  ).waveSyncPublicExport;
  assert.equal(report.feedItems, 4);
  assert.equal(report.eventsOverlappingDay, 3);
  assert.deepEqual(
    report.candidates[0].drupalObservations.map((n) => n.nodeId),
    ["node:2", "node:3"],
  );
  assert.equal(report.candidates.length, 1);
  assert.deepEqual(
    report.unmatchedWaveSync.map((i) => i.guid),
    [sourceUrl + "/event/101", sourceUrl + "/event/103"],
  );
  assert.deepEqual(
    report.unmatchedDrupal.map((i) => i.nodeId),
    ["node:1"],
  );
  assert.match(report.sha256, /^[a-f\d]{64}$/);
  const truncated = xml([item(100, "A"), item(101, "B")]).subarray(0, -40);
  assert.throws(
    () => compareTulaneCoverage(first, null, truncated),
    /complete Tulane WaveSync/,
  );
  assert.throws(
    () =>
      compareTulaneCoverage(first, null, xml([item(100, "A"), item(100, "B")])),
    /unique/,
  );
  assert.throws(
    () =>
      compareTulaneCoverage(first, null, Buffer.from("<html>denied</html>")),
    /RSS channel/,
  );
  assert.throws(
    () =>
      compareTulaneCoverage(first, null, xml([item(1, "Bad time", "no date")])),
    /explicit offset/,
  );
});
