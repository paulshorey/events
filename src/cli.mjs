import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Journal } from "./storage/journal.mjs";
import { registry } from "./registry.mjs";
import { optionsFor, buildId, work, exportRun } from "./worker.mjs";
import {
  inspectSource,
  replayPage,
  replayRun,
  compareRecords,
  writeBundle,
  replayBundle,
} from "./diagnostics.mjs";
import {
  readTulaneRun,
  compareTulaneCoverage,
} from "./research/tulane-coverage.mjs";
import { randomUUID } from "node:crypto";

const projectRoot = resolve(new URL("../", import.meta.url).pathname);
const flags = {
  "--max-pages": "maxPages",
  "--max-records": "maxRecords",
  "--max-runtime-ms": "maxRuntimeMs",
  "--max-retries": "maxRetries",
  "--per-page": "perPage",
  "--as-of": "asOf",
  "--transport": "transport",
  "--max-jobs": "maxJobs",
  "--concurrency": "concurrency",
  "--group": "group",
  "--root": "root",
  "--other-root": "otherRoot",
  "--wavesync-rss": "waveSyncRss",
  "--owner": "owner",
  "--token": "token",
  "--accept-count-change": "acceptCountChange",
  "--probe": "probe",
  "--all": "all",
  "--primary": "primary",
  "--json": "json",
  "--config-mode": "configMode",
  "--out": "out",
  "--diagnostics": "diagnostics",
  "--ignore-robots": "ignoreRobots",
};
const booleans = new Set([
  "probe",
  "all",
  "primary",
  "json",
  "diagnostics",
  "ignoreRobots",
]);
const numbers = new Set([
  "maxPages",
  "maxRecords",
  "maxRuntimeMs",
  "maxRetries",
  "perPage",
  "maxJobs",
  "concurrency",
]);
function args(argv) {
  const opts = {},
    positionals = [];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) {
      positionals.push(argv[i]);
      continue;
    }
    const key = flags[argv[i]];
    if (!key) throw new Error(`Unknown flag ${argv[i]}`);
    if (booleans.has(key)) opts[key] = true;
    else {
      if (!argv[i + 1] || argv[i + 1].startsWith("--"))
        throw new Error(`Missing value for ${argv[i]}`);
      opts[key] = numbers.has(key) ? Number(argv[++i]) : argv[++i];
    }
  }
  for (const key of numbers)
    if (
      opts[key] != null &&
      (!Number.isSafeInteger(opts[key]) || opts[key] < 1)
    )
      throw new Error(`Invalid ${key}`);
  if ((opts.concurrency ?? 1) > 4)
    throw new Error("Use at most four local workers");
  return { opts, positionals };
}
const print = (value) => console.log(JSON.stringify(value, null, 2));
function outcomeExit(results, probe = false) {
  if (
    results.some((r) =>
      ["repair_needed", "blocked_access", "ownership_lost"].includes(r.status),
    )
  )
    process.exitCode = 1;
  // 75: nothing failed and the work is still queued (a transport retry, or a
  // run handed back by a stopping worker).
  else if (
    results.some((r) => ["retry_wait", "interrupted"].includes(r.status))
  )
    process.exitCode = 75;
  else if (results.some((r) => r.status === "cancelled")) process.exitCode = 2;
  else if (!probe && results.some((r) => r.status === "partial"))
    process.exitCode = 2;
}
const compactRun = (r) => ({
  runId: r.id,
  collectionId: r.collection_id,
  status: r.status,
  attempts: r.attempt_no,
  requests: r.requests,
  notBefore: r.not_before,
  result: r.result,
  error: r.error,
});
export async function main(argv) {
  const { opts, positionals } = args(argv),
    [command = "help", id, extra] = positionals;
  const root = resolve(
    opts.root ?? resolve(projectRoot, ".artifacts/framework"),
  );
  if (command === "replay-bundle") {
    if (!id) throw new Error("Use replay-bundle DIRECTORY");
    const report = JSON.parse(
      await readFile(resolve(id, "report.json"), "utf8"),
    );
    const configs = await registry();
    if (opts.configMode && !["current", "frozen"].includes(opts.configMode))
      throw new Error("Use --config-mode current|frozen");
    const result = await replayBundle(
      resolve(id),
      opts.configMode === "frozen"
        ? report.run.config
        : configs.find((c) => c.id === report.run.collection_id),
    );
    print({
      candidateBuild: await buildId(),
      configuration: opts.configMode ?? "current",
      ...result,
    });
    if (!result.replayComplete) process.exitCode = 1;
    return;
  }
  const readOnly = [
    "inspect",
    "replay",
    "compare",
    "compare-tulane",
    "bundle",
  ].includes(command);
  const journal = new Journal(resolve(root, "journal.sqlite"), Date.now, {
    readOnly,
  });
  try {
    const configs = await registry();
    if (!readOnly) journal.register(configs);
    if (opts.configMode && !["current", "frozen"].includes(opts.configMode))
      throw new Error("Use --config-mode current|frozen");
    const replayConfig = (runId) => {
      const run = journal.run(runId);
      if (!run) throw new Error("Unknown run");
      return opts.configMode === "frozen"
        ? run.config
        : configs.find((c) => c.id === run.collection_id);
    };
    const build = await buildId();
    const choose = () =>
      configs.filter(
        (c) =>
          (!opts.primary || c.origin === "primary-list") &&
          (!opts.group || c.group === opts.group),
      );
    const enqueue = (c) => journal.enqueue(c.id, optionsFor(c, opts, build));
    const progress = (event) =>
      console.error(JSON.stringify({ progress: event }));
    const workers = async (runId = null, onStop = "requeue") => {
      const controller = new AbortController(),
        stop = () => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        return (
          await Promise.all(
            Array.from({ length: runId ? 1 : (opts.concurrency ?? 1) }, () =>
              work(journal, {
                root,
                runId,
                maxJobs: opts.maxJobs ?? 1,
                build,
                onProgress: progress,
                signal: controller.signal,
                onStop,
              }),
            ),
          )
        ).flat();
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
      }
    };
    switch (command) {
      case "init":
        print({
          collections: configs.length,
          journal: resolve(root, "journal.sqlite"),
          enabled: journal.list().filter((c) => c.enabled).length,
        });
        break;
      case "list":
        print(
          journal
            .list()
            .filter((c) => choose().some((s) => s.id === c.id))
            .map((c) => ({
              id: c.id,
              group: c.config.group,
              url: c.config.url,
              adapter: c.config.adapter,
              enabled: !!c.enabled,
              health: c.health,
              lastAttempt: c.last_attempt,
              lastComplete: c.last_complete,
            })),
        );
        break;
      case "run": {
        const c = configs.find((c) => c.id === id);
        if (!c) throw new Error("Use run url-NNN");
        const job = enqueue(c);
        // Attended: Ctrl-C ends this run (resumable) instead of leaving it
        // queued for the next worker with these options.
        const results = await workers(job.runId, "cancel");
        // A queued run frozen under an older build is superseded by a fresh one.
        const finalId =
          results.findLast((r) => r.supersededBy)?.supersededBy ?? job.runId;
        print({
          job,
          results,
          run: compactRun(journal.run(finalId)),
        });
        outcomeExit(results, opts.probe);
        break;
      }
      case "queue": {
        if (!id && !opts.all && !opts.primary && !opts.group)
          throw new Error("Specify a collection, --all, --primary, or --group");
        const selected = id ? configs.filter((c) => c.id === id) : choose();
        if (!selected.length) throw new Error("No matching collections");
        print(selected.map((c) => ({ collectionId: c.id, ...enqueue(c) })));
        break;
      }
      case "work": {
        if (id && !journal.run(id)) throw new Error("Unknown run");
        const results = await workers(id ?? null);
        print(results);
        outcomeExit(results, opts.probe);
        break;
      }
      case "schedule":
      case "tick": {
        journal.recover();
        const jobs = journal.schedule((c) => optionsFor(c, opts, build));
        print({
          enqueued: jobs,
          ...(command === "tick" ? { results: await workers() } : {}),
        });
        break;
      }
      case "due": {
        const states = journal
          .due()
          // A collection asked for by name is shown even while disabled.
          .filter((s) => (id ? s.id === id : opts.all || s.enabled));
        print({
          at: new Date().toISOString(),
          counts: states.reduce(
            (a, s) => ((a[s.action] = (a[s.action] ?? 0) + 1), a),
            {},
          ),
          collections: states,
        });
        break;
      }
      case "enable":
      case "disable": {
        if (!id) throw new Error("Specify one collection");
        journal.configure(id, command === "enable");
        print({ id, enabled: command === "enable" });
        break;
      }
      case "recover":
        print({ recovered: journal.recover() });
        break;
      case "resume": {
        const r = journal.run(id);
        if (!r) throw new Error("Unknown run");
        if (r.options.buildId !== build)
          throw new Error(
            "Code changed: use a fresh run, preserving the old checkpoints as evidence",
          );
        const allowed = {};
        for (const k of [
          "maxPages",
          "maxRecords",
          "maxRuntimeMs",
          "maxRetries",
          "acceptCountChange",
        ])
          if (opts[k] != null) allowed[k] = opts[k];
        print({ resumed: journal.resume(id, allowed) });
        break;
      }
      case "cancel":
        journal.cancel(id);
        print({ cancelled: id });
        break;
      case "show": {
        const r = journal.run(id);
        if (!r) throw new Error("Unknown run");
        print({
          ...r,
          pages: journal.pages(id),
          attempts: journal.db
            .prepare("SELECT * FROM attempts WHERE run_id=? ORDER BY number")
            .all(id),
        });
        break;
      }
      case "export":
        print(await exportRun(journal, id, root));
        break;
      case "status": {
        const runs = journal.db
          .prepare("SELECT id FROM runs ORDER BY created DESC")
          .all()
          .map((r) => journal.run(r.id));
        print({
          collections: configs.length,
          enabled: journal.list().filter((c) => c.enabled).length,
          states: runs.reduce(
            (a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a),
            {},
          ),
          repairs: journal
            .repairs()
            .reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}),
          recent: runs.slice(0, 12).map(compactRun),
        });
        break;
      }
      case "repairs": {
        if (!id || id === "list") print(journal.repairs());
        else if (id === "claim")
          print(
            journal.claimRepair(extra, opts.owner ?? `engineer-${process.pid}`),
          );
        else if (id === "probation") {
          if (!opts.token) throw new Error("Use --token from the repair claim");
          print(journal.probation(extra, opts.token, build));
        } else if (id === "resolve")
          print({ closed: journal.resolveRepairs(build) });
        else
          throw new Error(
            "Use repairs list|claim ID|probation ID --token TOKEN|resolve",
          );
        break;
      }
      case "inspect":
        print(
          inspectSource(
            journal,
            id,
            configs.find((c) => c.id === id),
          ),
        );
        break;
      case "replay": {
        const value = extra
          ? await replayPage(journal, id, extra, replayConfig(id))
          : await replayRun(journal, id, replayConfig(id));
        print({
          candidateBuild: build,
          configuration: opts.configMode ?? "current",
          ...value,
        });
        if (value.replayComplete === false) process.exitCode = 1;
        break;
      }
      case "compare-tulane": {
        const first = readTulaneRun(journal, id);
        if (opts.otherRoot && !extra)
          throw new Error("--other-root requires a second run ID");
        const other = opts.otherRoot
          ? new Journal(resolve(opts.otherRoot, "journal.sqlite"), Date.now, {
              readOnly: true,
            })
          : null;
        try {
          const second = extra ? readTulaneRun(other ?? journal, extra) : null;
          const rss = opts.waveSyncRss
            ? await readFile(opts.waveSyncRss)
            : null;
          print(compareTulaneCoverage(first, second, rss));
        } finally {
          other?.close();
        }
        break;
      }
      case "compare": {
        const candidate = await replayRun(journal, id, replayConfig(id));
        print({
          runId: id,
          candidateBuild: build,
          configuration: opts.configMode ?? "current",
          evidenceOnly: true,
          replayComplete: candidate.replayComplete,
          errors: candidate.errors,
          pages: candidate.pages,
          quality: candidate.quality,
          comparison: compareRecords(journal.records(id), candidate.records),
        });
        if (!candidate.replayComplete) process.exitCode = 1;
        break;
      }
      case "bundle": {
        const result = await writeBundle(
          journal,
          id,
          replayConfig(id),
          resolve(
            opts.out ?? resolve(root, "diagnostics", `${id}-${randomUUID()}`),
          ),
        );
        print(result);
        if (!result.replayComplete) process.exitCode = 1;
        break;
      }
      case "report": {
        const rows = journal.list().map((c) => {
          const r = c.last_attempt ? journal.run(c.last_attempt) : null;
          return {
            id: c.id,
            group: c.config.group,
            url: c.config.url,
            script: c.config.script,
            adapter: c.config.adapter,
            coverage: c.config.coverage,
            enabled: !!c.enabled,
            latest: r
              ? {
                  runId: r.id,
                  status: r.status,
                  records: r.result?.recordCount ?? 0,
                  pages: r.result?.pagesDone ?? 0,
                  requests: r.requests,
                  stopReason: r.result?.stopReason,
                  error: r.error?.code,
                  build: r.options.buildId,
                }
              : null,
            lastComplete: c.last_complete,
            repairs: journal
              .repairs()
              .filter((r) => r.collection_id === c.id && r.status !== "closed")
              .map((r) => ({ id: r.id, code: r.code, status: r.status })),
          };
        });
        const output = resolve(
          projectRoot,
          "_working/framework_source_results.json",
        );
        await mkdir(resolve(projectRoot, "_working"), { recursive: true });
        await writeFile(
          output,
          JSON.stringify(
            { generatedAt: new Date().toISOString(), build, rows },
            null,
            2,
          ) + "\n",
        );
        await writeFile(
          resolve(projectRoot, "_working/framework_source_results.md"),
          `# Per-URL scraper results\n\nGenerated ${new Date().toISOString()}. A partial result is not complete enumeration. Blank entries have not been run in this journal. All schedules are opt-in.\n\n| ID | Group | Source | Adapter | Latest state | Events | Reason |\n| --- | --- | --- | --- | --- | ---: | --- |\n` +
            rows
              .map(
                (r) =>
                  `| ${r.id} | ${r.group} | [URL](${r.url}) | ${r.adapter} | ${r.latest?.status ?? "not run"} | ${r.latest?.records ?? 0} | ${r.latest?.error ?? r.latest?.stopReason ?? ""} |`,
              )
              .join("\n") +
            "\n",
        );
        print({
          output,
          collections: rows.length,
          counts: rows.reduce(
            (a, r) => (
              (a[r.latest?.status ?? "not_run"] =
                (a[r.latest?.status ?? "not_run"] ?? 0) + 1),
              a
            ),
            {},
          ),
        });
        break;
      }
      case "help":
        print({
          commands: [
            "init",
            "list [--group NAME]",
            "run url-NNN [--probe] [--max-pages N] [--transport browser|api]",
            "queue url-NNN|--all|--primary|--group NAME",
            "work [RUN_ID] --max-jobs N --concurrency 1..4",
            "schedule",
            "tick --max-jobs N",
            "due [url-NNN] [--all]",
            "enable|disable url-NNN",
            "recover",
            "resume RUN_ID --max-pages N",
            "cancel RUN_ID",
            "show RUN_ID",
            "export RUN_ID",
            "repairs list|claim ID|probation ID --token TOKEN|resolve",
            "inspect url-NNN",
            "replay RUN_ID [PAGE_ID] [--config-mode current|frozen]",
            "compare RUN_ID [--config-mode current|frozen]",
            "compare-tulane RUN_ID [OTHER_RUN_ID --other-root PATH] [--wavesync-rss FILE]",
            "bundle RUN_ID [--out DIRECTORY]",
            "replay-bundle DIRECTORY [--config-mode current|frozen]",
            "report",
          ],
          notes: [
            "No model calls, external database, background service, or Codex task is started by init.",
            "Global options: --root PATH, --as-of YYYY-MM-DD, --max-runtime-ms N, --max-records N.",
            "max-jobs is per worker. Full enumeration uses pagination contracts; probes always remain partial.",
          ],
        });
        break;
      default:
        throw new Error(`Unknown command ${command}`);
    }
  } finally {
    journal.close();
  }
}
export async function scraperMain(id, argv) {
  try {
    await main(["run", id, ...argv]);
  } catch (e) {
    console.error(e.stack);
    process.exitCode = 1;
  }
}
