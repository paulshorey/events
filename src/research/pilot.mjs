import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Journal } from "../storage/journal.mjs";
import { TERMINAL } from "../storage/postgres.mjs";
import { DEV_TARGET } from "./data.mjs";

// A tick is historical evidence. A finished or old tick alone cannot tell us
// whether launchd is loaded today. The due list describes current eligibility.
export async function pilotStatus(root, db) {
  const directory = join(root, "local-ingestion");
  const pilot = {
    tick: null,
    enabled: null,
    due: null,
    next: null,
    pendingDelivery: null,
    lastDeliveryFailure: null,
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
    journal = new Journal(
      join(directory, "journal", "journal.sqlite"),
      Date.now,
      { readOnly: true },
    );
    const enabled = journal.due().filter((s) => s.enabled);
    pilot.enabled = enabled.length;
    pilot.due = enabled.filter((s) => s.action === "enqueue").map((s) => s.id);
    pilot.next =
      enabled
        .filter((s) => s.action === "waiting")
        .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt))
        .map(({ id, nextDueAt }) => ({ id, nextDueAt }))
        .slice(0, 1)[0] ?? null;
    pilot.sources = enabled.map(({ id, action, nextDueAt }) => ({
      id,
      action,
      nextDueAt,
    }));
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
    let outbox;
    try {
      outbox = new DatabaseSync(join(directory, "journal", "delivery.sqlite"), {
        readOnly: true,
      });
      const failures = outbox
        .prepare(
          "SELECT run_id,updated,last_error FROM deliveries WHERE target=? AND last_error IS NOT NULL ORDER BY updated DESC LIMIT 1",
        )
        .get(DEV_TARGET);
      const preflight = outbox
        .prepare("SELECT 1 FROM sqlite_master WHERE name='delivery_preflight'")
        .get()
        ? outbox
            .prepare(
              "SELECT failed_at AS updated,error FROM delivery_preflight WHERE target=? ORDER BY failed_at DESC LIMIT 1",
            )
            .get(DEV_TARGET)
        : null;
      if (preflight && (!failures || preflight.updated >= failures.updated))
        pilot.lastDeliveryFailure = {
          at: preflight.updated,
          stage: "preflight",
          code: preflight.error,
        };
      else if (failures)
        pilot.lastDeliveryFailure = {
          at: failures.updated,
          stage: "run",
          run: failures.run_id,
          code:
            /^[a-z0-9_]+(?=:)/i.exec(failures.last_error)?.[0] ??
            "delivery_failed",
        };
    } catch {
      pilot.warnings.push("Pilot outbox unavailable");
    } finally {
      outbox?.close();
    }
  }
  return pilot;
}
