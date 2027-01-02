// Check deliverability under the existing inheritance limit. No EDA writes.
// Every batch is a set of complete nets, including both halves of any seam.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { filterSafeInheritedCopper } from '../dist/pcb/moduleBlock.js';
import { combine } from '../dist/pcb/block-first/jointEscape.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { readJoint } from '../dist/pcb/block-first/jointCheckpoint.js';
import { loadControl } from '../dist/pcb/block-first/sandboxController.js';
import { clockInput } from './whole-board-input.mjs';
import { audit } from './whole-board-trials.mjs';

export function partitionCopper(copper,limit=2400) {
  const sizes=new Map();
  for (const v of copper.addVias) sizes.set(v.net,0);
  for (const t of copper.addTracks)
    sizes.set(t.net,(sizes.get(t.net)??0)+t.pointsMm.length-1);
  const batches=[];
  for (const [net,size] of [...sizes].sort(([a],[b])=>a.localeCompare(b,'en'))) {
    assert(size<=limit,'Cannot split a net to fit the inheritance limit');
    if (!batches.length||batches.at(-1).size+size>limit) batches.push({size:0,nets:new Set()});
    batches.at(-1).nets.add(net);
    batches.at(-1).size+=size;
  }
  return batches;
}

export function verifyBatches(cfg,record) {
  assert.equal(cfg.summary.snapshot,record.stamp);
  const layout=cfg.layout(true);
  assert.deepEqual(record.poses,layout.placed.map(b=>({blockId:b.blockId,partsWorld:b.partsWorld})));
  const all=combine(record.bundles.map(b=>b.copper));
  const before=audit(cfg,layout,all);
  assert(before.safe && before.retained===record.report.retained_connections);
  let scene=layout.world;
  const summary=[],merged=[],promised=[];
  for (const {size,nets} of partitionCopper(all)) {
    const placedBlocks=layout.placed.map(b=>{
      const own=combine(record.bundles.filter(t=>t.blockId===b.blockId).map(t=>t.copper));
      return {...b,localTracksWorld:own.addTracks.filter(t=>nets.has(t.net)),localViasWorld:own.addVias.filter(t=>nets.has(t.net))};
    });
    const out=filterSafeInheritedCopper({scene,placedBlocks,boardBoundsNm:scene.board,boardPolygonNm:scene.boardPolygon,
      boardHolesNm:scene.boardHoles,clearanceMm:.15});
    assert.deepEqual(out.summary.droppedNets,[]);
    const patch=combine(out.placedBlocks.map(b=>({addTracks:b.localTracksWorld,addVias:b.localViasWorld})));
    const required=record.required.filter(g=>nets.has(g.net));
    assert.equal(required.length,nets.size);
    promised.push(...required);
    const inc=checkPackConnectivity({scene,placed:layout.placed,patch,required:promised,rules:{constraints:cfg.constraints}});
    assert.equal(inc.report.status,'verified',JSON.stringify(inc.errors));
    assert.equal(inc.candidate.reopened.length,0);
    scene=inc.candidate.after.scene;
    merged.push(patch);
    const score=audit(cfg,layout,combine(merged));
    assert(score.safe && score.retained===inc.report.retained_connections);
    summary.push({segments:size,nets:nets.size,cumulative:score.retained,reopened:inc.candidate.reopened.length,
      shorts:score.shorts,sealed:score.sealed});
  }
  const combined=combine(merged);
  const shapes=xs=>xs.map(t=>JSON.stringify(t)).sort();
  assert.deepEqual(shapes(combined.addTracks),shapes(all.addTracks));
  assert.deepEqual(shapes(combined.addVias),shapes(all.addVias));
  assert.equal(summary.at(-1).cumulative,before.retained);
  return summary;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [source,dir,index]=process.argv.slice(2);
  const cfg=clockInput(path.resolve(source));
  const repaired=index===undefined;
  const name=repaired?'repair.json':'report.json';
  const data=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
  const workspace=repaired?dir:path.join(dir,index+'-controller');
  const id=repaired?data.best.id:loadControl(workspace,data.runs[Number(index)].controller.controller).best.checkpoint_id;
  const batches=verifyBatches(cfg,readJoint(workspace,id,'offline'));
  console.log(JSON.stringify({id,batches}));
}
