import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/storage/journal.mjs";
import { work, optionsFor } from "../src/worker.mjs";
import { registry } from "../src/registry.mjs";
import { snapshotRun } from "../src/storage/postgres.mjs";
import { scheduleState, schedulable } from "../src/scheduling.mjs";

const la = (await registry()).find((c) => c.id === "url-038");
const laHtml = await readFile(
  new URL("fixtures/la-calendar.html", import.meta.url),
  "utf8",
);
const capture = { path: "/saved/example.html", hash: "fixture" };
const HOUR = 3600000,
  INTERVAL = la.intervalHours * HOUR;
const options = (extra = {}, build = "test-build") =>
  optionsFor(la, { asOf: "2026-10-16", ...extra }, build);
function setup(t) {
  let now = 1_800_000_000_000;
  const j = new Journal(":memory:", () => now);
  j.register([la]);
  j.configure(la.id, true);
  t.after(() => j.close());
  return { j, advance: (ms) => (now += ms) };
}
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "events-scheduling-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const page = () => ({ body: laHtml, url: la.url, capture });
const serving = () => ({ fetch: async () => page(), close: async () => {} });
const state = (j) => j.due().find((s) => s.id === la.id);
const openRepairs = (j) => j.repairs().filter((r) => r.status !== "closed");
// One scheduled run taken to completion, leaving a healthy collection.
async function completeScheduled(j, dir) {
  const [job] = j.schedule(options());
  const [result] = await work(j, {
    root: dir,
    build: "test-build",
    transportFactory: serving,
  });
  assert.equal(result.status, "complete");
  return job.runId;
}

test("a stopping worker hands its run back without judging the source", async (t) => {
  const { j, advance } = setup(t),
    dir = await scratch(t);
  await completeScheduled(j, dir);
  advance(INTERVAL + HOUR);
  const [job] = j.schedule(options());
  assert.equal(job.created, true);

  // SIGTERM arrives while the page is in flight.
  const stop = new AbortController();
  const [stopped] = await work(j, {
    root: dir,
    build: "test-build",
    signal: stop.signal,
    transportFactory: () => ({
      fetch: async () => (stop.abort(), page()),
      close: async () => {},
    }),
  });
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.requeued, true);
  const run = j.run(job.runId);
  assert.equal(run.status, "queued");
  assert.equal(run.owner, null);
  assert.deepEqual(
    j.pages(job.runId).map((p) => p.state),
    ["pending"],
  );
  // The response saved before the stop is still referenced as evidence.
  assert.deepEqual(j.pages(job.runId)[0].error, {
    code: "worker_stopping",
    message: "Worker stopping",
    capture,
  });
  assert.equal(
    j.db.prepare("SELECT outcome FROM attempts WHERE run_id=?").get(job.runId)
      .outcome,
    "interrupted",
  );
  // The collection is exactly as the last complete run left it.
  const c = j.collection(la.id);
  assert.equal(c.health, "healthy");
  assert.equal(c.failure_count, 0);
  assert.notEqual(c.last_attempt, job.runId);
  assert.equal(openRepairs(j).length, 0);
  assert.equal(state(j).hold, null);
  assert.equal(state(j).action, "active");

  // The next worker continues the same run in the same schedule slot.
  const [resumed] = await work(j, {
    root: dir,
    build: "test-build",
    transportFactory: serving,
  });
  assert.equal(resumed.runId, job.runId);
  assert.equal(resumed.status, "complete");
  assert.equal(j.run(job.runId).attempt_no, 2);
  advance(INTERVAL + HOUR);
  assert.equal(j.schedule(options())[0].created, true);
});

test("an attended run ends as cancelled on stop and stays resumable", async (t) => {
  const { j } = setup(t),
    dir = await scratch(t);
  await completeScheduled(j, dir);
  const job = j.enqueue(la.id, options());
  const stop = new AbortController();
  const [stopped] = await work(j, {
    root: dir,
    runId: job.runId,
    build: "test-build",
    signal: stop.signal,
    onStop: "cancel",
    transportFactory: () => ({
      fetch: async () => (stop.abort(), page()),
      close: async () => {},
    }),
  });
  assert.equal(stopped.status, "cancelled");
  assert.equal(j.run(job.runId).status, "cancelled");
  assert.equal(j.collection(la.id).health, "healthy");
  assert.equal(openRepairs(j).length, 0);
  // Nothing is left queued to surprise the next command with old options.
  assert.equal(j.claim("next"), null);
  assert.equal(j.resume(job.runId), job.runId);
});

test("a run frozen under an older build restarts fresh instead of failing the source", async (t) => {
  const { j, advance } = setup(t),
    dir = await scratch(t);
  await completeScheduled(j, dir);
  advance(INTERVAL + HOUR);
  const [job] = j.schedule(options());
  const slot = j.run(job.runId).slot;
  assert.ok(slot);

  // A deploy: the worker is stopped, then starts again with changed adapters.
  const stop = new AbortController();
  await work(j, {
    root: dir,
    build: "test-build",
    signal: stop.signal,
    transportFactory: () => ({
      fetch: async () => (stop.abort(), page()),
      close: async () => {},
    }),
  });
  const results = await work(j, {
    root: dir,
    build: "new-build",
    transportFactory: serving,
  });
  assert.deepEqual(
    results.map((r) => r.status),
    ["superseded", "complete"],
  );
  const [old, fresh] = results;
  assert.equal(old.runId, job.runId);
  assert.equal(old.supersededBy, fresh.runId);

  const frozen = j.run(job.runId);
  assert.equal(frozen.status, "cancelled");
  assert.equal(frozen.error.code, "superseded");
  assert.equal(frozen.error.supersededBy, fresh.runId);
  assert.equal(frozen.options.buildId, "test-build");
  assert.equal(frozen.slot, null);
  // The old run's page was never parsed by the new build.
  assert.deepEqual(
    j.pages(job.runId).map((p) => [p.state, p.result]),
    [["pending", null]],
  );
  const restarted = j.run(fresh.runId);
  assert.equal(restarted.options.buildId, "new-build");
  assert.equal(restarted.options.asOf, frozen.options.asOf);
  assert.equal(restarted.slot, slot);
  assert.equal(restarted.requests, 1);

  assert.equal(j.collection(la.id).health, "healthy");
  assert.equal(openRepairs(j).length, 0);
  assert.equal(state(j).hold, null);
  // The superseded run is an ordinary terminal run for delivery.
  assert.equal(snapshotRun(j, job.runId).run.status, "cancelled");
});

test("a named run follows its replacement when the build changed", async (t) => {
  const { j } = setup(t),
    dir = await scratch(t);
  const job = j.enqueue(la.id, options());
  const results = await work(j, {
    root: dir,
    runId: job.runId,
    build: "new-build",
    transportFactory: serving,
  });
  assert.deepEqual(
    results.map((r) => r.status),
    ["superseded", "complete"],
  );
  assert.equal(results[1].runId, results[0].supersededBy);
});

test("interruptions do not use up the transport retry allowance", async (t) => {
  const { j } = setup(t),
    dir = await scratch(t);
  const job = j.enqueue(la.id, options());
  for (let i = 0; i < 3; i++) {
    const r = j.claim("worker", 60000, job.runId);
    j.release(r.id, r.token, { code: "worker_stopping" }, 10);
  }
  assert.equal(j.run(job.runId).attempt_no, 3);
  assert.equal(j.run(job.runId).active_ms, 30);
  const failing = () => ({
    fetch: async () => {
      throw Object.assign(new Error("net::ERR_CONNECTION_RESET"), {
        code: "transport_error",
      });
    },
    close: async () => {},
  });
  const [first] = await work(j, {
    root: dir,
    runId: job.runId,
    build: "test-build",
    transportFactory: failing,
  });
  assert.equal(first.status, "retry_wait");
  assert.equal(j.retries(job.runId), 1);
  // The first real retry still gets the first backoff step.
  assert.equal(j.run(job.runId).not_before - j.clock(), 60000);
});

test("a ticket is settled when its own evidence run completes", (t) => {
  const { j, advance } = setup(t);
  const [job] = j.schedule(options());
  let r = j.claim("worker");
  j.finish(r.id, r.token, "partial", {
    recordCount: 3,
    stopReason: "request_budget",
  });
  assert.equal(state(j).hold.code, "needs_validation");
  assert.deepEqual(
    state(j).hold.repairs.map((x) => x.code),
    ["coverage_unverified"],
  );
  advance(INTERVAL + HOUR);
  assert.equal(j.schedule(options()).length, 0);

  // The operator extends the budget and the same run finishes.
  j.resume(job.runId, { maxPages: 500 });
  r = j.claim("worker");
  j.finish(r.id, r.token, "complete", { recordCount: 9, observedRecords: 9 });
  assert.equal(openRepairs(j).length, 0);
  assert.equal(state(j).hold, null);
  advance(INTERVAL + HOUR);
  assert.equal(j.schedule(options()).length, 1);
});

test("a later complete run does not settle another run's ticket", (t) => {
  const { j } = setup(t);
  j.enqueue(la.id, options());
  let r = j.claim("worker");
  j.finish(
    r.id,
    r.token,
    "repair_needed",
    { recordCount: 0 },
    { code: "contract_changed" },
  );
  j.enqueue(la.id, options());
  r = j.claim("worker");
  j.finish(r.id, r.token, "complete", { recordCount: 5, observedRecords: 5 });
  assert.deepEqual(
    openRepairs(j).map((x) => x.code),
    ["contract_changed"],
  );
  assert.equal(state(j).hold.code, "open_repair");
  assert.equal(state(j).action, "held");
});

test("a source earlier builds held for a worker event is scheduled again", (t) => {
  const { j, advance } = setup(t);
  // What those builds recorded: the run finished against the collection,
  // which wrote a holding health value and opened a ticket.
  const legacy = (status, code) => {
    j.enqueue(la.id, options());
    const r = j.claim("worker");
    j.finish(r.id, r.token, status, { recordCount: 0 }, { code });
  };
  legacy("partial", "worker_stopping");
  assert.equal(j.collection(la.id).health, "needs_validation");
  assert.equal(state(j).hold, null);
  legacy("repair_needed", "adapter_build_changed");
  assert.equal(j.collection(la.id).health, "repair_needed");
  assert.deepEqual(
    openRepairs(j)
      .map((x) => x.code)
      .sort(),
    ["adapter_build_changed", "worker_stopping"],
  );
  const s = state(j);
  assert.deepEqual(
    [s.hold, s.action, s.lastAttempt.code],
    [null, "enqueue", "adapter_build_changed"],
  );
  // The source is scheduled and collected; the old tickets are still there.
  assert.equal(j.schedule(options()).length, 1);
  let r = j.claim("worker");
  j.finish(r.id, r.token, "complete", { recordCount: 5, observedRecords: 5 });
  // Putting such a ticket on probation writes a health value too; closing the
  // ticket must not leave that behind as a hold.
  const stop = openRepairs(j).find((x) => x.code === "worker_stopping");
  j.probation(stop.id, j.claimRepair(stop.id, "engineer").token, "test-build");
  assert.equal(j.collection(la.id).health, "probation");
  assert.equal(j.resolveRepairs("test-build").length, 2);
  assert.equal(openRepairs(j).length, 0);
  assert.equal(state(j).hold, null);
  advance(INTERVAL + HOUR);
  assert.equal(j.schedule(options()).length, 1);

  // Evidence about the source still holds it, whatever else is on record.
  r = j.claim("worker");
  j.finish(
    r.id,
    r.token,
    "blocked_access",
    { recordCount: 0 },
    { code: "access_blocked" },
  );
  advance(INTERVAL + HOUR);
  assert.equal(state(j).hold.code, "blocked_access");
  assert.equal(j.schedule(options()).length, 0);
});

test("a repair that failed its probation is not settled by one resumed run", (t) => {
  const { j } = setup(t);
  j.enqueue(la.id, options());
  let r = j.claim("worker");
  j.finish(r.id, r.token, "partial", { recordCount: 1 });
  const repair = j.repairs()[0],
    claim = j.claimRepair(repair.id, "engineer");
  j.probation(repair.id, claim.token, "test-build");
  // The candidate's first probation run stops short and reopens the ticket.
  const candidate = j.enqueue(la.id, options());
  r = j.claim("worker");
  j.finish(r.id, r.token, "partial", { recordCount: 1 });
  assert.deepEqual(
    [j.repairs()[0].status, j.repairs()[0].run_id],
    ["open", candidate.runId],
  );
  // Resumed to completion it is one complete run, not the two the gate needs.
  j.resume(candidate.runId, { maxPages: 500 });
  r = j.claim("worker");
  j.finish(r.id, r.token, "complete", { recordCount: 9, observedRecords: 9 });
  assert.deepEqual(
    openRepairs(j).map((x) => [x.id, x.status]),
    [[repair.id, "open"]],
  );
  assert.equal(state(j).hold.code, "open_repair");
  assert.deepEqual(j.resolveRepairs("test-build"), []);
});

test("a request the loaded configuration cannot restart leaves the journal consistent", async (t) => {
  const { j } = setup(t),
    dir = await scratch(t);
  const [job] = j.schedule(options());
  const slot = j.run(job.runId).slot;
  const runs = () => j.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n;
  const leases = () =>
    j.db.prepare("SELECT COUNT(*) AS n FROM source_leases").get().n;

  // A journal failure is not a verdict: the run keeps its lease for recovery.
  const enqueue = j._enqueue;
  j._enqueue = () => {
    throw Object.assign(new Error("database is locked"), {
      code: "ERR_SQLITE_ERROR",
    });
  };
  await assert.rejects(
    work(j, { root: dir, build: "new-build", transportFactory: serving }),
    /database is locked/,
  );
  j._enqueue = enqueue;
  assert.deepEqual(
    [j.run(job.runId).status, j.run(job.runId).slot, runs(), leases()],
    ["running", slot, 1, 1],
  );
  assert.equal(openRepairs(j).length, 0);
  j.release(job.runId, j.run(job.runId).token, { code: "test" });

  // The registry no longer seeds this request: nothing of the attempted
  // replacement survives and the frozen run ends with the reason.
  j.register([{ ...la, entrypoints: ["not a url"] }]);
  const [result] = await work(j, {
    root: dir,
    build: "new-build",
    transportFactory: serving,
  });
  assert.deepEqual(
    [result.status, result.error.code],
    ["repair_needed", "restart_failed"],
  );
  const frozen = j.run(job.runId);
  assert.deepEqual(
    [frozen.status, frozen.slot, frozen.options.buildId, runs(), leases()],
    ["repair_needed", slot, "test-build", 1, 0],
  );
  assert.deepEqual(
    openRepairs(j).map((x) => x.code),
    ["restart_failed"],
  );
});

test("due reports why each collection will or will not be collected", (t) => {
  const { j, advance } = setup(t);
  j.configure(la.id, false);
  assert.equal(state(j).action, "disabled");
  j.configure(la.id, true);
  // Never scheduled: due immediately, with no due time recorded yet.
  assert.deepEqual(
    [state(j).action, state(j).nextDueAt, state(j).lastComplete],
    ["enqueue", null, null],
  );
  const [job] = j.schedule(options());
  assert.equal(state(j).action, "active");
  assert.equal(state(j).activeRun.runId, job.runId);
  const r = j.claim("worker");
  j.finish(r.id, r.token, "complete", { recordCount: 5, observedRecords: 5 });
  let s = state(j);
  assert.deepEqual(
    [s.action, s.due, s.intervalsSinceComplete, s.lastComplete.runId],
    ["waiting", false, 0, job.runId],
  );
  assert.equal(Date.parse(s.nextDueAt), j.clock() + INTERVAL);
  // Three intervals without a complete run: the fact a reminder would act on.
  advance(3 * INTERVAL + HOUR);
  s = state(j);
  assert.deepEqual([s.action, s.intervalsSinceComplete], ["enqueue", 3]);
  assert.equal(schedulable(s), true);

  // A ticket holds; the health value names the reason and holds nothing alone.
  const blocked = { ...j.collection(la.id), health: "blocked_access" };
  const held = scheduleState(blocked, {
    now: j.clock(),
    repairs: [{ id: "r1", code: "access_blocked", status: "open" }],
  });
  assert.equal(scheduleState(blocked, { now: j.clock() }).hold, null);
  assert.deepEqual(
    [held.action, held.hold.code, schedulable(held)],
    ["held", "blocked_access", false],
  );
});
