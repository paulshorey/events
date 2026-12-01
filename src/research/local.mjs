import { DatabaseSync } from "node:sqlite";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DEV_TARGET, badInput } from "./data.mjs";

const skip = new Set([
  "runs",
  "exports",
  "captures",
  "backups",
  "node_modules",
  ".git",
  "reports",
]);
async function journals(root) {
  const found = [];
  async function visit(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code === "ENOENT") return;
      throw e;
    }
    if (entries.some((e) => e.name === "journal.sqlite" && e.isFile())) {
      const label = relative(root, dir);
      found.push({
        dir,
        label,
        key: createHash("sha256").update(label).digest("hex").slice(0, 24),
        outbox: entries.some((e) => e.name === "delivery.sqlite" && e.isFile()),
      });
    }
    for (const entry of entries)
      if (entry.isDirectory() && !skip.has(entry.name))
        await visit(join(dir, entry.name));
  }
  await visit(root);
  return found;
}
function readDb(path, callback) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    return callback(db);
  } finally {
    db.close();
  }
}
const reportKey = /^\d{4}-\d\d-\d\dT\d{6}Z-[0-9a-f]{8}$/;
const safeCode = (message) =>
  /^[A-Za-z0-9_]{2,40}:/.exec(message ?? "")?.[0].slice(0, -1) ||
  "delivery_failed";
async function reportList(reports) {
  try {
    return (await readdir(reports, { withFileTypes: true }))
      .filter(
        (e) =>
          e.isFile() &&
          e.name.endsWith(".json") &&
          reportKey.test(e.name.slice(0, -5)),
      )
      .map((e) => e.name.slice(0, -5))
      .sort()
      .reverse();
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}
// Older saved comparisons counted location.basis-only edits as event changes.
function upgradePreviewComparison(comparison) {
  if (
    comparison?.state !== "compared" ||
    Array.isArray(comparison.provenance_only)
  )
    return;
  const changed = [],
    provenanceOnly = [];
  for (const row of comparison.changed) {
    const fields = row.fields ?? {};
    const { before, after } = fields.location ?? {};
    if (
      before &&
      after &&
      typeof before === "object" &&
      typeof after === "object" &&
      !Array.isArray(before) &&
      !Array.isArray(after)
    ) {
      const { basis: prior, ...previousPlace } = before;
      const { basis: next, ...currentPlace } = after;
      if (isDeepStrictEqual(previousPlace, currentPlace)) {
        delete fields.location;
        fields["location.basis"] = {
          before: prior ?? null,
          after: next ?? null,
        };
      }
    }
    const target =
      Object.keys(fields).length === 1 && fields["location.basis"]
        ? provenanceOnly
        : changed;
    target.push(row);
  }
  comparison.changed = changed;
  comparison.provenance_only = provenanceOnly;
  comparison.unchanged += provenanceOnly.length;
}

async function readReport(reports, files, key) {
  if (!reportKey.test(key)) throw badInput();
  if (!files.includes(key))
    throw Object.assign(new Error("Report not found"), { status: 404 });
  const { started_at, dev_error, sources } = JSON.parse(
    await readFile(join(reports, key + ".json"), "utf8"),
  );
  for (const source of sources) {
    upgradePreviewComparison(source.previous);
    upgradePreviewComparison(source.development);
  }
  return {
    started_at,
    dev_error,
    sources,
    journal: createHash("sha256")
      .update("manual-refresh/journal")
      .digest("hex")
      .slice(0, 24),
  };
}
export function journalOverview(roots) {
  const failures = [],
    warnings = [];
  for (const j of roots.filter((j) => j.outbox)) {
    try {
      readDb(join(j.dir, "delivery.sqlite"), (db) => {
        if (
          db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE name='delivery_preflight'",
            )
            .get()
        ) {
          for (const r of db
            .prepare(
              "SELECT error,failed_at AS updated FROM delivery_preflight WHERE target=? AND recovered_at IS NULL",
            )
            .all(DEV_TARGET))
            failures.push({
              ...r,
              journal: j.label,
              stage: "Database preflight",
            });
        }
        for (const r of db
          .prepare(
            `SELECT run_id,attempts,updated,last_error,counts FROM deliveries
              WHERE target=? AND last_error IS NOT NULL AND json_extract(counts,'$.resolution') IS NULL`,
          )
          .all(DEV_TARGET))
          failures.push({
            run_id: r.run_id,
            attempts: r.attempts,
            updated: r.updated,
            error: safeCode(r.last_error),
            detail: JSON.parse(r.counts ?? "null")?.failure,
            journal: j.label,
            key: j.key,
            stage: "Run delivery",
          });
      });
    } catch {
      warnings.push(j.label);
    }
  }
  return {
    failures: failures.sort((a, b) => b.updated - a.updated),
    warnings,
    journals: roots
      .map(({ label, key }) => ({ label, key }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}
function journalData(roots, key, runId, params) {
  const j = roots.find((j) => j.key === key);
  if (!j) throw Object.assign(new Error("Journal not found"), { status: 404 });
  const offset = Number(params.get("offset") || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw badInput();
  return readDb(join(j.dir, "journal.sqlite"), (db) => {
    if (!runId) {
      const rows = db
        .prepare(
          `SELECT id,collection_id,status,updated,json_extract(error,'$.code') AS code,
        json_extract(result,'$.stopReason') AS reason FROM runs ORDER BY updated DESC,id DESC LIMIT 41 OFFSET ?`,
        )
        .all(offset);
      return { rows: rows.slice(0, 40), more: rows.length > 40 };
    }
    const run = db
      .prepare(
        `SELECT id,collection_id,status,revision AS config_revision,
      json_extract(error,'$.code') AS code,json_extract(error,'$.message') AS message, json_extract(error,'$.capture.hash') AS capture_hash,json_extract(options,'$.buildId') AS build_id,requests,
      json_extract(result,'$.stopReason') AS reason,json_extract(result,'$.observedRecords') AS observations,
      (SELECT count(*) FROM observations WHERE run_id=r.id) AS saved_listings,
      json_extract(result,'$.recordAccounting') AS record_accounting,json_extract(result,'$.scope') AS scope,json_extract(result,'$.observedSourceItems') AS distinct_items,
      (SELECT value FROM json_each(r.result,'$.issues') WHERE json_extract(value,'$.code')='duplicate_source_item_identity' LIMIT 1) AS duplicate_issue,
      json_extract(result,'$.quality.metrics') AS quality_metrics,json_extract(result,'$.quality.failures') AS quality_failures,json_extract(result,'$.enumeration') AS enumeration,
      json_extract(result,'$.expectedTotal') AS expected_total,json_extract(result,'$.pagesDone') AS pages_done,
      json_extract(result,'$.pendingPages') AS pages_pending,json_extract(result,'$.failedPages') AS pages_failed,
      json_extract(result,'$.quality.status') AS quality,updated AS journal_updated_at,created AS created_at FROM runs r WHERE id=?`,
      )
      .get(runId);
    if (!run) throw Object.assign(new Error("Run not found"), { status: 404 });
    for (const key of [
      "record_accounting",
      "duplicate_issue",
      "quality_metrics",
      "quality_failures",
      "enumeration",
      "scope",
    ])
      run[key] = run[key] ? JSON.parse(run[key]) : null;
    run.journal = ".artifacts/" + j.label;
    const attempts = db
      .prepare(
        "SELECT number,started AS started_at,finished AS finished_at,outcome FROM attempts WHERE run_id=? ORDER BY number DESC LIMIT 30",
      )
      .all(runId);
    const rows = db
      .prepare(
        `SELECT id AS page_id,url,kind,state,tries,content_hash,
      json_extract(error,'$.code') AS code,json_extract(error,'$.message') AS message,
      json_extract(result,'$.excluded') AS exclusions,json_extract(result,'$.issues') AS issues,json_extract(result,'$.rejected') AS rejected,
      json_extract(error,'$.capture.hash') AS error_capture_hash FROM pages WHERE run_id=? AND
      (state='failed' OR error IS NOT NULL OR
        (json_type(result,'$.excluded') IN ('array','object') AND EXISTS (SELECT 1 FROM json_each(result,'$.excluded')))
        OR coalesce(json_extract(result,'$.issues'),'[]')<>'[]' OR coalesce(json_extract(result,'$.rejected'),0)>0)
      ORDER BY (state='failed') DESC,id LIMIT 41 OFFSET ?`,
      )
      .all(runId, offset);
    return {
      run,
      attempts,
      pages: {
        rows: rows.slice(0, 40).map((r) => ({
          ...r,
          issues: JSON.parse(r.issues || "[]"),
          exclusions: JSON.parse(r.exclusions || "null"),
        })),
        more: rows.length > 40,
      },
    };
  });
}

function partialReadError(error, message) {
  if (!error.status) console.error(message, error.code ?? error.name);
  return {
    status: error.status ?? 503,
    message: error.status ? error.message : message,
  };
}

export async function localPage(root, view, params) {
  if (view === "previews" || view === "preview") {
    const dir = join(root, "manual-refresh", "reports");
    const reports = await reportList(dir);
    const selected =
      (view === "preview" ? params.get("report") : reports[0]) ?? null;
    const page = { reports, selected, report: null };
    if (selected) {
      try {
        const report = await readReport(dir, reports, selected);
        if (!Array.isArray(report.sources))
          throw new Error("Invalid report data");
        page.report = report;
      } catch (error) {
        page.sectionError = partialReadError(
          error,
          "Saved preview unavailable",
        );
      }
    }
    return page;
  }
  const roots = await journals(root);
  const key = params.get("journal");
  if (view === "local-run")
    return journalData(roots, key, params.get("run"), params);
  const overview = journalOverview(roots);
  if (view === "journal") {
    overview.selected = key;
    try {
      overview.runs = journalData(roots, key, null, params);
    } catch (error) {
      overview.sectionError = partialReadError(
        error,
        "Journal runs unavailable",
      );
    }
  }
  return overview;
}

// Existing resource endpoints retain their individual response shapes.
export async function localResearch(root, route, params) {
  if (route === "previews" || route.startsWith("previews/")) {
    const dir = join(root, "manual-refresh", "reports");
    const reports = await reportList(dir);
    return route === "previews"
      ? reports
      : readReport(dir, reports, route.slice(9));
  }
  const roots = await journals(root);
  if (route === "local") return journalOverview(roots);
  const [, key, runId] = route.split("/");
  return journalData(roots, key, runId, params);
}
