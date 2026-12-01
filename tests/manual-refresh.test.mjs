import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
before_location={'venue':'Hall','basis':'old capture'}
after_location={'venue':'Hall','basis':'new capture'}
place_before=facts({'title':'Talk','location':before_location})
place_after=facts({'title':'Talk','location':after_location})
mixed=facts({'title':'Renamed','location':after_location})
moved_venue=facts({'title':'Talk','location':{'venue':'Hall B','basis':'new capture'}})
location_delta=m['compare'](
  {'basis':place_before, 'mixed':place_before, 'venue':place_before},
  {'basis':place_after, 'mixed':mixed, 'venue':moved_venue}, '2026-12-01')
assert location_delta['unchanged']==1
assert [r['id'] for r in location_delta['provenance_only']]==['basis']
assert [r['id'] for r in location_delta['changed']]==['mixed','venue']
assert location_delta['changed'][0]['fields']=={
    'title':{'before':'Talk','after':'Renamed'},
    'location.basis':{'before':'old capture','after':'new capture'}}
assert location_delta['provenance_only'][0]['fields']['location.basis']['before']=='old capture'
assert location_delta['changed'][1]['fields']['location']['before']==before_location
delta=m['compare'](before,after,'2026-12-01')
assert delta['unchanged']==1
assert [r['id'] for r in delta['added']]==['new']
assert [r['id'] for r in delta['absent']]==['gone']
assert [r['id'] for r in delta['expired']]==['old']
assert delta['changed'][0]['fields']=={'startDate':{'before':'2026-12-03','after':'2026-12-04'},'cancellationReported':{'before':False,'after':True}}
assert m['comparison'](None, after,'one','2026-12-01','first baseline')=={'state':'first baseline'}
assert m['comparison']({'records':before,'scope':'old'},after,'new','2026-12-01','missing')['state']=='different collection scope'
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

test("manual preview writes pilot comparisons without querying the source inventory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "events-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = `
import json
import runpy
import sys
from pathlib import Path
from unittest.mock import patch

main = runpy.run_path('scripts/manual-refresh.py')['main']
directory = Path(sys.argv[1])
sys.argv = ['manual-refresh', '--sources', 'url-045']
comparison = { 'state': 'no comparison yet' }
with patch.dict(main.__globals__, {
    'PREVIEW_DIR': directory,
    'dev_snapshots': lambda: {},
    'collect': lambda source, path, dev, err: {
        'source': source, 'status': 'complete', 'count': 12,
        'previous': comparison, 'development': comparison,
    },
}), patch('subprocess.run', side_effect=AssertionError('unexpected subprocess')):
    assert main() == 0
report_path, = (directory / 'reports').glob('*.json')
report = json.loads(report_path.read_text())
assert report['dev_error'] is None and report['sources'][0]['source'] == 'url-045'
`;
  const result = spawnSync("python3", ["-c", script, directory], {
    encoding: "utf8",
  });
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
