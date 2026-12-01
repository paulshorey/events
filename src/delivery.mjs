import { resolve, relative, join } from "node:path";
import { existsSync } from "node:fs";
import { Journal } from "./storage/journal.mjs";
import { Outbox, targetId } from "./storage/outbox.mjs";
import {
  TERMINAL,
  connect,
  migrate,
  snapshotRun,
  deliverSnapshot,
  backfillEvidence,
  originFor,
} from "./storage/postgres.mjs";

const PROJECT = resolve(new URL("..", import.meta.url).pathname);

// Deliver every terminal run in the given journal roots that the target has no
// receipt for. Collection never waits on this: a database outage leaves the
// journal untouched and the run pending in the outbox for a later retry.
export async function deliver({
  url,
  roots,
  runIds = null,
  dryRun = false,
  evidence = true,
  applyMigrations = false,
  log = () => {},
}) {
  const target = targetId(url),
    report = { target, migrations: null, journals: [] };
  let client = null,
    receipts = null;
  const db = async () => {
    if (!client) {
      client = await connect(url);
      if (applyMigrations && !dryRun) report.migrations = await migrate(client);
    }
    return client;
  };
  try {
    // The database's receipts are authoritative: after a restore or
    // recreation at the same address, runs whose receipts are gone are
    // delivered again even though the local outbox recorded them.
    let lacking;
    try {
      receipts = await remoteReceipts(await db());
      lacking = evidence ? await evidenceLackingContent(await db()) : new Set();
    } catch (error) {
      if (!dryRun) {
        // Connection strings and server error details may contain credentials.
        const code = /^[A-Z0-9_]{2,30}$/.test(error.code)
          ? error.code
          : "unavailable";
        for (const root of roots) {
          if (!existsSync(join(root, "journal.sqlite"))) continue;
          let outbox;
          try {
            outbox = new Outbox(join(root, "delivery.sqlite"));
            outbox.preflight(
              target,
              `Database delivery preflight failed (${code})`,
            );
          } catch {
            report.journals.push({
              journal: relative(PROJECT, root) || root,
              error: "could not record database preflight in the outbox",
              runs: [],
            });
          } finally {
            outbox?.close();
          }
        }
      }
      throw error;
    }
    for (const root of roots) {
      const path = join(root, "journal.sqlite"),
        label = relative(PROJECT, root) || root,
        entry = {
          journal: label,
          delivered: 0,
          duplicates: 0,
          skipped: 0,
          failed: 0,
          runs: [],
        };
      report.journals.push(entry);
      if (!existsSync(path)) {
        entry.error = "journal not found";
        continue;
      }
      let journal, outbox;
      try {
        journal = new Journal(path, Date.now, { readOnly: true });
        // A dry run reads only: no outbox file is created or written.
        outbox = dryRun
          ? { delivered: () => null, record: () => {}, close: () => {} }
          : new Outbox(join(root, "delivery.sqlite"));
        if (!dryRun) outbox.preflight(target, null);
        const rows = journal.db
          .prepare(
            `SELECT id,status FROM runs WHERE status IN (${TERMINAL.map(() => "?").join(",")}) ORDER BY created`,
          )
          .all(...TERMINAL)
          .filter((r) => !runIds || runIds.includes(r.id));
        for (const { id } of rows) {
          let snap;
          try {
            snap = snapshotRun(journal, id);
          } catch (e) {
            if (e.code !== "not_terminal") throw e;
            entry.notTerminal = (entry.notTerminal ?? 0) + 1; // resumed meanwhile
            continue;
          }
          const base = {
            runId: id,
            collection: snap.run.collection_id,
            status: snap.run.status,
            counts: snap.counts,
          };
          const remote = receipts.get(`${id}:${snap.digest}`);
          if (remote != null) {
            if (!outbox.delivered(target, id, snap.digest))
              outbox.record(target, id, snap.digest, {
                receiptId: remote,
                counts: snap.counts,
              });
            entry.skipped++;
            if (lacking.size && !dryRun) {
              const filled = await backfillEvidence(await db(), snap, lacking);
              if (filled)
                entry.evidenceBackfilled =
                  (entry.evidenceBackfilled ?? 0) + filled;
            }
            if (!dryRun)
              outbox.resolveFailures(target, id, snap.run.updated, "receipted");
            continue;
          }
          if (outbox.delivered(target, id, snap.digest))
            entry.missingRemote = (entry.missingRemote ?? 0) + 1;
          if (dryRun) {
            entry.runs.push({ ...base, pending: true });
            continue;
          }
          try {
            const out = await deliverSnapshot(await db(), snap, {
              origin: originFor(label),
              evidence,
            });
            if (out.superseded) {
              // The database already holds a later state of this run (from
              // another root); this older copy is not a failure, but it may
              // still hold bytes the newer copy lacked.
              entry.superseded = (entry.superseded ?? 0) + 1;
              if (evidence) {
                for (const h of await evidenceLackingContent(await db()))
                  lacking.add(h);
                const filled = await backfillEvidence(
                  await db(),
                  snap,
                  lacking,
                );
                if (filled)
                  entry.evidenceBackfilled =
                    (entry.evidenceBackfilled ?? 0) + filled;
              }
              outbox.resolveFailures(
                target,
                id,
                snap.run.updated,
                "superseded",
              );
              continue;
            }
            outbox.record(target, id, snap.digest, {
              receiptId: out.receiptId,
              counts: snap.counts,
            });
            // Keep this invocation's view current: a later root holding the
            // same run then takes the skip path and can backfill bytes this
            // copy could not supply.
            receipts.set(`${id}:${snap.digest}`, out.receiptId);
            if (evidence) {
              for (const h of out.lackingContent ?? []) lacking.add(h);
              if (out.duplicate) {
                for (const h of await evidenceLackingContent(await db()))
                  lacking.add(h);
                const filled = await backfillEvidence(
                  await db(),
                  snap,
                  lacking,
                );
                if (filled)
                  entry.evidenceBackfilled =
                    (entry.evidenceBackfilled ?? 0) + filled;
              }
            }
            outbox.resolveFailures(target, id, snap.run.updated, "receipted");
            out.duplicate ? entry.duplicates++ : entry.delivered++;
            entry.runs.push({
              ...base,
              receiptId: out.receiptId,
              duplicate: out.duplicate,
              evidence: out.evidence,
            });
            log({
              journal: label,
              ...base,
              receiptId: out.receiptId,
              duplicate: out.duplicate,
            });
          } catch (e) {
            const error = e.code ? `${e.code}: ${e.message}` : e.message;
            const detail = [
              "payload_conflict",
              "verification_mismatch",
            ].includes(e.code)
              ? e.detail
              : null;
            outbox.record(target, id, snap.digest, {
              error,
              counts: {
                ...snap.counts,
                journalUpdatedAt: snap.run.updated,
                ...(detail ? { failure: detail } : {}),
              },
            });
            entry.failed++;
            entry.runs.push({ ...base, error, detail: e.detail });
            log({ journal: label, ...base, error });
            // A lost connection fails every remaining run the same way.
            if (!client || isConnectionError(e))
              throw Object.assign(e, { report });
          }
        }
      } finally {
        journal?.close();
        outbox?.close();
      }
    }
  } catch (e) {
    throw Object.assign(e, { report });
  } finally {
    await client?.end().catch(() => {});
  }
  return report;
}

async function evidenceLackingContent(client) {
  try {
    return new Set(
      (
        await client.query(
          "SELECT content_hash FROM evidence_objects WHERE content_gzip IS NULL",
        )
      ).rows.map((r) => r.content_hash),
    );
  } catch (e) {
    if (e.code === "42P01") return new Set();
    throw e;
  }
}

async function remoteReceipts(client) {
  try {
    const rows = (
      await client.query("SELECT id, run_id::text, digest FROM import_receipts")
    ).rows;
    return new Map(rows.map((r) => [`${r.run_id}:${r.digest}`, Number(r.id)]));
  } catch (e) {
    if (e.code === "42P01") return new Map(); // schema not migrated yet
    throw e;
  }
}

export function isConnectionError(e) {
  return (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EPIPE",
      "57P01",
      "08006",
      "08001",
      "08003",
    ].includes(e?.code) ||
    /Connection terminated|timeout expired|connect ECONN|connect ETIMEDOUT/i.test(
      e?.message ?? "",
    )
  );
}
