"""Collect pilot publishers on demand and preview factual changes in a private journal."""

import argparse
import csv
import fcntl
import io
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PREVIEW_DIR = ROOT / ".artifacts/manual-refresh"
SOURCES = {
    "url-045": "City of Houston",
    "url-099": "Paul Revere House",
    "url-100": "Georgia Tech Arts and Performance",
}
FIELDS = (
    "title",
    "url",
    "startDate",
    "endDate",
    "startLocal",
    "endLocal",
    "timeZone",
    "allDay",
    "location",
    "geoCoordinates",
    "categoryTags",
    "cancellationReported",
)


def facts(payload):
    row = {key: payload.get(key) for key in FIELDS}
    row["cancellationReported"] = "source_marks_event_canceled" in (
        payload.get("warnings") or []
    )
    return row


def compare(previous, current, as_of):
    """Use publisher IDs within one scope. Expiry and omission have distinct meanings."""
    added, changed, absent, expired = [], [], [], []
    for key, row in sorted(current.items()):
        if key not in previous:
            added.append({"id": key, **row})
            continue
        updates = {
            f: {"before": previous[key][f], "after": row[f]}
            for f in FIELDS
            if previous[key][f] != row[f]
        }
        if updates:
            changed.append(
                {"id": key, "title": row["title"], "url": row["url"], "fields": updates}
            )
    for key in sorted(previous.keys() - current.keys()):
        row = previous[key]
        boundary = row["endDate"] or row["startDate"]
        destination = expired if boundary and boundary < as_of else absent
        destination.append({"id": key, **row})
    return dict(
        added=added,
        changed=changed,
        absent=absent,
        expired=expired,
        unchanged=len(current) - len(added) - len(changed),
    )


def dev_snapshots():
    # These three collectors emit one listing observation per publisher occurrence.
    sql = """
      WITH latest AS (
        SELECT DISTINCT ON (r.collection_id) r.collection_id,r.id,r.config_revision,
          r.options->>'asOf' as as_of,r.result->'quality'->>'scope' AS scope
        FROM extraction_runs r
        WHERE r.collection_id IN ('url-045','url-099','url-100') AND r.status='complete'
          AND r.result->'quality'->>'status'='passed'
          AND EXISTS (SELECT 1 FROM import_receipts i WHERE i.run_id=r.id AND i.run_status='complete')
        ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC
      )
      SELECT l.collection_id,l.id,l.config_revision,l.as_of,l.scope,o.record_key,
             o.payload - 'raw' - 'evidence' AS payload
      FROM latest l LEFT JOIN source_observations o ON o.run_id=l.id
    """
    out = subprocess.run(
        [Path.home() / ".agents/bin/agents-sql", "query", "events-dev", "--csv"],
        input=sql,
        text=True,
        capture_output=True,
        timeout=135,
        check=True,
    )
    csv.field_size_limit(32 * 1024 * 1024)
    result = {}
    for r in csv.DictReader(io.StringIO(out.stdout)):
        snap = result.setdefault(
            r["collection_id"],
            dict(
                run=r["id"],
                as_of=r["as_of"],
                revision=r["config_revision"],
                scope=r["scope"],
                records={},
            ),
        )
        if r["record_key"]:
            snap["records"][r["record_key"]] = facts(json.loads(r["payload"]))
    return result


def portfolio():
    proc = subprocess.run(
        [sys.executable, ROOT / "scripts/source-inventory.py", "--no-journal"],
        text=True,
        capture_output=True,
        timeout=135,
        check=True,
    )
    inventory = json.loads(proc.stdout)
    scopes = []
    for row in inventory["scopes"]:
        attempt = row.get("latest_attempt") or {}
        scopes.append(
            dict(
                id=row["collection_id"],
                publisher=row["registry_publisher"],
                group=row["group"],
                status=attempt.get("status") or "no delivered attempt",
                reason=attempt.get("reason"),
                run=attempt.get("id"),
                verified=attempt.get("journal_updated_at"),
                next_action=row["next_action"],
            )
        )
    return dict(
        summary=inventory["summary"],
        checked_at=inventory["generated_at"],
        scopes=scopes,
    )


def snapshot(db, run):
    return {
        key: facts(json.loads(payload))
        for key, payload in db.execute(
            "SELECT record_key,payload FROM observations WHERE run_id=?", (run,)
        )
    }


def baseline(db, source):
    row = db.execute(
        """SELECT id,revision,json_extract(options,'$.asOf'),json_extract(result,'$.quality.scope')
        FROM runs WHERE collection_id=? AND status='complete' AND json_extract(result,'$.quality.status')='passed'
        ORDER BY updated DESC,created DESC,id DESC LIMIT 1""",
        (source,),
    ).fetchone()
    if row:
        return dict(
            run=row[0],
            revision=row[1],
            as_of=row[2],
            scope=row[3],
            records=snapshot(db, row[0]),
        )


def comparison(base, current, scope, as_of, missing):
    if base is None:
        return {"state": missing}
    meta = {k: v for k, v in base.items() if k != "records"}
    if base["scope"] != scope:
        return {"state": "different collection scope", **meta}
    return {"state": "compared", **meta, **compare(base["records"], current, as_of)}


@contextmanager
def open_preview_journal(path):
    # The preview holds its own lock. Let SQLite manage and checkpoint the WAL,
    # while preventing SQL writes through this connection.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        yield db


def collect(source, directory, dev, dev_error):
    journal = directory / "journal.sqlite"
    previous = None
    if journal.exists():
        with open_preview_journal(journal) as db:
            previous = baseline(db, source)
    # Restrict this preview to the three qualified single-request feeds. Framework
    # handles leases, cooldowns, capture persistence, recovery and quality gates.
    proc = subprocess.run(
        [
            "node",
            ROOT / "scripts/framework.mjs",
            "run",
            source,
            "--root",
            directory,
            "--max-pages",
            "2",
            "--max-runtime-ms",
            "45000",
        ],
        text=True,
        capture_output=True,
    )
    try:
        run = json.loads(proc.stdout)["run"]
    except (ValueError, KeyError, TypeError):
        return dict(
            source=source,
            status="runner error",
            error=proc.stderr.strip()[-1000:] or str(proc.returncode),
        )
    report = dict(
        source=source,
        run=run["runId"],
        status=run["status"],
        requests=run["requests"],
        reason=(run.get("error") or {}).get("code")
        or (run.get("result") or {}).get("stopReason"),
    )
    with open_preview_journal(journal) as db:
        options, revision = db.execute(
            "SELECT options,revision FROM runs WHERE id=?", (report["run"],)
        ).fetchone()
        options = json.loads(options)
        report.update(
            as_of=options["asOf"],
            revision=revision,
            build=options["buildId"],
            ignore_robots=options.get("ignoreRobots"),
        )
        quality = (run.get("result") or {}).get("quality") or {}
        if report["status"] != "complete" or quality.get("status") != "passed":
            report["previous_verified_run"] = previous and previous["run"]
            return report
        current = snapshot(db, report["run"])
    report.update(count=len(current), scope=quality.get("scope"))
    report["previous"] = comparison(
        previous, current, report["scope"], report["as_of"], "first manual baseline"
    )
    report["development"] = comparison(
        dev.get(source),
        current,
        report["scope"],
        report["as_of"],
        "development comparison unavailable" if dev_error else "no delivered baseline",
    )
    if (
        report["previous"]["state"] == "first manual baseline"
        or report["development"]["state"] == "no delivered baseline"
    ):
        report["baseline_records"] = [
            {"id": k, **v} for k, v in sorted(current.items())
        ]
    return report


def atomic(path, text):
    temp = path.with_suffix("." + str(uuid4()) + ".tmp")
    temp.write_text(text, encoding="utf8")
    os.replace(temp, path)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--sources",
        default="url-045,url-099",
        help="comma-separated pilot IDs, optionally including url-100",
    )
    args = ap.parse_args()
    ids = list(dict.fromkeys(args.sources.split(",")))
    if any(s not in SOURCES for s in ids):
        ap.error("choose from " + ", ".join(SOURCES))
    PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    with (PREVIEW_DIR / "preview.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            ap.exit(75, "Another preview is already running.\n")
        now = datetime.now(timezone.utc)
        key = now.strftime("%Y-%m-%dT%H%M%SZ") + "-" + str(uuid4())[:8]
        directory = PREVIEW_DIR / "journal"
        try:
            dev, db_error = dev_snapshots(), None
        except (OSError, subprocess.SubprocessError, csv.Error, ValueError) as e:
            dev, db_error = {}, type(e).__name__
        try:
            inventory = portfolio() if not db_error else None
        except (OSError, subprocess.SubprocessError, ValueError):
            inventory = None
        report = {
            "started_at": now.isoformat(),
            "dev_error": db_error,
            "portfolio": inventory,
            "sources": [collect(s, directory, dev, db_error) for s in ids],
        }
        reports = PREVIEW_DIR / "reports"
        reports.mkdir(exist_ok=True)
        atomic(
            reports / (key + ".json"),
            json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        )
        for s in report["sources"]:
            print(
                SOURCES[s["source"]],
                s["status"],
                s.get("count", "—"),
                "verified records",
            )
            for k in ("previous", "development"):
                if k in s:
                    v = s[k]
                    print(
                        "  ",
                        k,
                        ", ".join(
                            f"{len(v[f])} {f}"
                            for f in ("added", "changed", "absent", "expired")
                        )
                        if v["state"] == "compared"
                        else v["state"],
                    )
        print("Research dashboard: http://127.0.0.1:4700/?tab=previews")
        print(reports / (key + ".json"))
        return (
            2
            if db_error
            or inventory is None
            or any("previous" not in s for s in report["sources"])
            else 0
        )


if __name__ == "__main__":
    sys.exit(main())
