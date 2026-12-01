"""Export a standalone local preview from the dev read-only catalogue."""
import argparse
import csv
import io
import json
import subprocess
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLOCK = "(CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--from-date", type=date.fromisoformat,
                     help="first calendar day (default today in each city's time zone)")
    cli.add_argument("--output", type=Path, default=ROOT / ".artifacts/city-preview/index.html")
    args = cli.parse_args()
    query = (ROOT / "db/queries/city_occurrences.sql").read_text()
    if args.from_date is not None:
        if query.count(CLOCK) != 1:
            raise ValueError("City query window declaration changed")
        query = query.replace(CLOCK, f"DATE '{args.from_date.isoformat()}'")
    query = query.strip().removesuffix(";")
    # Include the two pilot cities even when a city has no eligible claims.
    query = f"""
        WITH feed AS ({query})
        SELECT c.id,c.name,coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.start_date NULLS LAST,f.title,f.occurrence_key)
          FILTER (WHERE f.city_id IS NOT NULL),'[]') AS events
        FROM catalogue_cities c LEFT JOIN feed f ON c.id=f.city_id GROUP BY c.id,c.name ORDER BY c.name
    """
    cmd = [Path.home() / ".agents/bin/agents-sql", "query", "events-dev", "--csv"]
    output = subprocess.run(cmd, input=query, text=True, stdout=subprocess.PIPE, check=True)
    csv.field_size_limit(32 * 1024 * 1024)
    cities = [dict(id=r["id"], name=r["name"], events=json.loads(r["events"]))
              for r in csv.DictReader(io.StringIO(output.stdout))]
    data = dict(cities=cities, exported=datetime.now(timezone.utc).isoformat())
    # JSON inside an HTML raw-text element must never contain a literal '<'.
    encoded = json.dumps(data, ensure_ascii=True).replace("<", "\\u003c")
    html = (ROOT / "client/city.html").read_text().replace("<!--CATALOGUE-->", encoded)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    # Atomic replacement keeps the previous usable export if the database fails.
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(mode="w", encoding="utf8", dir=args.output.parent, delete=False) as tmp:
        tmp.write(html)
    Path(tmp.name).replace(args.output)
    print(args.output.resolve())


if __name__ == "__main__":
    main()
