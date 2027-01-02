// Offline, read-only revalidation of the V46 checkpoints under three policies.
// node scripts/replay-routing-budget.mjs SNAPSHOT V46_ROOT EXAMPLE.epro2
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clockInput } from './whole-board-input.mjs';
import { exampleInput } from './whole-board-555.mjs';
import { audit } from './whole-board-trials.mjs';
import { readJoint } from '../dist/pcb/block-first/jointCheckpoint.js';
import { loadControl } from '../dist/pcb/block-first/sandboxController.js';
import { planPorts } from '../dist/pcb/block-first/jointPorts.js';
import { combine } from '../dist/pcb/block-first/jointEscape.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { inheritCopper } from '../dist/pcb/block-first/copperBudget.js';
import { filterSafeInheritedCopper } from '../dist/pcb/moduleBlock.js';

const [snapshot,root,example]=process.argv.slice(2);
const clock=clockInput(path.resolve(snapshot));
const tiny=exampleInput(example);
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
function replay(cfg,dir,id) {
  const rec=readJoint(dir,id,'offline');
  const layout=cfg.layout(true),scene=layout.world;
  assert.equal(cfg.summary.snapshot,rec.stamp);
  assert.deepEqual(rec.poses,layout.placed.map(b=>({blockId:b.blockId,partsWorld:b.partsWorld})));
  const copper=combine(rec.bundles.map(b=>b.copper));
  const placedBlocks=layout.placed.map(b=>{
    const own=combine(rec.bundles.filter(t=>t.blockId===b.blockId).map(t=>t.copper));
    return {...b,localTracksWorld:own.addTracks,localViasWorld:own.addVias};
  });
  const args={scene,placedBlocks,boardBoundsNm:scene.board,boardPolygonNm:scene.boardPolygon,
    boardHolesNm:scene.boardHoles,clearanceMm:.15};
  const ports=planPorts({scene,placed:layout.placed,nets:cfg.nets,expected:cfg.expected,
    brief:cfg.brief,constraints:cfg.constraints,contour:true,via:{holeMm:.3,diameterMm:.5}});
  const boundary=cfg.scope.filter(g=>ports.members.get(g.net)?.length>1);
  assert.equal(ports.unverified.length,0);
  const rows={};
  for (const mode of ['legacy','auto','split']) {
    const start=performance.now();
    const f=mode==='legacy'?filterSafeInheritedCopper({...args,maxInheritedSegments:2400})
      :inheritCopper(args,mode==='split'?(cfg===clock?2400:100):undefined);
    const filter_ms=Math.round(performance.now()-start);
    const patch=combine(f.placedBlocks.map(b=>({addTracks:b.localTracksWorld,addVias:b.localViasWorld})));
    const stats=audit(cfg,layout,patch);
    const check=required=>checkPackConnectivity({scene:cfg.clear,patch:{...patch,moveParts:layout.moveParts},
      placed:layout.placed,required,rules:{constraints:cfg.constraints}}).report;
    const rights=check(rec.required);
    const cross=check(boundary);
    if (mode!=='legacy') {
      for (const key of ['addTracks','addVias']) {
        const shapes=xs=>xs.map(t=>JSON.stringify(t)).sort();
        assert.deepEqual(shapes(patch[key]),shapes(copper[key]));
      }
      assert.equal(stats.retained,rec.report.retained_connections);
      assert.equal(rights.status,'verified');
      assert.equal(cross.status,'verified');
      assert.equal(f.summary.droppedNets.length,0);
      assert(stats.safe);
      if (mode==='split') assert(f.summary.budget.batches.length>1);
    }
    rows[mode]={filter_ms,retained:stats.retained,display:stats.display_nets,cross:boundary.length-cross.failed_nets.length,
      promised:rights.status,dropped:f.summary.droppedNets.length,budget:f.summary.budget,shorts:stats.shorts,reopened:stats.reopened,sealed:stats.sealed};
  }
  return rows;
}
const result={clock:[],example:[]};
for (const i of [0,1]) {
  const dir=path.join(root,'interfaces-b'+i);
  result.clock.push(replay(clock,dir,read(path.join(dir,'repair.json')).best.id));
  const tinyDir=path.join(root,'ex-final'),ws=path.join(tinyDir,i+'-controller');
  const control=loadControl(ws,read(path.join(tinyDir,'report.json')).runs[i].controller.controller);
  result.example.push(replay(tiny,ws,control.best.checkpoint_id));
}
console.log(JSON.stringify(result,null,2));
