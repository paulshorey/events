import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("manual comparison preserves publisher identity, changed fields, expiry and absence", () => {
  const script = `
import runpy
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
`;
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
