import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

test("manual comparison preserves publisher identity, changed fields, expiry and absence", () => {
  const script = `
import runpy
import sqlite3
m=runpy.run_path('scripts/manual-refresh.py')
facts=m['facts']
before={k:facts(v) for k,v in {
  'moved':{'title':'Talk','startDate':'2026-12-03'},
  'gone':{'title':'Missing','startDate':'2026-12-12'},
  'old':{'title':'Ended','startDate':'2026-11-30'},
  'same':{'title':'Same','startDate':'2026-12-03'},
}.items()}
after={'moved':facts({'title':'Talk','startDate':'2026-12-04','warnings':['source_marks_event_canceled']}),
       'new':facts({'title':'New','startDate':'2026-12-20'}),'same':before['same']}
delta=m['compare'](before,after,'2026-12-01')
assert delta['unchanged']==1
assert [r['id'] for r in delta['added']]==['new']
assert [r['id'] for r in delta['absent']]==['gone']
assert [r['id'] for r in delta['expired']]==['old']
assert delta['changed'][0]['fields']=={'startDate':{'before':'2026-12-03','after':'2026-12-04'},'cancellationReported':{'before':False,'after':True}}
assert m['comparison'](None, after,'one','2026-12-01','first baseline')=={'state':'first baseline'}
assert m['comparison']({'records':before,'scope':'old'},after,'new','2026-12-01','missing')['state']=='different collection scope'
html=m['record_list']([{'id':'123','title':'<script>','url':'javascript:prompt(1)'}])
assert '<script>' not in html and '<a ' not in html
with sqlite3.connect(':memory:') as db:
    db.executescript('''
        CREATE TABLE runs (id, collection_id, revision, options, result, status, updated, created);
        CREATE TABLE observations (run_id, record_key, payload);
        INSERT INTO runs VALUES
          ('a','url-045','rev','{"asOf":"2026-12-01"}','{"quality":{"scope":"one","status":"passed"}}','complete',1,1),
          ('b','url-045','rev','{}','{}','partial',2,2),
          ('c','url-045','rev','{}','{}','retry_wait',3,3);
        INSERT INTO observations VALUES ('a','stable','{"title":"Last verified"}');
    ''')
    base=m['baseline'](db,'url-045')
    assert base['run']=='a' and base['records']['stable']['title']=='Last verified'
`;
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("preview reads a closed WAL journal while rejecting writes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "events-preview-wal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "journal.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE fixture (id INTEGER);
    INSERT INTO fixture VALUES (1);`);
  db.close();
  const script = `
import runpy
import sqlite3
import sys
from pathlib import Path

path = Path(sys.argv[1])
assert not path.with_name(path.name + '-wal').exists()
assert not path.with_name(path.name + '-shm').exists()
open_journal = runpy.run_path('scripts/manual-refresh.py')['open_preview_journal']
with open_journal(path) as journal:
    assert journal.execute('SELECT id FROM fixture').fetchall() == [(1,)]
    try:
        journal.execute('INSERT INTO fixture VALUES (2)')
    except sqlite3.OperationalError as error:
        assert 'readonly database' in str(error)
    else:
        raise AssertionError('Preview journal accepted a write')
`;
  const result = spawnSync("python3", ["-c", script, path], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("preview dashboard keeps delivery progress when the local scheduler journal cannot be read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "events-preview-portfolio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".agents", "bin");
  const pilot = join(root, ".artifacts", "local-ingestion", "journal");
  for (const directory of [
    join(root, "scripts"),
    join(root, "sources"),
    join(root, "db", "queries"),
    bin,
    pilot,
  ]) {
    await mkdir(directory, { recursive: true });
  }
  for (const file of [
    "scripts/manual-refresh.py",
    "scripts/source-inventory.py",
    "db/queries/source_inventory.sql",
  ]) {
    await copyFile(file, join(root, file));
  }
  const registry = [
    {
      id: "url-100",
      sourceKey: "gatech",
      url: "https://example.org",
      group: "Atlanta",
      enabled: false,
    },
  ];
  await writeFile(
    join(root, "sources/registry.json"),
    JSON.stringify(registry),
  );
  const scope = {
    collection_id: "url-100",
    latest_attempt: {
      id: "dev-attempt",
      status: "partial",
      reason: "page_budget",
      journal_updated_at: "2026-12-01T00:00:00Z",
      has_status_receipt: true,
    },
    historical_listings: 1,
  };
  const csv = `kind,data\nscope,"${JSON.stringify(scope).replaceAll('"', '""')}"`;
  await writeFile(
    join(bin, "agents-sql"),
    `#!/bin/sh\ncat <<'CSV'\n${csv}\nCSV\n`,
    {
      mode: 0o700,
    },
  );
  const journal = new DatabaseSync(join(pilot, "journal.sqlite"));
  // The unrelated schema also makes the default overlay fail on newer SQLite.
  journal.exec("PRAGMA journal_mode=WAL; CREATE TABLE unrelated (id INTEGER)");
  journal.close();

  const options = {
    cwd: root,
    env: { ...process.env, HOME: root },
    encoding: "utf8",
  };
  const ordinary = spawnSync(
    "python3",
    ["scripts/source-inventory.py"],
    options,
  );
  assert.equal(ordinary.status, 2);
  assert.match(ordinary.stderr, /cannot read scheduler journal/);

  const script = `
import json
import runpy
preview = runpy.run_path('scripts/manual-refresh.py')
print(json.dumps(preview['portfolio']()))
`;
  const result = spawnSync("python3", ["-c", script], options);
  assert.equal(result.status, 0, result.stderr);
  const progress = JSON.parse(result.stdout);
  assert.equal(progress.summary.registered_scopes, 1);
  assert.equal(progress.summary.ever_positive, 1);
  assert.deepEqual(progress.summary.latest_status, { partial: 1 });
  assert.deepEqual(progress.scopes, [
    {
      id: "url-100",
      publisher: "gatech",
      group: "Atlanta",
      status: "partial",
      reason: "page_budget",
      run: "dev-attempt",
      verified: "2026-12-01T00:00:00Z",
      next_action:
        "Inspect the stop reason, remaining pages and quality evidence.",
    },
  ]);
});
