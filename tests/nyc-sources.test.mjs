import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry } from "../src/registry.mjs";
import { parseDocument } from "../src/adapters/document.mjs";
import { evaluate, optionsFor, parseApi, work } from "../src/worker.mjs";
import { Journal } from "../src/storage/journal.mjs";
import {
  algoliaRequestUrl,
  zonedDate,
  zonedMidnightEpoch,
} from "../src/adapters/algolia.mjs";

const configs = await registry();
const config = (id) => configs.find((c) => c.id === id);
const fixture = (name) =>
  readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8");

test("NYC search-index requests carry the as-of midnight in the source time zone", () => {
  const c = config("url-024");
  assert.equal(c.apiFormat, "algolia");
  // Daylight time ends on Nov 1, 2026: Nov 5 midnight is 05:00 UTC, Nov 1 is 04:00 UTC.
  assert.equal(
    zonedMidnightEpoch("2026-11-05", c.timeZone),
    Date.UTC(2026, 10, 5, 5) / 1000,
  );
  assert.equal(
    zonedMidnightEpoch("2026-11-01", c.timeZone),
    Date.UTC(2026, 10, 1, 4) / 1000,
  );
  assert.equal(
    zonedMidnightEpoch("2026-11-02", c.timeZone),
    Date.UTC(2026, 10, 2, 5) / 1000,
  );
  assert.equal(zonedDate(1806033600, c.timeZone), "2027-03-26");
  const url = new URL(algoliaRequestUrl(c, { asOf: "2026-11-05" }));
  assert.equal(url.hostname, new URL(c.apiEndpoint).hostname);
  assert.match(url.searchParams.get("filters"), /endDate >= 1793854800/);
  assert.equal(url.searchParams.get("page"), "0");
  assert.ok(c.allowedHosts.includes(url.hostname));
});

test("NYC Tourism search hits become dated, located observations without detail pages", async () => {
  const c = config("url-024");
  const r = parseApi(
    await fixture("nyc-algolia.json"),
    algoliaRequestUrl(c, { asOf: "2026-11-05" }),
    c,
    { meta: {} },
  );
  assert.equal(r.records.length, 3);
  assert.equal(r.rejected, 0);
  assert.equal(r.terminal, true);
  assert.equal(r.expectedTotal, 3);
  const [auto, open, parade] = r.records;
  assert.equal(auto.startDate, "2027-03-26");
  assert.equal(auto.endDate, "2027-04-04");
  assert.equal(auto.startLocal, null);
  assert.equal(auto.url, "https://www.nyctourism.com/events/new-york-international-auto-show");
  assert.equal(auto.location.venue, "Javits Center");
  assert.equal(auto.location.neighborhood, "Midtown West");
  // A hit without a venue keeps only the published neighborhood label.
  assert.equal(open.location.venue, null);
  assert.equal(open.location.neighborhood, "Citywide");
  assert.equal(parade.startDate, "2026-11-26");
  assert.equal(parade.endDate, "2026-11-26");
  assert.ok(r.records.every((e) => e.sourceRecordId.includes("|")));
});

test("a changed search contract fails closed", () => {
  const c = config("url-024");
  assert.throws(() => parseApi("{}", "https://x.example/", c, { meta: {} }), {
    code: "contract_changed",
  });
  assert.throws(() => parseApi("<html>", "https://x.example/", c, { meta: {} }), {
    code: "contract_changed",
  });
});

test("Javits first month is read from the page payload and chains to the other months", async () => {
  const c = config("url-027");
  const r = parseDocument({
    html: await fixture("javits-calendar.html"),
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(r.records.length, 2);
  assert.equal(r.records[0].title, "ISC EAST");
  assert.equal(r.records[0].startDate, "2026-11-04");
  assert.equal(r.records[0].endDate, "2026-11-05");
  assert.equal(r.records[0].location.venue, "Jacob K. Javits Convention Center");
  assert.equal(r.terminal, false);
  assert.equal(r.nextRequests.length, 1);
  assert.equal(r.nextRequests[0].meta.monthIndex, 1);
  assert.equal(r.nextRequests[0].meta.monthLabel, "Dec");
  assert.deepEqual(r.nextRequests[0].meta.hidden, ["61230", "60898"]);
});

test("Javits month JSON excludes page-hidden, internal and unconfirmed events and ends at the last month", async () => {
  const c = config("url-027"),
    body = await fixture("javits-month.json"),
    meta = { monthIndex: 2, monthLabel: "Jan '27", months: ["Nov", "Dec", "Jan '27"], hidden: ["61230"] };
  const r = parseDocument({
    html: body,
    url: "https://www.javitscenter.com/api/momentus/events?startDate=2027-01-01&endDate=2027-01-31",
    config: c,
    task: { depth: 0, kind: "listing", meta },
  });
  assert.deepEqual(
    r.records.map((e) => e.title),
    ["AI SUMMIT NEW YORK"],
  );
  assert.deepEqual(r.excluded, { hidden: 1, internal: 1, blackout: 0, unconfirmed: 1 });
  assert.equal(r.terminal, true);
  assert.equal(r.nextRequests.length, 0);
  assert.equal(r.coverage, "verified-list");
  assert.throws(
    () =>
      parseDocument({
        html: '{"nope":1}',
        url: c.url,
        config: c,
        task: { depth: 0, kind: "listing", meta },
      }),
    { code: "contract_changed" },
  );
});

test("DoThis week-format calendar resolves row dates inside the group's own week", async () => {
  const c = config("url-033");
  const r = parseDocument({
    html: await fixture("dothis-street-fairs-week.html"),
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.deepEqual(
    r.records.map((e) => [e.title, e.startDate, e.startLocal, e.endLocal]),
    [
      ["Midtown West Fair", "2026-11-07", "2026-11-07T10:00:00", "2026-11-07T18:00:00"],
      ["Veterans Day Festival", "2026-11-11", "2026-11-11T10:00:00", "2026-11-11T18:00:00"],
    ],
  );
  assert.equal(r.coverage, "verified-list");
  assert.equal(r.terminal, true);
  assert.deepEqual(r.issues, []);
  assert.equal(r.records[0].geoCoordinates.latitude, 40.759764);
});

test("DoThis day-format calendar keeps permit rows at date precision and reconciles counts", async () => {
  const c = config("url-033");
  const html = await fixture("dothis-street-fairs-days.html");
  const r = parseDocument({
    html,
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(r.records.length, 13);
  assert.equal(r.rejected, 0);
  assert.equal(r.terminal, true);
  const permit = r.records.find((e) => e.title === "Annual Play Day");
  assert.equal(permit.startLocal, null);
  assert.ok(permit.warnings.includes("permit_window_not_necessarily_public_hours"));
  // A permit row without its own link is still identified by its title.
  const unlinked = r.records.find((e) => e.title.startsWith("Recordando"));
  assert.match(unlinked.url, /#permit-Recordando/);
  const fair = r.records.find((e) => e.title === "Midtown West Fair");
  assert.equal(fair.startLocal, "2026-11-07T10:00:00");
  // A stated total that disagrees with the rows removes the coverage claim.
  const changed = parseDocument({
    html: html.replace("13 street fairs", "14 street fairs"),
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(changed.coverage, "unverified");
  assert.equal(changed.terminal, false);
  assert.equal(changed.issues[0].code, "street_fair_counts_disagree");
});

test("City Guide cards use link dates only when the card weekday and day agree", async () => {
  const c = config("url-030");
  const r = parseDocument({
    html: await fixture("cityguide-cards.html"),
    url: c.url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.deepEqual(
    r.records.map((e) => [e.title, e.startDate, e.endDate, e.startLocal]),
    [
      ["Mindful Matter Market No. 5", "2026-11-07", "2026-11-08", null],
      ["Elie Tahari Madison Avenue Pop-Up", "2026-10-16", "2026-11-09", null],
      ["Here Bk Psychic Parlor", "2026-11-06", "2026-11-06", "2026-11-06T19:00:00"],
    ],
  );
  assert.deepEqual(r.excluded, { past: 2 });
  assert.equal(r.rejected, 1);
  const conflict = r.issues.find((i) => i.code === "card_date_conflict");
  assert.equal(conflict.count, 1);
  // A multi-day card's time is daily, so it is not turned into a range clock.
  assert.ok(r.records[0].warnings.includes("daily_hours_listed_for_multi_day"));
  assert.equal(r.records[0].location.venue, "Meredith Rosen Gallery");
  // Seven of the 33 stated events are not rendered; coverage is not claimed.
  assert.equal(r.coverage, "unverified");
  assert.equal(r.terminal, false);
  assert.ok(r.issues.some((i) => i.code === "listed_total_not_reconciled"));
});

test("NYC Parks aggregate pages continue until an empty page and then verify coverage", async () => {
  const c = config("url-085");
  const url = "https://www.nycgovparks.org/events/festivals/ajax/aggregate/p1";
  const first = parseDocument({
    html: await fixture("nycparks-aggregate-p1.html"),
    url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(first.records.length, 5);
  assert.equal(first.terminal, false);
  assert.equal(first.coverage, "verified-list");
  assert.deepEqual(first.issues, []);
  assert.equal(
    first.nextRequests[0].url,
    "https://www.nycgovparks.org/events/festivals/ajax/aggregate/p2",
  );
  const empty = parseDocument({
    html: await fixture("nycparks-aggregate-p2.html"),
    url: first.nextRequests[0].url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(empty.records.length, 0);
  assert.equal(empty.terminal, true);
  assert.equal(empty.coverage, "verified-list");
  assert.deepEqual(empty.issues, []);
  // A stated total that differs from the cards is reported.
  const mismatch = parseDocument({
    html: (await fixture("nycparks-aggregate-p1.html")).replace(
      "viewing 5 events",
      "viewing 7 events",
    ),
    url,
    config: c,
    task: { depth: 0, kind: "listing", meta: {} },
  });
  assert.equal(mismatch.issues[0].code, "listed_total_not_reconciled");
});

test("only a publisher-confirmed empty week satisfies the zero-record gates", async () => {
  const html = await fixture("dothis-empty-week.html");
  const c = { ...config("url-033"), asOf: "2026-12-02" };
  function check(body, policy = c.quality, probe = false) {
    const page = parseDocument({
      html: body,
      config: c,
      url: c.url,
      task: { kind: "listing", meta: {} },
    });
    return evaluate(
      {
        pages: () => [{ kind: "listing", state: "done", result: page }],
        records: () => [],
        collection: () => ({ last_complete: "prior" }),
        run: () => ({
          options: { transport: "browser" },
          result: { observedRecords: 15 },
        }),
      },
      {
        config: { ...c, quality: policy },
        options: { asOf: c.asOf, transport: "browser", probe },
        expected_total: page.expectedTotal,
      },
    );
  }
  const dated = html.replace(
    "0 street fairs in the next 7 days",
    "0 street fairs in the next 7 days · Wednesday, December 2nd – Tuesday, December 8th",
  );
  assert.equal(check(dated).complete, true);
  assert.equal(
    check(dated.replace("December 8th", "December 15th")).complete,
    false,
  );
  const confirmed = check(html);
  assert.equal(confirmed.complete, true);
  assert.equal(confirmed.quality.emptyWindow.through, "2026-12-08");
  for (const damaged of [
    html.replace("0 street fairs in the next 7 days", "Loading"),
    html.replace("No street fairs listed for December 2 to 8 yet.", ""),
    html.replace('aria-pressed="true"', 'aria-pressed="false"'),
    html.replaceAll("2026-12-02", "2026-11-25"),
    html.replaceAll("December 2 to 8", "December 2 to 3"),
    html.replace("<span>–", "<span>unknown"),
    html.replace(
      'class="cl-cal-empty"',
      'data-type="fair" class="cl-cal-empty"',
    ),
  ])
    assert.equal(check(damaged).complete, false);
  assert.equal(
    check(html, { ...c.quality, allowPublisherConfirmedEmpty: false }).complete,
    false,
  );
  assert.equal(check(html, c.quality, true).complete, false);
});

test("DoThis probation requires two runs that exercise the original failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "events-street-fair-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const c = config("url-033");
  const empty = await fixture("dothis-empty-week.html");
  const populated = await fixture("dothis-street-fairs-days.html");
  const damaged = (await fixture("dothis-street-fairs-week.html")).replace(
    "<td>Sat, Nov 7</td>",
    "<td>Friday</td>",
  );
  const candidateBuild = "street-fair-candidate";

  for (const emptyRepair of [false, true]) {
    const journal = new Journal(":memory:");
    t.after(() => journal.close());
    journal.register([
      { ...c, quality: { ...c.quality, allowPublisherConfirmedEmpty: false } },
    ]);
    const run = async (body, asOf, build = candidateBuild) => {
      const { runId } = journal.enqueue(c.id, optionsFor(c, { asOf }, build));
      const [result] = await work(journal, {
        root,
        runId,
        maxJobs: 1,
        build,
        transportFactory: () => ({
          fetch: async () => ({
            body,
            url: c.url,
            status: 200,
            capture: { path: "fixture.html", hash: "fixture" },
          }),
          close: async () => {},
        }),
      });
      return { ...result, error: journal.run(runId).error };
    };

    if (emptyRepair) {
      const baseline = await run(populated, "2026-11-05", "previous");
      assert.equal(baseline.status, "complete");
      assert.equal(baseline.observedRecords, 13);
    }
    const failure = emptyRepair
      ? await run(empty, "2026-12-02", "previous")
      : await run(damaged, "2026-11-05", "previous");
    assert.equal(failure.status, "repair_needed");
    assert.equal(failure.observedRecords, emptyRepair ? 0 : 1);
    assert.equal(
      failure.issues.some((issue) => issue.code === "record_count_collapsed"),
      emptyRepair,
    );
    const [repair] = journal.repairs();
    const nominate = () => {
      const claim = journal.claimRepair(repair.id, "test");
      journal.probation(repair.id, claim.token, candidateBuild);
    };
    nominate();
    if (!emptyRepair) {
      // The old revision downgrades a publisher-confirmed zero to a quality
      // failure. It shares the row failure's repair code and refreshes its packet.
      const retry = await run(empty, "2026-12-02");
      assert.equal(retry.error.code, failure.error.code);
      const [refreshed] = journal.repairs();
      assert.equal(refreshed.status, "open");
      assert.equal(refreshed.occurrences, 2);
      assert.equal(refreshed.packet.result.observedRecords, 0);
    }
    journal.register([c]);
    nominate();

    const passes = emptyRepair ? empty : populated;
    const passDate = emptyRepair ? "2026-12-02" : "2026-11-05";
    const unrelated = emptyRepair ? populated : empty;
    const unrelatedDate = emptyRepair ? "2026-11-05" : "2026-12-02";
    for (let i = 0; i < 2; i++) {
      assert.equal((await run(unrelated, unrelatedDate)).status, "complete");
      assert.deepEqual(journal.resolveRepairs(candidateBuild), []);
    }
    assert.equal((await run(passes, passDate)).status, "complete");
    assert.deepEqual(journal.resolveRepairs(candidateBuild), []);
    assert.equal((await run(passes, passDate)).status, "complete");
    assert.deepEqual(journal.resolveRepairs(candidateBuild), [repair.id]);
  }
});
