"""Combine the dev reporting role's results with the registry and a local scheduler journal."""
import argparse
import csv
import io
import json
import sqlite3
import subprocess
from collections import Counter
from contextlib import closing
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_JOURNAL = ROOT / ".artifacts/local-ingestion/journal/journal.sqlite"
REPORT_DATE_PLACEHOLDER = "/* report-date */ NULL::date"


def schedules(path):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("""
            SELECT id, enabled, health, json_extract(config, '$.intervalHours'),
                   datetime(nullif(next_due, 0)/1000, 'unixepoch') FROM collections
        """)
        return {key: dict(enabled=bool(enabled), health=health, interval_hours=hours,
                          next_due_utc=due) for key, enabled, health, hours, due in rows}


def next_action(scope):
    run = scope["latest_attempt"]
    if run is None:
        return "Qualify the scope and deliver its first bounded run."
    if not run["has_status_receipt"]:
        return "Reconcile the terminal run with its delivery receipt."
    if run["status"] == "blocked_access":
        return "Inspect access evidence and research a publisher-approved feed."
    if run["status"] == "repair_needed":
        return "Replay the failed capture and inspect the repair ticket."
    if run["status"] == "partial":
        return "Inspect the stop reason, remaining pages and quality evidence."
    if run["status"] != "complete":
        return "Inspect the terminal attempt before retrying."
    if run["quality"] != "passed":
        return "Revalidate the scope against its quality contract."
    if run["robots"] not in ("default", "opt_out"):
        return "Revalidate the scope with a recorded robots policy."
    if scope["schedule"] is None:
        return "Check the installed schedule and refresh age."
    if scope["schedule"]["enabled"]:
        return "Check refresh age against the installed interval and inspect delivery."
    return "Compare yield and refresh needs before proposing a schedule."


def report(registry, db_rows, schedule, from_date):
    delivered = {}
    publishers = {}
    for row in db_rows:
        data = json.loads(row["data"])
        if row["kind"] == "scope":
            delivered[data["collection_id"]] = data
        elif row["kind"] == "publisher":
            publishers[data["source_key"]] = data
        else:
            raise ValueError("Unexpected inventory row kind")
    scopes = []
    for config in registry:
        key = config["id"]
        scope = dict(collection_id=key, registry_publisher=config["sourceKey"], url=config["url"],
                     group=config["group"], registry_enabled=config["enabled"],
                     schedule=schedule.get(key), latest_attempt=None, last_complete=None,
                     last_default_quality_pass=None, historical_listings=0,
                     upcoming_claims=None, with_locality=None, with_venue=None)
        scope.update(delivered.pop(key, {}))
        scope["next_action"] = next_action(scope)
        scopes.append(scope)
    statuses = Counter(s["latest_attempt"]["status"] if s["latest_attempt"]
                       else "awaiting_delivery" for s in scopes)
    return dict(window_start=from_date.isoformat(), window_days=90,
                summary=dict(registered_scopes=len(scopes),
                             registry_publishers=len({s["registry_publisher"] for s in scopes}),
                             latest_status=dict(statuses),
                             ever_positive=sum(s["historical_listings"] > 0 for s in scopes),
                             ever_complete=sum(s["last_complete"] is not None for s in scopes),
                             upcoming_claims=sum(s["upcoming_claims"] or 0 for s in scopes),
                             outside_registry_upcoming_claims=sum(
                                 s["upcoming_claims"] or 0 for s in delivered.values())),
                scopes=scopes, publishers_with_upcoming_claims=list(sorted(
                    publishers.values(), key=lambda p: p["source_key"])),
                delivered_outside_registry=sorted(delivered))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-date", type=date.fromisoformat,
                        default=datetime.now(timezone.utc).date(), help="first of 90 event dates (default UTC today)")
    journal_options = parser.add_mutually_exclusive_group()
    journal_options.add_argument("--journal", type=Path, help="explicit scheduler journal (must exist)")
    journal_options.add_argument("--no-journal", action="store_true", help="skip the local scheduler overlay")
    args = parser.parse_args()
    journal = args.journal
    if not args.no_journal and journal is None and DEFAULT_JOURNAL.exists():
        journal = DEFAULT_JOURNAL
    try:
        schedule = schedules(journal) if journal is not None else {}
    except sqlite3.Error as error:
        parser.error(f"cannot read scheduler journal {journal}: {error}")
    registry = json.loads((ROOT / "sources/registry.json").read_text())
    sql = (ROOT / "db/queries/source_inventory.sql").read_text()
    if sql.count(REPORT_DATE_PLACEHOLDER) != 1:
        parser.error("source_inventory.sql must contain exactly one report-date placeholder")
    sql = sql.replace(REPORT_DATE_PLACEHOLDER, f"DATE '{args.from_date.isoformat()}'")
    command = [Path.home() / ".agents/bin/agents-sql", "query", "events-dev", "--csv"]
    result = subprocess.run(command, input=sql, stdout=subprocess.PIPE, text=True, check=True)
    output = report(registry, csv.DictReader(io.StringIO(result.stdout)), schedule, args.from_date)
    output["generated_at"] = datetime.now(timezone.utc).isoformat()
    output["scheduler_journal"] = str(journal.resolve()) if journal is not None else None
    print(json.dumps(output, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
