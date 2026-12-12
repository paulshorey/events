import { mkdir, writeFile, rename, readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parseDocument } from "./adapters/document.mjs";
import { parseAlgolia } from "./adapters/algolia.mjs";
import { parseGeoDirectoryPage } from "./adapters/geodirectory.mjs";
import { parseCountyfairgroundsState } from "./adapters/countyfairgrounds.mjs";
import { parseEventfinderPage } from "./adapters/eventfinder.mjs";
import { tribePlaceClaims } from "./place-claims.mjs";
import { parseTribePage } from "../examples/parsers.mjs";
import { parseEventsDcApi } from "./adapters/eventsdc.mjs";
import { parseSfGovApi } from "./adapters/sfgov.mjs";
import { parseLaCityApi } from "./adapters/lacity.mjs";
import { validDate, eventRecord, identityCollisions } from "./records.mjs";
import { feedParsers } from "./adapters/feeds.mjs";
import { fieldSummary, matchDetailBindings } from "./event-fields.mjs";
import { assessQuality } from "./quality.mjs";
import {
  parseSharePointCalendar,
  parseSitemapEntries,
} from "./adapters/regional.mjs";
import { Transport, sleep } from "./runtime/transport.mjs";
import { LeaseLost } from "./storage/journal.mjs";

export async function buildId() {
  const files = [
    "src/records.mjs",
    "src/place-claims.mjs",
    "src/event-fields.mjs",
    "src/quality.mjs",
    "src/worker.mjs",
    "src/runtime/transport.mjs",
    "src/storage/journal.mjs",
    "examples/parsers.mjs",
    "examples/runtime.mjs",
  ];
  for (const name of await readdir(new URL("adapters/", import.meta.url)))
    if (name.endsWith(".mjs")) files.push(`src/adapters/${name}`);
  const hash = createHash("sha256");
  for (const file of files.sort())
    hash
      .update(file)
      .update(await readFile(new URL(`../${file}`, import.meta.url)));
  return hash.digest("hex");
}
export function optionsFor(config, options, build) {
  const asOf =
    options.asOf ??
    new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone }).format(
      new Date(),
    );
  if (!validDate(asOf)) throw new Error("Invalid --as-of YYYY-MM-DD");
  const out = {
    asOf,
    // Large catalogues declare a default budget sized from observed runs.
    maxPages: options.maxPages ?? config.defaultMaxPages ?? 100,
    maxRecords: options.maxRecords ?? config.defaultMaxRecords ?? 10000,
    maxRuntimeMs: options.maxRuntimeMs ?? config.defaultMaxRuntimeMs ?? 180000,
    maxRetries: options.maxRetries ?? 3,
    probe: options.probe ?? false,
    // A collection whose entrypoints are all API/feed requests is an API run.
    transport:
      options.transport ??
      config.defaultTransport ??
      ((config.entrypoints ?? []).length &&
      config.entrypoints.every((e) => typeof e === "object" && e.kind === "api")
        ? "api"
        : "browser"),
    buildId: build,
    perPage: options.perPage ?? 50,
    acceptCountChange: options.acceptCountChange ?? null,
    diagnostics: options.diagnostics ?? false,
    ignoreRobots: options.ignoreRobots ?? true,
  };
  for (const k of [
    "maxPages",
    "maxRecords",
    "maxRuntimeMs",
    "maxRetries",
    "perPage",
  ])
    if (!Number.isSafeInteger(out[k]) || out[k] < 1)
      throw new Error(`Invalid ${k}`);
  if (out.perPage > 50) throw new Error("API page size must be <=50");
  if (!["browser", "api"].includes(out.transport))
    throw new Error("Unknown transport");
  return out;
}
// What an API run actually enumerated, per request format; a collection may
// state its own `scopeBasis`.
const API_SCOPES = {
  geodirectory: "all pages of the default GeoDirectory events query",
  algolia:
    "the configured Algolia index query, filtered on indexed end dates from the as-of date",
  eventfinder:
    "all pages of the POST search with startDateFrom = as-of date, sorted by start date",
  countyfairgrounds:
    "one per-state JSON request per entrypoint (eventtype=all)",
  ics: "the entire published iCalendar feed (past events dropped at parse)",
  "live-json": "all pages of the feed's default upcoming window",
  sitemap: "detail pages listed in the published sitemap",
  "sharepoint-calendar":
    "SharePoint list items with EventDate on or after the as-of date",
  sfgov: "all pages of the sf.gov related-events upcoming list",
  eventsdc: "the Events DC API window from the as-of date",
  lacity: "all offsets of the city calendar API from the as-of date",
};
export function apiScopeBasis(config) {
  if (config.scopeBasis) return config.scopeBasis;
  const scope =
    API_SCOPES[config.apiFormat] ??
    API_SCOPES[config.apiMode] ??
    API_SCOPES[config.apiParser];
  if (scope) return scope;
  return config.apiQuery
    ? `all pages of the recorded start_date query filtered by ${new URLSearchParams(config.apiQuery)}`
    : "all pages of the recorded start_date query";
}
export function parseApi(body, url, config, task, totals) {
  if (config.apiFormat === "geodirectory")
    return parseGeoDirectoryPage(body, url, config, totals);
  if (config.apiFormat === "countyfairgrounds")
    return parseCountyfairgroundsState(body, url, config);
  if (config.apiFormat === "eventfinder")
    return parseEventfinderPage(body, url, config, task);
  if (config.apiMode === "sitemap")
    return parseSitemapEntries({ body, url, config });
  if (config.apiMode === "sharepoint-calendar")
    return parseSharePointCalendar({ body, url, config });
  if (config.apiParser === "eventsdc")
    return parseEventsDcApi(body, url, config);
  if (config.apiParser === "sfgov") return parseSfGovApi(body, url, config);
  if (config.apiParser === "lacity") return parseLaCityApi(body, url, config);
  if (config.apiFormat === "algolia")
    return parseAlgolia(body, url, config, task);
  const feed = feedParsers[config.apiFormat];
  if (config.apiFormat && !feed)
    throw Object.assign(new Error(`Unknown API format ${config.apiFormat}`), {
      code: "contract_changed",
    });
  if (feed) {
    const parsed = feed(body, url, config, task);
    return {
      ...parsed,
      records: parsed.records.map((r) => ({
        ...r,
        validationStatus: "parser-validated",
      })),
    };
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw Object.assign(new Error("API returned non-JSON"), {
      code: "contract_changed",
    });
  }
  const parsed = parseTribePage(data, url),
    page = Number(new URL(url).searchParams.get("page") ?? 1),
    nextRequests = [];
  if (page < parsed.totalPages) {
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    nextRequests.push({
      url: next.href,
      kind: "api",
      depth: 0,
      meta: { pagination: true },
    });
  }
  return {
    records: parsed.records.map((r) => {
      const normalized = eventRecord(
        config,
        { ...r, id: r.sourceRecordId },
        { ...r.evidence, url },
        {
          placeClaims: tribePlaceClaims(
            r.raw?.venue,
            `tec:${config.sourceKey}`,
          ),
        },
      );
      if (!normalized)
        throw Object.assign(
          new Error("API event has invalid dates, times or location shape"),
          { code: "data_quality_error" },
        );
      return { ...normalized, validationStatus: "parser-validated" };
    }),
    nextRequests,
    expectedTotal: parsed.total,
    terminal: page >= parsed.totalPages,
    coverage: "api-query",
    method: "tec-rest",
    issues: [],
    rejected: 0,
    observedCount: parsed.records.length,
    scopeWarning:
      "This run covers the publisher's API response for the recorded start_date query",
  };
}
export function evaluate(journal, run, stopReason) {
  const pages = journal.pages(run.id),
    records = journal.records(run.id),
    pending = pages.filter(
      (p) => p.state === "pending" || p.state === "processing",
    ).length;
  const failed = pages.filter((p) => p.state === "failed").length,
    results = pages.filter((p) => p.state === "done").map((p) => p.result),
    issues = results.flatMap((p) => p.issues ?? []);
  const enumerationResults = pages
    .filter((p) => p.state === "done" && ["listing", "api"].includes(p.kind))
    .map((p) => p.result);
  const exclusions = {};
  for (const { excluded } of enumerationResults) {
    if (Array.isArray(excluded)) {
      for (const item of excluded)
        if (typeof item?.reason === "string")
          exclusions[item.reason] = (exclusions[item.reason] ?? 0) + 1;
    } else {
      for (const [reason, count] of Object.entries(excluded ?? {}))
        if (Number.isSafeInteger(count) && count > 0)
          exclusions[reason] = (exclusions[reason] ?? 0) + count;
    }
  }
  const knownCoverage =
    enumerationResults.length > 0 &&
    enumerationResults.every((p) =>
      ["verified-list", "api-query"].includes(p.coverage),
    );
  const terminal = enumerationResults.some((p) => p.terminal);
  // Some publishers report source items, each of which may expand into
  // multiple occurrence records. Page results retain their publisher IDs.
  const sourceItemIds = enumerationResults.flatMap(
    (p) => p.sourceItemIds ?? [],
  );
  const countsSourceItems =
    enumerationResults.length > 0 &&
    enumerationResults.every((p) => Array.isArray(p.sourceItemIds));
  const observedTotal = countsSourceItems
    ? new Set(sourceItemIds).size
    : records.length;
  if (countsSourceItems && observedTotal !== sourceItemIds.length) {
    const seen = new Map();
    const examples = [];
    for (const page of pages) {
      if (page.state !== "done" || !["listing", "api"].includes(page.kind))
        continue;
      for (const id of page.result.sourceItemIds) {
        if (!seen.has(id)) seen.set(id, page.id);
        else if (examples.length < 20)
          examples.push({ id, firstPage: seen.get(id), repeatedPage: page.id });
      }
    }
    issues.push({
      code: "duplicate_source_item_identity",
      count: sourceItemIds.length - observedTotal,
      examples,
    });
  }
  const countMatches =
    run.expected_total == null || run.expected_total === observedTotal;
  const page = enumerationResults.length === 1 ? enumerationResults[0] : null;
  const emptyWindow =
    run.config.quality?.allowPublisherConfirmedEmpty === true &&
    !records.length &&
    run.expected_total === 0 &&
    page?.emptyWindow?.from === run.options.asOf &&
    page.observedCount === 0 &&
    page.rejected === 0 &&
    terminal &&
    knownCoverage &&
    !issues.length &&
    !pending &&
    !failed &&
    !stopReason &&
    !run.options.probe
      ? page.emptyWindow
      : null;
  const previousId =
    run.config.baselineWindow === "same-as-of"
      ? journal.previousCompleteForDay(run)
      : journal.collection(run.collection_id).last_complete;
  const previous =
    previousId && previousId !== run.id ? journal.run(previousId) : null;
  if (
    !emptyWindow &&
    previous?.result?.observedRecords >= 10 &&
    records.length < previous.result.observedRecords * 0.5 &&
    !run.options.acceptCountChange
  )
    issues.push({
      code: "record_count_collapsed",
      previous: previous.result.observedRecords,
      current: records.length,
    });
  const enumerationComplete =
    !run.options.probe &&
    !stopReason &&
    !pending &&
    !failed &&
    knownCoverage &&
    terminal &&
    countMatches &&
    !issues.length &&
    (records.length > 0 || !!emptyWindow);
  const quality = assessQuality(
    records,
    results,
    run.config.quality,
    previous?.options?.transport === run.options.transport
      ? previous?.result?.quality
      : null,
    emptyWindow,
  );
  issues.push(...quality.failures);
  const complete = enumerationComplete && quality.status !== "failed";
  const upcoming = records.filter(
    (r) => (r.endDate ?? r.startDate) >= run.options.asOf,
  );
  return {
    outcome: complete ? "complete" : "partial",
    complete,
    enumeration: {
      complete: enumerationComplete,
      knownCoverage,
      frontierExhausted:
        !run.options.probe &&
        !stopReason &&
        !pending &&
        !failed &&
        knownCoverage &&
        terminal,
      terminal,
      countMatches,
    },
    quality,
    recordAccounting: {
      exclusions,
      // A listing can expand into multiple normalized occurrences on a detail page.
      // Only sum candidate balances for parsers with an explicit counting unit.
      listingDuplicates:
        results.length && results.every((p) => p.listingWrites)
          ? results.reduce((n, p) => n + p.listingWrites.duplicates, 0)
          : null,
      candidateBalance:
        enumerationResults.length &&
        enumerationResults.every((p) => p.candidateAccounting)
          ? Object.fromEntries(
              [
                "observed",
                "rejected",
                "unmatchedCards",
                "duplicates",
                "unexplained",
              ].map((k) => [
                k,
                enumerationResults.reduce(
                  (n, p) => n + p.candidateAccounting[k],
                  0,
                ),
              ]),
            )
          : null,
    },
    scope: {
      entrypoints: run.config.entrypoints ?? [run.config.url],
      asOf: run.options.asOf,
      transport: run.options.transport,
      basis:
        run.options.transport === "api"
          ? apiScopeBasis(run.config)
          : (run.config.scopeBasis ?? "declared listing interface"),
      validation:
        "core listing fields; not a guarantee of all events on the publisher domain",
    },
    pagesDone: results.length,
    pendingPages: pending,
    failedPages: failed,
    requests: run.requests,
    observedRecords: records.length,
    fieldQuality: fieldSummary(records),
    recordCount: upcoming.length,
    expectedTotal: run.expected_total,
    ...(countsSourceItems ? { observedSourceItems: observedTotal } : {}),
    countMatches,
    issues,
    stopReason:
      stopReason ??
      (complete
        ? "enumeration_exhausted"
        : quality.status === "failed"
          ? "source_quality_failed"
          : run.options.probe
            ? "probe_only"
            : !knownCoverage
              ? "coverage_unverified"
              : !countMatches
                ? "count_mismatch"
                : "enumeration_unverified"),
  };
}
export async function exportRun(journal, id, root) {
  const run = journal.run(id);
  if (!run) throw new Error("Unknown run");
  if (run.status === "running")
    throw new Error("Cannot export an active run as a terminal snapshot");
  const dir = resolve(root, "exports", id, String(run.attempt_no));
  await mkdir(dir, { recursive: true });
  const records = journal
    .records(id)
    .filter((r) => (r.endDate ?? r.startDate) >= run.options.asOf);
  const atomic = async (name, data) => {
    const tmp = join(dir, `${name}.${randomUUID()}.tmp`);
    await writeFile(tmp, data);
    await rename(tmp, join(dir, name));
  };
  await atomic(
    "events.jsonl",
    records.map((r) => JSON.stringify(r)).join("\n") +
      (records.length ? "\n" : ""),
  );
  await atomic(
    "result.json",
    JSON.stringify(
      {
        runId: id,
        collectionId: run.collection_id,
        status: run.status,
        config: run.config,
        options: run.options,
        result: run.result,
        error: run.error,
        records: records.length,
      },
      null,
      2,
    ) + "\n",
  );
  return { directory: dir, records: records.length };
}
export async function work(
  journal,
  {
    root = ".artifacts/framework",
    maxJobs = 1,
    runId = null,
    transportFactory = null,
    build = null,
    onProgress = () => {},
    signal = null,
    // What a stop signal does to the run in hand. A queue worker hands it
    // back ("requeue") so the next worker continues from its checkpoints; an
    // attended foreground command ends it ("cancel"), resumable on request.
    onStop = "requeue",
  } = {},
) {
  const loadedBuild = build ?? (await buildId()),
    owner = `${process.pid}-${randomUUID().slice(0, 8)}`,
    completed = [];
  journal.recover();
  for (let i = 0; i < maxJobs && !signal?.aborted; i++) {
    const run = journal.claim(owner, 60000, runId);
    if (!run) break;
    if (run.options.buildId !== loadedBuild) {
      // Checkpoints parsed by other code are never continued or reparsed
      // here. The frozen run is kept as evidence and the same request starts
      // fresh under the loaded build; a deploy must not fail the source.
      try {
        const fresh = journal.supersede(run.id, run.token, loadedBuild);
        completed.push({
          runId: run.id,
          collectionId: run.collection_id,
          status: "superseded",
          supersededBy: fresh,
        });
        if (runId) runId = fresh;
        i--;
      } catch (error) {
        if (error.code === "lease_lost")
          completed.push({ runId: run.id, status: "ownership_lost" });
        // A journal failure is not a verdict on the request: the run keeps
        // its lease and lease recovery queues it again.
        else if (error.code === "ERR_SQLITE_ERROR") throw error;
        else {
          // The current configuration cannot seed this request again.
          const detail = {
            code: "restart_failed",
            message: error.message.slice(0, 1800),
          };
          journal.finish(
            run.id,
            run.token,
            "repair_needed",
            evaluate(journal, run, detail.code),
            detail,
          );
          completed.push({
            runId: run.id,
            collectionId: run.collection_id,
            status: "repair_needed",
            error: detail,
          });
        }
        if (runId) break;
      }
      continue;
    }
    const start = Date.now();
    let leaseError = null,
      input = null,
      task = null,
      stopReason = null;
    const leaseCheck = () => {
      if (leaseError) throw leaseError;
      journal.assertLease(run.id, run.token);
      if (signal?.aborted)
        throw Object.assign(new Error("Worker stopping"), {
          code: "worker_stopping",
        });
    };
    const runtimeCheck = (waitMs = 0) => {
      if (
        run.active_ms + Date.now() - start + waitMs >=
        run.options.maxRuntimeMs
      )
        throw Object.assign(new Error("Active runtime budget exhausted"), {
          code: "runtime_budget",
        });
    };
    const transport = transportFactory
      ? transportFactory(run)
      : new Transport({ root, run, journal, leaseCheck, runtimeCheck });
    const heartbeat = setInterval(() => {
      try {
        journal.heartbeat(run.id, run.token);
      } catch (error) {
        leaseError = error;
        void transport.close().catch(() => {});
      }
    }, 10000);
    try {
      for (;;) {
        leaseCheck();
        const state = journal.run(run.id),
          count = journal.records(run.id).length;
        if (!journal.pages(run.id).some((p) => p.state === "pending")) break;
        if (state.requests >= state.options.maxPages) {
          stopReason = "request_budget";
          break;
        }
        if (count >= state.options.maxRecords) {
          stopReason = "record_budget";
          break;
        }
        if (
          state.active_ms + Date.now() - start >=
          state.options.maxRuntimeMs
        ) {
          stopReason = "runtime_budget";
          break;
        }
        task = journal.nextPage(run.id, run.token);
        if (!task) break;
        let offHost = null;
        try {
          input = await transport.fetch(task);
        } catch (error) {
          // A listing's detail link may legitimately leave the publisher (a
          // city page that forwards to a venue). Record it and keep going; the
          // listing observation stays un-enriched and the issue is visible.
          if (
            error.code === "scope_violation" &&
            task.kind === "detail" &&
            error.capture
          ) {
            offHost = error.capture.url;
            input = {
              body: "",
              url: error.capture.url ?? task.url,
              capture: error.capture,
              status: 0,
            };
          } else throw error;
        }
        leaseCheck();
        const config = {
          ...run.config,
          maxDepth: run.options.probe ? 0 : run.config.maxDepth,
          asOf: run.options.asOf,
        };
        const parsed = offHost
          ? {
              records: [],
              nextRequests: [],
              issues: [
                {
                  code: "detail_redirected_off_host",
                  requested: task.url,
                  host: new URL(offHost).hostname,
                },
              ],
              method: "detail-off-host-skip",
            }
          : task.kind === "api"
            ? parseApi(input.body, input.url, config, task, input.apiTotals)
            : parseDocument({
                html: input.body,
                url: input.url,
                config,
                task,
                interaction: input.interaction,
              });
        // A page that emits two different events under one identity would
        // lose one silently (parsers dedupe, the journal insert is idempotent).
        const collisions =
          (parsed.identityCollisions ?? 0) +
          identityCollisions(parsed.records ?? []);
        if (collisions)
          (parsed.issues ??= []).push({
            code: "duplicate_record_identity",
            count: collisions,
          });
        parsed.acquisition = {
          url: input.url,
          status: input.status,
          kind: task.kind,
          contentHash: input.capture.hash,
          ...(input.interaction ? { interaction: input.interaction } : {}),
          // Response-header totals (e.g. X-WP-Total) drive pagination; keep
          // them so replay reproduces the original decision.
          ...(input.apiTotals ? { apiTotals: input.apiTotals } : {}),
        };
        for (const r of parsed.records) {
          if (
            !validDate(r.startDate) ||
            !validDate(r.endDate ?? r.startDate) ||
            (r.endDate && r.endDate < r.startDate)
          )
            throw Object.assign(new Error("Invalid extracted calendar date"), {
              code: "data_quality_error",
            });
          const stamp = (evidence) => ({
            ...evidence,
            capture: input.capture.path,
            contentHash: input.capture.hash,
            ...(evidence.details
              ? { details: evidence.details.map(stamp) }
              : {}),
          });
          r.evidence = stamp(r.evidence);
          if (r.fieldEvidence)
            r.fieldEvidence = Object.fromEntries(
              Object.entries(r.fieldEvidence).map(([key, e]) => [
                key,
                stamp(e),
              ]),
            );
        }
        if (task.meta.enrichRecordIds && !offHost) {
          const targets = journal
            .records(run.id)
            .filter((r) =>
              task.meta.enrichRecordIds.includes(r.sourceRecordId),
            );
          const bindings = matchDetailBindings(
            targets,
            parsed.records,
            run.config,
          );
          parsed.enrichments = bindings.enrichments;
          parsed.expansions = bindings.expansions;
          if (bindings.matched !== targets.length)
            parsed.issues.push({
              code: "detail_occurrence_not_matched",
              expected: targets.length,
              matched: bindings.matched,
            });
          parsed.records = [];
        }
        journal.commitPage(run.id, run.token, task, parsed, input.capture);
        onProgress({
          runId: run.id,
          collectionId: run.collection_id,
          pageId: task.id,
          records: parsed.records.length,
          method: parsed.method,
        });
        input = null;
        task = null;
      }
      const state = journal.run(run.id),
        result = evaluate(journal, state, stopReason);
      const status =
        result.quality.status === "failed" && !stopReason
          ? "repair_needed"
          : result.complete
            ? "complete"
            : !result.observedRecords && !result.pendingPages
              ? "repair_needed"
              : "partial";
      const error =
        status === "repair_needed"
          ? {
              code:
                result.quality.status === "failed"
                  ? "source_quality_failed"
                  : "no_event_contract_found",
              message:
                result.quality.status === "failed"
                  ? "Source field quality policy failed; inspect quality.failures and captured evidence"
                  : "No dated event records or unresolved enumeration tasks; inspect source adapter",
            }
          : null;
      journal.finish(
        run.id,
        run.token,
        status,
        result,
        error,
        Date.now() - start,
      );
      const exported = await exportRun(journal, run.id, root).catch((e) => ({
        exportError: e.message,
      }));
      completed.push({
        runId: run.id,
        collectionId: run.collection_id,
        status,
        ...result,
        ...exported,
      });
    } catch (error) {
      if (error instanceof LeaseLost || error.code === "lease_lost") {
        completed.push({ runId: run.id, status: "ownership_lost" });
      } else if (error.code === "worker_stopping") {
        // The worker is stopping, not the source failing: no outcome is
        // recorded against the collection and no repair ticket is opened.
        try {
          const reason = { code: "worker_stopping", message: error.message },
            capture = error.capture ?? input?.capture;
          // A response saved before the stop stays referenced as evidence,
          // although the page is fetched again.
          if (task && capture)
            journal.pageError(
              run.id,
              run.token,
              task.id,
              { ...reason, capture },
              true,
              capture,
            );
          const status = journal.release(
            run.id,
            run.token,
            reason,
            Date.now() - start,
            { requeue: onStop !== "cancel" },
          );
          completed.push({
            runId: run.id,
            collectionId: run.collection_id,
            status: status === "queued" ? "interrupted" : status,
            requeued: status === "queued",
          });
        } catch (fence) {
          if (fence.code === "lease_lost")
            completed.push({ runId: run.id, status: "ownership_lost" });
          else throw fence;
        }
      } else {
        const code =
          error.code ??
          (/Timeout|net::|fetch failed|ECONN/.test(error.message)
            ? "transport_error"
            : "unexpected_error");
        const detail = {
          code,
          message: error.message.slice(0, 1800),
          capture: error.capture ?? input?.capture,
          retryAfterMs: error.retryAfterMs,
        };
        const retry =
          ["rate_limited", "transport_error"].includes(code) &&
          journal.retries(run.id) + 1 < run.options.maxRetries;
        const status = ["request_budget", "runtime_budget"].includes(code)
          ? "partial"
          : [
                "access_blocked",
                "credentials_required",
                "robots_disallowed",
              ].includes(code)
            ? "blocked_access"
            : retry
              ? "retry_wait"
              : "repair_needed";
        try {
          if (task)
            journal.pageError(
              run.id,
              run.token,
              task.id,
              detail,
              retry || ["request_budget", "runtime_budget"].includes(code),
              detail.capture,
            );
          const result = evaluate(journal, journal.run(run.id), code);
          journal.finish(
            run.id,
            run.token,
            status,
            result,
            detail,
            Date.now() - start,
          );
          const exported = await exportRun(journal, run.id, root).catch(
            (e) => ({ exportError: e.message }),
          );
          completed.push({
            runId: run.id,
            collectionId: run.collection_id,
            status,
            error: detail,
            ...result,
            ...exported,
          });
        } catch (fence) {
          if (fence.code === "lease_lost")
            completed.push({ runId: run.id, status: "ownership_lost" });
          else throw fence;
        }
      }
    } finally {
      clearInterval(heartbeat);
      await transport.close().catch(() => {});
    }
    if (runId) break;
  }
  return completed;
}
