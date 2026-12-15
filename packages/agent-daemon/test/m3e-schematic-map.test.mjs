import assert from 'node:assert/strict';
import test from 'node:test';
import {tsImport} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const {captureSchematic,matchSchematic}=await tsImport('../src/pcb/schematicMap.ts',import.meta.url);

function fixture(){
  const scene=sample([[0,-3.5]]);
  const {project,pcb}=scene.target;
  const doc={documentType:1,parentProjectUuid:project,uuid:'page',tabId:'tab-sch'};
  const board={parentProjectUuid:project,pcb:{uuid:pcb,parentProjectUuid:project},
    schematic:{uuid:'sch',parentProjectUuid:project,page:[{uuid:'page',parentSchematicUuid:'sch'}]}};
  const components={};
  for (const p of scene.parts){
    p.uniqueId='uid-'+p.ref;
    p.addIntoBom=p.ref!=='R1';
    components[p.uniqueId]={props:{Designator:p.ref,'Add into BOM':p.addIntoBom?'yes':'no',
      'Convert to PCB':'yes','Channel ID':'$3I12',Private:'secret'},
      pinInfoMap:Object.fromEntries(p.pins.map(pin=>[pin.number,{net:pin.net,number:pin.number,name:'IN'}]))};
  }
  const state={boards:[board],doc,raw:{projectId:project,components},reads:0};
  const eda={dmt_SelectControl:{getCurrentDocumentInfo:()=>({...doc})},dmt_Board:{getAllBoardsInfo:()=>state.boards},
    sch_Netlist:{getNetlist(){state.reads++;state.during?.();return JSON.stringify(state.raw);}}};
  return {scene,eda,state,board};
}
test('schematic: validate parent board and active page before and after collection',async()=>{
  for(const change of [f=>f.state.doc.documentType=3,f=>f.state.doc.parentProjectUuid='other',
    f=>f.board.pcb.uuid='other',f=>f.state.doc.uuid='unrelated',f=>f.state.boards.push(f.board)]){
    const f=fixture();change(f);await assert.rejects(captureSchematic(f.eda,f.scene.target));assert.equal(f.state.reads,0);
  }
  for (const change of [s=>s.doc.tabId='different',s=>s.raw.projectId='wrong',s=>s.raw.components={}]) {
    const {state,scene,eda}=fixture();state.during=()=>change(state);
    await assert.rejects(captureSchematic(eda,scene.target));
  }
});
test('schematic: map by unique identity, verify pins and BOM, omit library metadata',async()=>{
  const {scene,eda}=fixture();
  const sch=await captureSchematic(eda,scene.target);
  assert.doesNotMatch(JSON.stringify(sch),/secret|Private/);
  const {matches,issues}=matchSchematic(scene,sch);
  assert.equal(matches.length,2);assert.deepEqual(issues,[]);
  const r=matches.find(c=>c.ref==='R1');
  assert.equal(r.addIntoBom,false);assert.equal(r.sheetIndex,3);
  assert.equal(r.pins[0].name,'IN');
  assert.throws(()=>matchSchematic(scene,{...sch,pcb:'other'}));
});
test('schematic: distinguish spare pin numbering from an actual connected pad mismatch',async()=>{
  const {scene,eda}=fixture(),sch=await captureSchematic(eda,scene.target);
  const part=scene.parts[1];
  part.pins.push({...part.pins[0]});
  sch.parts[1].pins.push({number:'3',net:'',name:''});
  assert.deepEqual(matchSchematic(scene,sch).issues,[{ref:'R1',reason:'联网脚一致，未联网脚号有差异'}]);
  part.pins[2].net='GND';
  assert.deepEqual(matchSchematic(scene,sch).issues,[{ref:'R1',reason:'脚号或网络不符'}]);
});
test('schematic: standalone probe runs against an existing page without editor actions',async()=>{
  const {bundle}=await import('../scripts/pcb-bundle.mjs');
  const script=await bundle(new URL('../src/pcb/schematicMap.ts',import.meta.url));
  assert.doesNotMatch(script,/openDocument|doSelectPrimitives|\.modify\(|\.save\(|sch_Drc|setNetlist|beginCommandGroup/);
  const {scene,eda}=fixture();
  const run=new Function('eda','target',script+'\nreturn piLayout.captureSchematic(eda,target);');
  const projected=JSON.parse(JSON.stringify(await run(eda,scene.target)));
  assert.equal(matchSchematic(scene,projected).matches.length,2);
  projected.parts.push({...projected.parts[0],ref:'U2'});
  const {issues}=matchSchematic(scene,projected);
  assert.deepEqual(issues,[{ref:'U1',reason:'身份重复'}]);
});
test('schematic: never use a matching designator as fallback for unknown, duplicate or conflicting identities',async()=>{
  for (const edit of [p=>delete p.uniqueId,p=>p.uniqueId='uid-U1',p=>p.uniqueId='new',p=>p.ref='renamed',
    p=>p.pins[0].net='OTHER',p=>p.pins[0].number='9',p=>p.addIntoBom=true]) {
    const {scene,eda}=fixture(),sch=await captureSchematic(eda,scene.target);
    edit(scene.parts[1]);
    const {issues,matches}=matchSchematic(scene,sch);
    assert.ok(issues.length);assert.ok(!matches.some(c=>c.ref==='R1'));
  }
});
