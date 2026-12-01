"""Export a standalone local preview from the dev read-only catalogue."""
import argparse
import csv
import io
import json
import subprocess
from datetime import date, datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
CLOCK = "(CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date"
CATALOGUE_MARKER = "<!--CATALOGUE-->"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--from-date", type=date.fromisoformat,
                     help="first calendar day (default today in each city's time zone)")
    cli.add_argument("--output", type=Path, default=ROOT / ".artifacts/city-preview/index.html")
    args = cli.parse_args()
    query = (ROOT / "db/queries/city_occurrences.sql").read_text()
    window_start = CLOCK
    if args.from_date is not None:
        if query.count(CLOCK) != 1:
            raise ValueError("City query window declaration changed")
        window_start = f"DATE '{args.from_date.isoformat()}'"
        query = query.replace(CLOCK, window_start)
    query = query.strip().removesuffix(";")
    # Include the two pilot cities even when a city has no eligible claims.
    query = f"""
        WITH feed AS ({query})
        SELECT city.id,city.name,to_char({window_start}, 'YYYY-MM-DD') AS from_date,
          to_char({window_start}+89, 'YYYY-MM-DD') AS through_date,
          coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.sort_date,f.title,f.occurrence_key)
          FILTER (WHERE f.city_id IS NOT NULL),'[]') AS events
        FROM catalogue_cities city LEFT JOIN feed f ON city.id=f.city_id GROUP BY city.id ORDER BY city.name
    """
    cmd = [Path.home() / ".agents/bin/agents-sql", "query", "events-dev", "--csv"]
    output = subprocess.run(cmd, input=query, text=True, stdout=subprocess.PIPE, check=True)
    csv.field_size_limit(32 * 1024 * 1024)
    cities = [dict(id=r["id"], name=r["name"], from_date=r["from_date"],
                   through_date=r["through_date"], events=json.loads(r["events"]))
              for r in csv.DictReader(io.StringIO(output.stdout))]
    if not cities:
        raise ValueError("No catalogue cities returned by events-dev")
    data = dict(cities=cities, exported=datetime.now(timezone.utc).isoformat())
    # JSON inside an HTML raw-text element must never contain a literal '<'.
    encoded = json.dumps(data, ensure_ascii=True).replace("<", "\\u003c")
    template = (ROOT / "client/city.html").read_text()
    if template.count(CATALOGUE_MARKER) != 1:
        raise ValueError("City preview template data marker changed")
    html = template.replace(CATALOGUE_MARKER, encoded)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    # Atomic replacement keeps the previous usable export if the database fails.
    tmp = NamedTemporaryFile(mode="w", encoding="utf8", dir=args.output.parent, delete=False)
    staged = Path(tmp.name)
    try:
        with tmp:
            tmp.write(html)
        staged.replace(args.output)
    finally:
        staged.unlink(missing_ok=True)
    print(args.output.resolve())


if __name__ == "__main__":
    main()
