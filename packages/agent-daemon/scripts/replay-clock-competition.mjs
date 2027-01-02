// V47 offline competition. Use the archived six blocks, not the regrouped signal-only fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createBlockFirstService} from '../dist/pcb/block-first/service.js';
import {digest} from '../dist/pcb/block-first/routingMetrics.js';
import {clockInput} from './whole-board-input.mjs';
import {shutdownNeuralModels} from '../dist/ml/modelRegistry.js';
import {packNonRectModuleBlocksWithMacroPrior as pack} from '../dist/pcb/blockMacroPacker.js';
import {checkPackConnectivity} from '../dist/pcb/block-first/packConnectivity.js';
import {appendCopper} from '../dist/pcb/block-first/jointEscape.js';
import {validatePcbPatchOffline} from '../dist/pcb/pcbPatch.js';

const [root, profile='edge', ms='30000']=process.argv.slice(2);
assert(root && ['edge','steps','default','service','compact','recovery'].includes(profile), 'Expected snapshot and edge|steps|default|service|compact|recovery');
const budget_ms=Number(ms);
assert(Number.isInteger(budget_ms) && budget_ms>=2000 && budget_ms<=90000);
const cfg=clockInput(path.resolve(root));
const dir=path.join(root,'.eda-agent','pcb-blocks');
const blocks=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(fs.readFileSync(path.join(dir,f))));
const owner=new Map(blocks.flatMap(b=>b.refs.map(r=>[r,b.blockId])));
const nets=cfg.nets.filter(n=>new Set(cfg.expected.get(n).map(p=>owner.get(p.split('.')[0]))).size>1).sort();
assert.equal(nets.length,50);
const {brief,constraints,clear:scene,expected,layers,workspaceDir}=cfg;
const input={nets,budget_ms,brief,constraints,expected,layers,workspaceDir,contour:true};
const settings=profile==='steps'?{steps:30}:profile==='edge'?{edgeClearanceMm:2}:
  profile==='compact'?{edgeClearanceMm:2,steps:55}:{};
async function serviceTrial() {
  const parent=path.resolve(os.tmpdir());
  const tmp=fs.mkdtempSync(path.join(parent,'clock-competition-'));
  try {
    for (const entry of ['pcb-brief.yaml','pcb-constraints.yaml','modules','pcb-blocks']) {
      fs.cpSync(path.join(root,'.eda-agent',entry),path.join(tmp,'.eda-agent',entry),{recursive:true});
    }
    const open=()=>createBlockFirstService({toolStore:{registerBuiltins(){}},
      patchService:{resolveLockedRefs:()=>new Set(),applyPatch:()=>assert.fail('Unexpected live write')}});
    const base={workspaceDir:tmp,sceneOverride:scene,include_local_copper_visual:false};
    let p=await open().packBlocks({...base,options:profile==='service'?{edgeClearanceMm:2}:{},
      routing_control:{max_trials:2},joint_escape:{nets,budget_ms,layers}});
    let c=p.diagnostics.routing_control;
    const first=c.current;
    if (profile==='recovery' && !c.best && c.next==='inset_blocks') {
      assert(!p.applied && !p.staged_id);
      p=await open().packBlocks({...base,routing_control:{action:'advance',control_id:c.control_id}});
      c=p.diagnostics.routing_control;
      assert.equal(c.current.action,'inset_blocks');
    }
    assert(!p.staged_id && !p.applied);
    assert(c.best,JSON.stringify(c.current));
    const replay=await open().packBlocks({...base,routing_control:{action:'restore',control_id:c.control_id}});
    assert(!replay.staged_id && !replay.applied && replay.diagnostics.routing_control.restored);
    assert.equal(digest(replay.patch),digest(p.patch));
    assert.deepEqual(replay.diagnostics.routing_control.best.score,c.best.score);
    assert.deepEqual(p.diagnostics.joint_escape.layers,layers);
    console.log(JSON.stringify({profile,budget_ms,layers,nets:nets.length,ok:p.ok,summary:c.best.macro,
      score:c.best.score,contribution:c.macro,restored:true,patch:digest(p.patch),round:c.round,
      ...(profile==='recovery'?{initial:first.macro,action:c.best.action}:{})},null,2));
  } finally {
    if (path.dirname(tmp)===parent && path.basename(tmp).startsWith('clock-competition-'))
      fs.rmSync(tmp,{recursive:true,force:true});
  }
}
async function offlineTrial() {
  let result;
  const p=await pack(scene,blocks,{...settings,brief,constraints,assemblySides:constraints.assembly_sides},
    {probe:{input,accept:r=>{assert(!result);result=r;}}});
  const report={profile,settings,layers,nets:nets.length,connections:nets.reduce((s,n)=>s+expected.get(n).length-1,0),
    budget_ms,ok:p.ok,summary:p.macroPrior};
  if (result) {
    const {report:r,extras}=result;
    const patch=appendCopper(p.patch,extras);
    const valid=validatePcbPatchOffline(scene,patch,{minClearanceMm:.15});
    const audit=checkPackConnectivity({scene,patch,placed:p.placedBlocks,required:r.verified,rules:{constraints}});
    report.winner={verified_nets:r.verified.length,retained:r.retained_connections,
      errors:[...valid.errors,...audit.errors].slice(0,4),board_open:audit.report.after,
      unverified:r.unverified,unfinished:r.unfinished,attempts:r.attempts.map(a=>
        ({block:a.block,elapsed_ms:a.elapsed_ms,timeout:a.timeout,error:a.error}))};
    assert(valid.ok && !audit.errors.length,JSON.stringify(report.winner.errors));
    const row=p.macroPrior.decision.candidates.find(e=>e.style===p.macroPrior.styleChosen);
    assert.equal(row.board_open,report.winner.board_open);
    assert.equal(row.trial.retained,r.retained_connections);
    assert.equal(row.trial.budget_ms,Math.floor(budget_ms/2));
  }
  console.log(JSON.stringify(report,null,2));
}

try {
  if (profile==='service' || profile==='recovery') await serviceTrial();
  else await offlineTrial();
} finally {
  await shutdownNeuralModels({force:true});
}
