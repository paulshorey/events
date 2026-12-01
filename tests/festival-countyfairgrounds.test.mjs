import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registry } from "../src/registry.mjs";
import { evaluate, parseApi } from "../src/worker.mjs";
const configs = await registry();
const config = configs.find((c) => c.id === "url-008");
const body = await readFile(
  new URL("fixtures/countyfairgrounds-state.json", import.meta.url),
  "utf8",
);
const url =
  "https://www.countyfairgrounds.net/ajax/ajax_state.php?state=AL&eventtype=all";

test("Countyfairgrounds registers one JSON request per state with the observed endpoint", () => {
  assert.equal(config.entrypoints.length, 50);
  assert.equal(new Set(config.entrypoints.map((e) => e.url)).size, 50);
  for (const entry of config.entrypoints) {
    assert.equal(entry.kind, "api");
    assert.match(
      entry.url,
      /\/ajax\/ajax_state\.php\?state=[A-Z]{2}&eventtype=all$/,
    );
  }
});

test("Countyfairgrounds state events keep source dates, place fields and a stable source link", () => {
  const parsed = parseApi(body, url, config, { kind: "api" });
  assert.equal(parsed.records.length, 3);
  assert.equal(parsed.terminal, true);
  assert.equal(parsed.coverage, "api-query");
  assert.equal(parsed.nextRequests.length, 0);
  const [first] = parsed.records;
  assert.equal(first.title, "Greater Gulf State Fair");
  assert.equal(first.startDate, "2026-10-30");
  assert.equal(first.endDate, "2026-11-08");
  assert.equal(first.sourceRecordId, "2027");
  assert.equal(
    first.url,
    "https://www.countyfairgrounds.net/state.php?state=AL#event-2027",
  );
  assert.equal(first.location.locality, "Mobile");
  assert.equal(first.location.region, "AL");
  assert.equal(first.startLocal, null);
  assert.equal(first.raw.website, "https://www.greatergulfstatefair.com/");
  assert.deepEqual(
    first.categoryTags.map((t) => t.label),
    ["State Fair"],
  );
});

test("Countyfairgrounds flags rejected rows and refuses a changed contract", () => {
  const events = JSON.parse(body);
  events[1].EndDate = "2026-01-01";
  const parsed = parseApi(JSON.stringify(events), url, config, {});
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.rejected, 1);
  assert.ok(
    parsed.issues.some((i) => i.code === "records_require_parse_review"),
  );
  assert.deepEqual(parseApi("[]", url, config, {}).records, []);
  assert.throws(() => parseApi("<html>", url, config, {}), /non-JSON/);
  assert.throws(() => parseApi("{}", url, config, {}), /event array/);
  assert.throws(
    () => parseApi(JSON.stringify([{ EventNum: 1 }]), url, config, {}),
    /identity or dates/,
  );
  assert.throws(
    () =>
      parseApi(
        body,
        "https://www.countyfairgrounds.net/ajax/ajax_state.php?eventtype=all",
        config,
        {},
      ),
    /state parameter/,
  );
});

test("an uncorroborated empty state leaves the national catalogue partial", () => {
  const pages = config.entrypoints.map((entry, index) => ({
    kind: "api",
    state: "done",
    result: parseApi(
      JSON.stringify(
        index === 0
          ? []
          : JSON.parse(body).map((row) => ({
              ...row,
              EventNum: row.EventNum + index * 100000,
            })),
      ),
      entry.url,
      config,
      {},
    ),
  }));
  const records = pages.flatMap((p) => p.result.records);
  const result = evaluate(
    { pages: () => pages, records: () => records, collection: () => ({}) },
    { config, options: { asOf: "2026-10-30", transport: "api" } },
  );
  assert.equal(result.outcome, "partial");
  assert.deepEqual(result.issues, [
    {
      code: "unverified_empty_state",
      state: new URL(config.entrypoints[0].url).searchParams.get("state"),
    },
  ]);
});

test("Countyfairgrounds retains exact publisher IDs and reversed dates for review", async () => {
  // Frozen run 3105778d-5adb-413d-b28f-5470b57c8736, pages 38, 45, 58.
  const rejectedRows = JSON.parse(
    await readFile(
      new URL(
        "fixtures/countyfairgrounds-reversed-dates.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  for (const row of rejectedRows) {
    const parsed = parseApi(
      JSON.stringify([...JSON.parse(body), row]),
      url.replace("state=AL", "state=" + row.LocationState),
      config,
      {},
    );
    assert.equal(parsed.records.length, 3);
    assert.deepEqual(parsed.sourceItemIds.at(-1), String(row.EventNum));
    assert.deepEqual(parsed.issues[0], {
      code: "records_require_parse_review",
      count: 1,
      examples: [
        {
          candidate: 4,
          sourceItemId: String(row.EventNum),
          state: row.LocationState,
          reason: "end_before_start",
          startDate: row.StartDate,
          endDate: row.EndDate,
        },
      ],
    });
    assert.deepEqual(parsed.candidateAccounting, {
      observed: 4,
      rejected: 1,
      unmatchedCards: 0,
      duplicates: 0,
      unexplained: 0,
    });
    const result = evaluate(
      {
        pages: () => [{ kind: "api", state: "done", result: parsed }],
        records: () => parsed.records,
        collection: () => ({}),
      },
      { config, options: { asOf: "2026-11-24", transport: "api" } },
    );
    assert.equal(result.outcome, "partial");
    assert.equal(result.observedSourceItems, 4);
    assert.equal(result.quality.status, "failed");
    assert.ok(
      result.quality.failures.some((f) => f.rule === "maxRejectedRate"),
    );
    assert.equal(result.quality.metrics.rates.city, 1);
  }
});

test("Countyfairgrounds bounds issue evidence and accounts for repeated rows and malformed dates", () => {
  const [good] = JSON.parse(body);
  const invalid = Array.from({ length: 8 }, (_, i) => ({
    ...good,
    EventNum: 51000 + i,
    EndDate: "2027-02-30",
  }));
  const parsed = parseApi(
    JSON.stringify([good, good, ...invalid]),
    url,
    config,
    {},
  );
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.sourceItemIds.length, 10);
  assert.deepEqual(parsed.candidateAccounting, {
    observed: 10,
    rejected: 8,
    unmatchedCards: 0,
    duplicates: 1,
    unexplained: 0,
  });
  assert.equal(parsed.issues[0].examples.length, 5);
  assert.ok(
    parsed.issues[0].examples.every((e) => e.reason === "invalid_end_date"),
  );
  const badStart = parseApi(
    JSON.stringify([{ ...good, StartDate: "2027-01-03 10:00" }]),
    url,
    config,
    {},
  );
  assert.equal(badStart.issues[0].examples[0].reason, "invalid_start_date");
});
