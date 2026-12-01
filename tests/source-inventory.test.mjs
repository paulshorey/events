import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { connect, migrate } from "../src/storage/postgres.mjs";
import { disposableDatabase } from "./helpers/postgres.mjs";

test("inventory accepts both recorded robots policies and flags unknown access", () => {
  const script = `
import runpy
next_action=runpy.run_path('scripts/source-inventory.py')['next_action']
run={'status':'complete','quality':'passed','has_status_receipt':True}
assert next_action({'latest_attempt':{**run,'robots':'default'},'schedule':None}) == next_action({'latest_attempt':{**run,'robots':'opt_out'},'schedule':None})
assert 'recorded robots policy' in next_action({'latest_attempt':{**run,'robots':'unknown'},'schedule':None})
`;
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("source inventory keeps a failed latest attempt, an older complete snapshot and independent publisher counts", async (t) => {
  const url = await disposableDatabase();
  if (!url) return t.skip("Disposable PostgreSQL unavailable");
  const db = await connect(url);
  t.after(() => db.end());
  await migrate(db);
  for (const table of [
    "extraction_runs",
    "collection_revisions",
    "import_receipts",
    "source_observations",
  ])
    await db.query(
      `CREATE TEMP TABLE ${table} AS TABLE public.${table} WITH NO DATA`,
    );
  const ids = [1, 2, 3, 4, 5].map(
    (n) => `00000000-0000-0000-0000-00000000000${n}`,
  );
  await db.query(
    `INSERT INTO collection_revisions (collection_id, revision, config)
    VALUES ('url-001','rev','{"sourceKey":"alpha"}'), ('url-002','rev','{}'),
           ('url-003','rev','{"sourceKey":"beta"}')`,
  );
  await db.query(
    `INSERT INTO extraction_runs
    (id,collection_id,config_revision,source_key,status,options,result,journal_updated_at,created_at)
    VALUES ($1,'url-001','rev','shared','complete','{"ignoreRobots":false}','{"quality":{"status":"passed"}}','2026-11-01','2026-11-01'),
           ($2,'url-001','rev','shared','complete','{"ignoreRobots":true}','{}','2026-11-03','2026-11-03'),
           ($3,'url-001','rev','shared','blocked_access','{}','{}','2026-11-04','2026-11-04'),
           ($4,'url-002','rev','alpha','complete','{}','{}','2026-11-03','2026-11-03'),
           ($5,'url-003','rev','shared','complete','{}','{}','2026-11-03','2026-11-03')`,
    ids,
  );
  await db.query(
    "INSERT INTO import_receipts (run_id,run_status) VALUES ($1,'complete')",
    [ids[1]],
  );
  await db.query(
    `INSERT INTO source_observations
    (run_id,collection_id,start_date,end_date,payload) VALUES
    ($1,'url-001','2026-12-01',null,'{"sourceRecordId":"old"}'),
    ($2,'url-001','2026-11-30','2026-12-01','{"sourceRecordId":"one","location":{"locality":"City","venue":" "}}'),
    ($2,'url-001','2027-03-01',null,'{"sourceRecordId":"beyond"}'),
    ($3,'url-002','2026-11-30','2026-12-01','{"sourceRecordId":"one"}'),
    ($3,'url-002','2026-12-31',null,'{}'),
    ($4,'url-003','2026-12-01',null,'{"sourceRecordId":"one"}')`,
    [ids[0], ids[1], ids[3], ids[4]],
  );
  const sql = await readFile(
    new URL("../db/queries/source_inventory.sql", import.meta.url),
    "utf8",
  );
  const placeholder = "/* report-date */ NULL::date";
  assert.ok(sql.includes(placeholder));
  const { rows } = await db.query(
    sql.replace(placeholder, "DATE '2026-12-01'"),
  );
  const scope = rows.find((r) => r.data.collection_id === "url-001").data;
  assert.equal(scope.latest_attempt.id, ids[2]);
  assert.equal(scope.latest_attempt.source_key, "alpha");
  assert.equal(scope.latest_attempt.rate_key, "shared");
  assert.equal(scope.latest_attempt.robots, "unknown");
  assert.equal(scope.latest_attempt.has_status_receipt, false);
  assert.equal(scope.last_complete.id, ids[1]);
  assert.equal(scope.last_complete.robots, "opt_out");
  assert.equal(scope.last_complete.has_status_receipt, true);
  assert.equal(scope.last_default_quality_pass.id, ids[0]);
  assert.equal(scope.historical_listings, 3);
  assert.equal(scope.upcoming_claims, 1);
  assert.equal(scope.with_locality, 1);
  assert.equal(scope.with_venue, 0);
  assert.deepEqual(
    rows
      .filter((r) => r.kind === "publisher")
      .map((r) => r.data)
      .sort((left, right) => left.source_key.localeCompare(right.source_key)),
    [
      {
        source_key: "alpha",
        upcoming_claims: 3,
        distinct_occurrence_ids: 1,
        claims_without_id: 1,
      },
      {
        source_key: "beta",
        upcoming_claims: 1,
        distinct_occurrence_ids: 1,
        claims_without_id: 0,
      },
    ],
  );
});

test("report CLI includes undelivered registry scopes and reads only the explicitly selected journal", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "events-inventory-"));
  const path = join(home, "journal.sqlite");
  const journal = new DatabaseSync(path);
  t.after(async () => {
    journal.close();
    await rm(home, { recursive: true, force: true });
  });
  const bin = join(home, ".agents", "bin");
  await mkdir(bin, { recursive: true });
  // The database contains one delivered scope absent from this registry.
  await writeFile(
    join(bin, "agents-sql"),
    `#!/bin/sh
set -eu
sql=$(cat)
printf '%s\\n' "$sql" | grep -Fq "DATE '2026-12-01'"
printf '%s\\n' 'kind,data' 'scope,"{ ""collection_id"": ""url-outside"", ""upcoming_claims"": 4 }"'
`,
    { mode: 0o700 },
  );
  // Keep the active WAL sidecars available for Apple's read-only SQLite reader.
  journal.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE collections(id TEXT,enabled INTEGER,health TEXT,config TEXT,next_due INTEGER);
    INSERT INTO collections VALUES ('url-001', 1, 'healthy', '{"intervalHours":12}', 0)`);
  const registry = JSON.parse(
    await readFile(new URL("../sources/registry.json", import.meta.url)),
  );
  const output = JSON.parse(
    execFileSync(
      "python3",
      [
        "scripts/source-inventory.py",
        "--journal",
        path,
        "--from-date",
        "2026-12-01",
      ],
      {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
      },
    ),
  );
  assert.deepEqual(output.summary.latest_status, {
    awaiting_delivery: registry.length,
  });
  assert.equal(output.summary.upcoming_claims, 0);
  assert.equal(output.summary.outside_registry_upcoming_claims, 4);
  assert.deepEqual(output.delivered_outside_registry, ["url-outside"]);
  const first = output.scopes.find((s) => s.collection_id === "url-001");
  assert.equal(first.upcoming_claims, null);
  assert.equal(first.schedule.enabled, true);
  assert.equal(first.schedule.interval_hours, 12);
  assert.equal(
    output.scopes.find((s) => s.collection_id === "url-002").schedule,
    null,
  );

  const absentJournal = spawnSync(
    "python3",
    ["scripts/source-inventory.py", "--journal", join(home, "absent.sqlite")],
    { env: { ...process.env, HOME: home }, encoding: "utf8" },
  );
  assert.equal(absentJournal.status, 2);
  assert.equal(absentJournal.stdout, "");
  assert.match(absentJournal.stderr, /cannot read scheduler journal/);

  const conflictingOptions = spawnSync(
    "python3",
    ["scripts/source-inventory.py", "--journal", path, "--no-journal"],
    { env: { ...process.env, HOME: home }, encoding: "utf8" },
  );
  assert.equal(conflictingOptions.status, 2);
  assert.match(
    conflictingOptions.stderr,
    /not allowed with argument --journal/,
  );
});
