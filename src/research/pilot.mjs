import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { journalOverview } from "./local.mjs";
import { Journal } from "../storage/journal.mjs";
import { TERMINAL } from "../storage/postgres.mjs";

const STALE_TICK_MS = 2 * 60 * 60 * 1000;

// A tick is historical evidence. A finished or old tick alone cannot tell us
// whether launchd is loaded today. The due list describes current eligibility.
export async function pilotStatus(root, db, now = Date.now) {
  const directory = join(root, "local-ingestion");
  const pilot = {
    tick: null,
    enabled: null,
    due: null,
    next: null,
    pendingDelivery: null,
    lastDeliveryFailure: null,
    alerts: [],
    warnings: [],
  };
  try {
    const t = JSON.parse(
      await readFile(join(directory, "latest.json"), "utf8"),
    );
    pilot.tick = {
      started: t.started,
      finished: t.finished,
      workerExit: t.workerExit,
      enqueued: t.enqueued ?? null,
      error: t.error ?? null,
      delivery:
        t.delivery?.map(({ delivered, skipped, failed, error }) => ({
          delivered,
          skipped,
          failed,
          error,
        })) ?? null,
    };
  } catch (e) {
    if (e.code !== "ENOENT") pilot.warnings.push("Tick summary unreadable");
  }
  let terminal;
  let journal;
  try {
    journal = new Journal(join(directory, "journal", "journal.sqlite"), now, {
      readOnly: true,
    });
    const enabled = journal.due().filter((s) => s.enabled);
    pilot.enabled = enabled.length;
    pilot.due = enabled.filter((s) => s.action === "enqueue").map((s) => s.id);
    const next = enabled
      .filter((s) => s.action === "waiting")
      .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt))[0];
    if (next) pilot.next = { id: next.id, nextDueAt: next.nextDueAt };
    pilot.sources = enabled.map(
      ({ id, action, nextDueAt, hold, activeRun }) => ({
        id,
        action,
        nextDueAt,
        hold,
        activeRun,
      }),
    );
    terminal = journal.db
      .prepare(
        `SELECT id,updated FROM runs WHERE status IN (${TERMINAL.map(() => "?").join(",")})`,
      )
      .all(...TERMINAL);
  } catch {
    pilot.warnings.push("Pilot journal unavailable");
  } finally {
    journal?.close();
  }
  if (terminal) {
    try {
      // Compare with receipted dev snapshots, including resumed terminal runs.
      // Capture backfill for an already receipted snapshot is a separate step.
      const result = await db().query(
        `SELECT count(*)::int AS pending FROM unnest($1::uuid[],$2::bigint[]) AS j(id,updated)
        WHERE NOT EXISTS(SELECT FROM extraction_runs r WHERE r.id=j.id AND r.journal_updated_at>=to_timestamp(j.updated / 1000.0)
          AND EXISTS (SELECT FROM import_receipts i WHERE i.run_id=r.id))`,
        [terminal.map((r) => r.id), terminal.map((r) => r.updated)],
      );
      pilot.pendingDelivery = result.rows[0].pending;
    } catch {
      pilot.warnings.push("Development receipts unavailable");
    }
    const overview = journalOverview([
      {
        dir: join(directory, "journal"),
        label: "local-ingestion/journal",
        outbox: true,
      },
    ]);
    if (overview.warnings.length)
      pilot.warnings.push("Pilot outbox unavailable");
    const [failure] = overview.failures;
    if (failure)
      pilot.lastDeliveryFailure = {
        at: failure.updated,
        stage: failure.stage,
        code: failure.error,
        run: failure.run_id ?? null,
      };
  }
  for (const source of pilot.sources ?? []) {
    if (source.action === "held") {
      pilot.alerts.push({
        kind: "source_held",
        severity: "error",
        source: source.id,
        code: source.hold?.code ?? "held",
        since: source.hold?.since ?? null,
        message: `${source.id} is held (${source.hold?.code ?? "held"})`,
      });
    }
  }
  const workerFailed =
    pilot.tick &&
    ((pilot.tick.workerExit != null && pilot.tick.workerExit !== 0) ||
      (pilot.tick.workerExit === null && Boolean(pilot.tick.finished)));
  if (workerFailed) {
    pilot.alerts.push({
      kind: "worker_failed",
      severity: "error",
      code:
        pilot.tick.workerExit === null
          ? "unknown_exit"
          : `exit_${pilot.tick.workerExit}`,
      since: pilot.tick.finished ?? pilot.tick.started ?? null,
      message:
        pilot.tick.workerExit === null
          ? "Pilot worker ended without an exit code"
          : `Pilot worker exited with code ${pilot.tick.workerExit}`,
    });
  }
  if (pilot.tick?.error) {
    pilot.alerts.push({
      kind: "tick_failed",
      severity: "error",
      code: pilot.tick.error,
      since: pilot.tick.finished ?? pilot.tick.started ?? null,
      message: `Pilot tick failed (${pilot.tick.error})`,
    });
  }
  if (pilot.lastDeliveryFailure) {
    pilot.alerts.push({
      kind: "delivery_failed",
      severity: "error",
      code: pilot.lastDeliveryFailure.code,
      since: pilot.lastDeliveryFailure.at ?? null,
      message: `Delivery failed at ${pilot.lastDeliveryFailure.stage} (${pilot.lastDeliveryFailure.code})`,
    });
  }
  const finishedMs = pilot.tick?.finished
    ? Date.parse(pilot.tick.finished)
    : Number.NaN;
  if (pilot.enabled > 0 && !Number.isFinite(finishedMs)) {
    pilot.alerts.push({
      kind: "tick_missing",
      severity: "warning",
      since: null,
      message: "No completed pilot tick recorded",
    });
  } else if (
    pilot.enabled > 0 &&
    Number.isFinite(finishedMs) &&
    now() - finishedMs > STALE_TICK_MS
  ) {
    pilot.alerts.push({
      kind: "tick_stale",
      severity: "warning",
      since: pilot.tick.finished,
      message: "Last pilot tick finished more than 2 hours ago",
    });
  }
  return pilot;
}
