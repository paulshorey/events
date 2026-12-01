// Explicit, bounded foreground validation. Never enables schedules or uses the operational journal.
import {
  cp,
  mkdir,
  writeFile,
  rename,
  realpath,
  readdir,
  readlink,
  rm,
} from "node:fs/promises";
import { parseArgs } from "node:util";
import { resolve, join, dirname, basename, sep, isAbsolute } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    "as-of": { type: "string" },
    ids: { type: "string", default: "url-054,url-039,url-035,url-024,url-080" },
    "max-pages": { type: "string", default: "300" },
    "max-records": { type: "string" },
    "max-runtime-ms": { type: "string", default: "600000" },
    concurrency: { type: "string", default: "3" },
  },
});
const root = resolve(
  values.root ??
    `.artifacts/source-validation/${new Date().toISOString().replaceAll(":", "-")}`,
);
const operationalRoot = resolve(
  fileURLToPath(new URL("../", import.meta.url)),
  ".artifacts/framework",
);
// Resolve missing destinations through their nearest existing ancestor so a
// symlink cannot place a new campaign inside operational storage. Fail closed
// for permissions, invalid path components and other filesystem errors.
async function canonicalDestination(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalDestination(parent), basename(path));
  }
}
const canonicalRoot = await canonicalDestination(root),
  canonicalOperational = await canonicalDestination(operationalRoot);
if (
  canonicalRoot === canonicalOperational ||
  canonicalRoot.startsWith(canonicalOperational + sep)
)
  throw new Error(
    "Use separate validation storage, not the operational journal",
  );
const concurrency = Number(values.concurrency);
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3)
  throw new Error("Use --concurrency 1..3");
const candidateId = randomUUID();
const snapshot = join(root, "candidates", candidateId);
const staging = join(root, `.candidate-${candidateId}.tmp`);
await mkdir(dirname(snapshot), { recursive: true });
await mkdir(staging);
try {
  for (const path of [
    "src",
    "examples",
    "sources/registry.json",
    "package.json",
    "package-lock.json",
  ]) {
    await mkdir(join(staging, path, ".."), { recursive: true });
    await cp(new URL(`../${path}`, import.meta.url), join(staging, path), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  // Archive the actual installed packages before the temporary worktree is removed.
  // Reflinks avoid copying data blocks on filesystems that support them.
  const dependencies = join(staging, "node_modules");
  await cp(
    await realpath(new URL("../node_modules", import.meta.url)),
    dependencies,
    {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    },
  );
  const frozenRoot = (await realpath(dependencies)) + sep;
  for (const entry of await readdir(dependencies, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isSymbolicLink()) continue;
    const link = join(entry.parentPath, entry.name);
    const resolved = isAbsolute(await readlink(link))
      ? null
      : await realpath(link).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
    if (!resolved?.startsWith(frozenRoot))
      throw new Error(`Runtime dependency link cannot be archived: ${link}`);
  }
  await rename(staging, snapshot);
} catch (error) {
  try {
    await rm(staging, { recursive: true, force: true });
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      `Could not archive the candidate or remove ${staging}`,
    );
  }
  throw error;
}
const { Journal, hash } = await import(
  pathToFileURL(join(snapshot, "src/storage/journal.mjs"))
);
const { registry } = await import(
  pathToFileURL(join(snapshot, "src/registry.mjs"))
);
const { buildId, optionsFor, work } = await import(
  pathToFileURL(join(snapshot, "src/worker.mjs"))
);
const build = await buildId(),
  configs = await registry(),
  ids = [...new Set(values.ids.split(","))];
if (ids.some((id) => !configs.some((c) => c.id === id)))
  throw new Error("Unknown source ID");
const selected = configs.filter((c) => ids.includes(c.id));
if (selected.some((c) => !c.quality))
  throw new Error("Acceptance requires a source-specific quality policy");
const sources = selected.map((c) => ({
  id: c.id,
  url: c.url,
  configHash: hash(c),
  options: optionsFor(
    c,
    {
      asOf: values["as-of"],
      maxPages: Number(values["max-pages"]),
      maxRecords:
        values["max-records"] === undefined
          ? undefined
          : Number(values["max-records"]),
      maxRuntimeMs: Number(values["max-runtime-ms"]),
      diagnostics: true,
    },
    build,
  ),
  runs: [],
}));
const j = new Journal(join(root, "journal.sqlite"));
j.register(configs);
const report = {
  startedAt: new Date().toISOString(),
  root,
  snapshot,
  build,
  foregroundOnly: true,
  sources,
};
let persistence = Promise.resolve();
const persist = () =>
  (persistence = persistence.then(async () => {
    const tmp = join(snapshot, "validation.tmp.json");
    await writeFile(tmp, JSON.stringify(report, null, 2) + "\n");
    await rename(tmp, join(snapshot, "validation.json"));
  }));
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const groups = [
  ...Map.groupBy(selected, (c) => c.rateKey ?? c.sourceKey).values(),
];
try {
  await persist();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const group = groups.shift();
        if (!group || controller.signal.aborted) return;
        for (const config of group) {
          const source = report.sources.find((s) => s.id === config.id);
          const repairs = j
            .repairs()
            .filter(
              (r) => r.collection_id === config.id && r.status !== "closed",
            );
          if (
            repairs.some(
              (r) => r.status === "claimed" && r.lease_until > Date.now(),
            )
          ) {
            source.blockedByClaim = true;
            await persist();
            continue;
          }
          for (const repair of repairs) {
            const claim = j.claimRepair(
              repair.id,
              `foreground-validator-${process.pid}`,
            );
            j.probation(repair.id, claim.token, build);
          }
          for (let pass = 1; pass <= 2 && !controller.signal.aborted; pass++) {
            const options = source.options;
            const job = j.enqueue(config.id, options);
            if (!job.created) {
              source.coalescedWithExistingWork = job.runId;
              break;
            }
            const results = await work(j, {
              root,
              runId: job.runId,
              maxJobs: 1,
              build,
              signal: controller.signal,
              // Attended validation: a stop ends the pass instead of queueing it.
              onStop: "cancel",
              onProgress: (e) =>
                console.error(
                  JSON.stringify({ source: config.id, pass, ...e }),
                ),
            });
            const run = j.run(job.runId);
            source.runs.push({
              pass,
              id: run.id,
              status: run.status,
              revision: run.revision,
              options: run.options,
              result: run.result,
              error: run.error,
              exportDirectory: results[0]?.directory ?? null,
              exportError: results[0]?.exportError ?? null,
            });
            await persist();
            // Do not repeat an unchanged failed/partial/blocked candidate just to accumulate attempts.
            if (run.status !== "complete") break;
          }
          source.validated =
            source.runs.length === 2 &&
            source.runs.every(
              (r) =>
                r.status === "complete" &&
                r.options.buildId === build &&
                r.result.quality?.status === "passed",
            );
          await persist();
          if (source.runs.at(-1)?.status === "retry_wait") {
            for (const deferred of group.slice(group.indexOf(config) + 1))
              report.sources.find(
                (s) => s.id === deferred.id,
              ).deferredForPublisher = config.id;
            break;
          }
        }
      }
    }),
  );
  report.closedRepairs = j.resolveRepairs(build);
  report.finishedAt = new Date().toISOString();
  report.validated = report.sources.filter((s) => s.validated).map((s) => s.id);
  await persist();
  console.log(
    JSON.stringify(
      {
        report: join(snapshot, "validation.json"),
        build,
        validated: report.validated,
        sources: report.sources.map((s) => ({
          id: s.id,
          validated: !!s.validated,
          runs: s.runs.map((r) => ({
            id: r.id,
            status: r.status,
            records: r.result?.recordCount,
            error: r.error,
          })),
        })),
      },
      null,
      2,
    ),
  );
  if (report.validated.length !== selected.length) process.exitCode = 2;
} finally {
  j.close();
}
