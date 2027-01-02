// Read-only paired trial. Alternate the order between rounds. Both arms use
// the same copper policy, solver, initial placements, priority list and deadline.
import assert from 'node:assert/strict';
import path from 'node:path';
import {clockInput} from './whole-board-input.mjs';
import {exampleInput} from './whole-board-555.mjs';
import {audit} from './whole-board-trials.mjs';
import {routeJoint,combine} from '../dist/pcb/block-first/jointEscape.js';
import {applyPatchToSceneInMemory} from '../dist/pcb/localDifftest.js';
import {checkPackConnectivity} from '../dist/pcb/block-first/packConnectivity.js';
import {planPorts} from '../dist/pcb/block-first/jointPorts.js';
import {buildRoute3DPatchFromScene} from '../dist/pcb/block-first/patchBuilders.js';
const [snapshot,example,round='0']=process.argv.slice(2);
const solver=(s,p,w)=>buildRoute3DPatchFromScene(s,{...p,net_widths_mm:{'*':.15},net_clearances_mm:{'*':.15}},w);
const run=async cfg=>{
  const layout=cfg.layout(true);
  const opts={scene:layout.world,placed:layout.placed,nets:cfg.nets,layers:cfg.layers,expected:cfg.expected,
    brief:cfg.brief,constraints:cfg.constraints,workspaceDir:cfg.workspaceDir,via:{holeMm:.3,diameterMm:.5},contour:true};
  const ports=planPorts(opts);
  assert.equal(ports.unverified.length,0);
  const cross=cfg.nets.filter(n=>ports.members.get(n).length>1);
  const first_nets=Object.fromEntries(opts.placed.map(b=>[b.blockId,cross]));
  for (const legacySchedule of (Number(round)%2?[false,true]:[true,false])) {
    const t=Date.now();
    const {report:r,extras}=await routeJoint({...opts,first_nets,legacySchedule},solver);
    const score=audit(cfg,layout,extras);
    assert.equal(r.retained_connections,score.retained);
    assert(score.safe && r.unverified.length===0);
    const elapsed_ms=Date.now()-t;
    const missing=cross.filter(n=>!r.verified.some(g=>g.net===n));
    let repair;
    if (missing.length) {
      const start=Date.now();
      const scene=applyPatchToSceneInMemory(layout.world,extras);
      const placed=[{...layout.placed[0],partsWorld:layout.placed.flatMap(b=>b.partsWorld)}];
      const extra=await routeJoint({...opts,scene,placed,nets:missing,budget_ms:15000},solver);
      const copper=combine([extras,extra.extras]);
      const full=audit(cfg,layout,copper);
      const required=cfg.scope.filter(g=>cross.includes(g.net)||r.verified.some(v=>v.net===g.net));
      const check=checkPackConnectivity({scene:cfg.clear,patch:{...copper,moveParts:layout.moveParts},placed:layout.placed,
        required,rules:{constraints:cfg.constraints}});
      repair={requested:missing,elapsed_ms:Date.now()-start,rejected:extra.report.rejected,
        accepted:full.safe && check.report.status==='verified',cross:cross.length-check.report.failed_nets.filter(n=>cross.includes(n)).length,
        ...full};
    }
    console.log(JSON.stringify({round:Number(round),board:cfg.summary.board,snapshot:cfg.summary.snapshot,
      policy:legacySchedule?'equal':'weighted',elapsed_ms,repair,search:r.search_budget,
      attempts:r.attempts.map(a=>({block:a.block,nets:a.nets.length,allocated:a.allocated_ms,elapsed:a.elapsed_ms,
        timeout:a.timeout,unresolved:a.unresolved.length,error:a.error})),inheritance:r.inheritance,
      failed:r.unfinished.length,cross:cross.filter(n=>r.verified.some(g=>g.net===n)).length,...score}));
  }
};
await run(exampleInput(example));
await run(clockInput(path.resolve(snapshot)));
