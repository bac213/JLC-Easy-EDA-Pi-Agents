// Separate follow-up experiment after the paired, fixed-budget replay.
// node scripts/repair-clock-display.mjs SNAPSHOT_DIR REPLAY_OUTPUT ZERO_BASED_ROUND NEW_OUTPUT_DIR [windows|direct|interfaces]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clockInput } from './whole-board-input.mjs';
import { audit } from './whole-board-trials.mjs';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';
import { routeJoint,combine } from '../dist/pcb/block-first/jointEscape.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { readJoint,saveJoint,joinReports } from '../dist/pcb/block-first/jointCheckpoint.js';
import { loadControl } from '../dist/pcb/block-first/sandboxController.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { planPorts } from '../dist/pcb/block-first/jointPorts.js';

const [source,out,index,dest,mode='windows']=process.argv.slice(2);
assert(/^\d+$/.test(index)&&dest&&['windows','direct','interfaces'].includes(mode));
const cfg=clockInput(path.resolve(source));
const data=JSON.parse(fs.readFileSync(path.join(out,'report.json'),'utf8'));
const previous=path.join(out,index+'-controller');
const controller=loadControl(previous,data.runs[Number(index)].controller.controller);
const record=readJoint(previous,controller.best.checkpoint_id,'offline');
assert.equal(record.stamp,cfg.summary.snapshot);
const layout=cfg.layout(true);
assert.deepEqual(record.poses,layout.placed.map(b=>({blockId:b.blockId,partsWorld:b.partsWorld})));
const base=combine(record.bundles.map(b=>b.copper));
const before=audit(cfg,layout,base);
assert(before.safe && before.retained===record.report.retained_connections);
const display=cfg.scope.filter(g=>g.net.startsWith('TM_'));
assert.equal(display.length,19);
const ports=planPorts({scene:layout.world,placed:layout.placed,nets:cfg.nets,brief:cfg.brief,expected:cfg.expected,
  constraints:cfg.constraints,contour:true,via:{holeMm:.3,diameterMm:.5}});
assert.equal(ports.unverified.length,0);
const interfaces=cfg.scope.filter(g=>ports.members.get(g.net).length>1);
const required=mode==='interfaces'?interfaces:display;
const unmet=required.filter(g=>!record.required.some(x=>x.net===g.net)).map(g=>g.net);
const related=[...new Set(record.report.sealed.filter(d=>unmet.includes(d.offender)&&record.report.unfinished.includes(d.net))
  .map(d=>d.net))];
const scene=applyPatchToSceneInMemory(layout.world,base);
// An incremental board-wide repair has no prescribed seam. The display
// block owns the resulting copper for bookkeeping only. Preserve the original
// six physical assignments for every final and restored measurement.
const direct=mode!=='windows';
const owner=layout.placed.find(b=>b.blockId==='T4-time-display');
const placed=direct?[{...owner,partsWorld:layout.placed.flatMap(b=>b.partsWorld)}]:layout.placed;
const trials=[];
fs.mkdirSync(dest);
const start=Date.now();
let best;
for (const window of direct?[0]:[0,1,2]) {
  if (!unmet.length) break;
  const t=Date.now();
  const result=await routeJoint({scene,placed,nets:direct?unmet:[...related,...unmet],expected:cfg.expected,
    workspaceDir:cfg.workspaceDir,brief:cfg.brief,constraints:cfg.constraints,layers:cfg.layers,via:{holeMm:.3,diameterMm:.5},
    contour:true,window,budget_ms:15000,first_nets:direct?{}:{'T4-time-display':related}},
    (s,p,w)=>buildRoute3DPatchFromScene(s,{...p,net_widths_mm:{'*':.15},net_clearances_mm:{'*':.15}},w));
  const report=joinReports(record.report,result.report);
  const copper=combine([base,result.extras]);
  const score=audit(cfg,layout,copper);
  const check=required=>checkPackConnectivity({scene:cfg.clear,patch:{...copper,moveParts:layout.moveParts},
    placed:layout.placed,required,rules:{constraints:cfg.constraints}}).report;
  const preserved=check(record.required);
  const critical=check(display);
  const boundary=check(interfaces);
  const accepted=score.safe && report.retained_connections===score.retained && preserved.status==='verified' &&
    critical.status==='verified' && check(report.verified).status==='verified' &&
    (mode!=='interfaces'||boundary.status==='verified');
  const trial={window,...score,ms:Date.now()-t,preserved:preserved.retained_connections,
    display_status:critical.status,display_connections:critical.retained_connections,
    interface_nets:interfaces.length,interface_open:boundary.failed_nets,interface_status:boundary.status,
    rejected:result.report.rejected,attempts:result.report.attempts,accepted};
  trials.push(trial);
  if (accepted) {
    const bundles=[...record.bundles,...result.accepted.map(b=>({blockId:b.blockId,copper:{
      addTracks:b.localTracksWorld,addVias:b.localViasWorld}}))];
    const id=saveJoint(dest,{...record,report,bundles,required:report.verified,repair_mode:mode});
    const reloaded=readJoint(dest,id,'offline');
    const restored=audit(cfg,layout,combine(reloaded.bundles.map(b=>b.copper)));
    assert.deepEqual(restored,score);
    best={id,window,restored:restored.retained};
    break;
  }
}
const summary={source:controller.best.checkpoint_id,mode,before,unmet,related,trials,best,elapsed_ms:Date.now()-start};
fs.writeFileSync(path.join(dest,'repair.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify(summary));
