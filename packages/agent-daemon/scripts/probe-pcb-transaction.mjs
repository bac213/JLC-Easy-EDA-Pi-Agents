#!/usr/bin/env node
// A fresh headless project only. This probe cannot be aimed at an existing PCB or GUI session.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { tsImport } from 'tsx/esm/api';
import { bundle } from './pcb-bundle.mjs';

// Serialized into the scratch editor; no user-supplied code, board data or target IDs.
async function experiment(eda, layout, { project, name, reopen, mixed }) {
  function check(ok, why) { if (!ok) throw Error(why); }
  const p = await eda.dmt_Project.getCurrentProjectInfo();
  check(project && p?.uuid === project && p.friendlyName === name, 'wrong project');
  const pcbs = await eda.dmt_Pcb.getAllPcbsInfo(), q = pcbs[0], editor = eda.dmt_EditorControl;
  check(pcbs.length === 1 && q.name === 'PCB1' && q.parentProjectUuid === project, 'not fresh');
  const tab = await editor.openDocument(q.uuid);
  check(tab && await editor.waitForDocumentReady(tab, 10000), 'not ready');
  const target = { project, pcb:q.uuid, tab }, guard = () => layout.assertCanvas(eda, target);
  await guard();
  const components = eda.pcb_PrimitiveComponent;
  if (reopen) {
    check(reopen.pcb === q.uuid, 'PCB identity changed');
    const ids = (await components.getAll()).map(c => c.getState_PrimitiveId()).sort();
    check(JSON.stringify(ids) === JSON.stringify(reopen.ids), 'components did not persist');
    check(await eda.pcb_SelectControl.doSelectPrimitives(ids), 'reselect failed');
    const pending = await layout.preview(eda);
    check(pending.plan.moves.length === 2, 'reopened fixture does not produce two moves');
    check(pending.scene.parts.find(c=>c.ref==='R2').rotation===180, 'angle did not persist');
    return { reopened:true, rotationPersisted:true, previewCount:pending.plan.moves.length };
  }
  check(!(await components.getAll()).length, 'nonempty');
  const polygon = await eda.pcb_MathPolygon.createPolygon(['R',0,0,1800,1800,0,0]);
  check(polygon && await eda.pcb_PrimitivePolyline.create('', 11, polygon, 5), 'outline');
  if (mixed) {
    // Real stock geometry, synthetic signal assignments. Not a functional circuit.
    const libraryUuid = await eda.lib_LibrariesList.getSystemLibraryUuid();
    const ids = [], items = new Map();
    const signals = [0,6,12,18,24,30,36,42];
    for (let i=-1; i<signals.length; i++) {
      const anchor=i===-1, code=anchor?'C8734':i%2?'C1525':'C25804';
      const ref=anchor?'U1':(i%2?'C':'R')+(i+1);
      if (!items.has(code)) items.set(code,await eda.lib_Device.getByLcscIds(code));
      const uuid=items.get(code)?.uuid;
      check(libraryUuid && uuid, 'system library unavailable: '+code);
      await guard();
      const c=await components.create({libraryUuid,uuid},1,anchor?900:2200+i*200,-900,0);
      const id=c.getState_PrimitiveId(); ids.push(id);
      await components.modify(id,{designator:ref});
      const pins=await components.getAllPinsByPrimitiveId(id);
      check(pins?.length===(anchor?48:2), 'unexpected pin count: '+code+' '+pins?.length+' '+items.get(code)?.name);
      for (const j of anchor?signals:[0,1]) {
        const pin=pins[j].toAsync();
        pin.setState_Net(anchor?'LAB'+j:j?'GND':'LAB'+signals[i]);
        await pin.done();
      }
    }
    await guard();
    const outline=(await eda.pcb_PrimitivePolyline.getAll(undefined,11))[0].getState_PrimitiveId();
    check(await eda.pcb_SelectControl.doSelectPrimitives([ids[0],outline]),'mixed selection');
    const scene=await layout.readScene(eda,target);
    const {initial,score,scope}=layout.comparePeripherals(scene,[]);
    check(scope.single && scope.outline && scope.links.length===8,'single anchor + outline not recognized');
    check(score.count===8 && score.turns>0,'mixed placement: '+JSON.stringify(score));
    check(await eda.pcb_Document.save(),'mixed save');
    return {pcb:q.uuid,ids,scene,initial,score};
  }
  // Use three copies of one stock two-terminal footprint. U1 is a test anchor, not a real IC.
  const item = await eda.lib_Device.getByLcscIds('C25804');
  const libraryUuid = await eda.lib_LibrariesList.getSystemLibraryUuid();
  check(libraryUuid && item?.uuid, 'system library unavailable');
  const ids = [];
  for (const [ref,x,y] of [['U1',900,-900],['R1',2500,-600],['R2',2500,-900]]) {
    await guard();
    const c = await components.create({ libraryUuid, uuid:item.uuid }, 1, x, y, 0);
    const id = c.getState_PrimitiveId();
    ids.push(id);
    await components.modify(id, { designator:ref });
    const pins = await components.getAllPinsByPrimitiveId(id);
    check(pins?.length === 2, 'not two pins');
    for (let i=0; i<2; i++) {
      const pin = pins[i].toAsync();
      pin.setState_Net(ref === 'U1' ? 'SIG'+i : i ? 'GND' : ref === 'R1' ? 'SIG0' : 'SIG1');
      await pin.done();
    }
  }
  await guard();
  const select = () => eda.pcb_SelectControl.doSelectPrimitives(ids);
  check(await select(), 'cannot select');
  const stale = await layout.preview(eda);
  check(stale.plan.moves.length === 2, 'expected two signals: ' + JSON.stringify(stale.plan.skipped));
  await guard();
  await components.modify(ids[1], { x:2600 });
  const initial = await layout.readScene(eda,target);
  for (const turn of [90,180,270]) {
    await guard();
    const group = (await eda.pcb_Document.beginCommandGroup('pose lab')).groupId;
    check(group, 'pose group missing');
    await components.modify(ids[1], { x:400, y:-400, rotation:turn });
    layout.verifyReadback(initial, await layout.readScene(eda,target), {
      moves: [{ id:ids[1], turn, dxNm:-2200*25400, dyNm:200*25400 }] });
    await guard();
    check(await eda.pcb_Document.rollbackCommandGroup(group), 'angle rollback failed');
    check(JSON.stringify(initial)===JSON.stringify(await layout.readScene(eda,target)), 'angle rollback mismatch');
  }
  await guard();
  await components.modify(ids[2], { rotation:180 });
  const baseline = await layout.readScene(eda,target);
  const unchanged = async () => check(JSON.stringify(baseline) === JSON.stringify(await layout.readScene(eda,target)), 'baseline mismatch');
  async function expectFailure(pending, message) {
    let error;
    try { await pending.confirm(); } catch (e) { error = String(e); }
    check(error?.includes(message), 'unexpected failure mode: '+error);
    await unchanged();
  }
  await expectFailure(stale, '过期');
  // Throw AFTER the first real modification. The production rollback must restore it.
  const fault = { dmt_SelectControl:eda.dmt_SelectControl, dmt_Pcb:eda.dmt_Pcb, sys_FileManager:eda.sys_FileManager,
    pcb_SelectControl:eda.pcb_SelectControl, pcb_PrimitivePolyline:eda.pcb_PrimitivePolyline,
    pcb_Document:eda.pcb_Document, pcb_Primitive:eda.pcb_Primitive, pcb_PrimitiveComponent:{
      getAll:() => components.getAll(), get:id => components.get(id),
      async modify(id,patch) {
        await components.modify(id,patch);
        const c = await components.get(id);
        check(Math.abs(c.getState_X() - patch.x) < 0.0002, 'fault injection did not move part');
        throw Error('after-first-move');
      },
    } };
  await expectFailure(await layout.preview(fault), '已整组回滚并核验。Error: after-first-move');
  const {best,score} = layout.comparePeripherals(baseline);
  check(score.turns>0, 'expected a rotated winner: '+JSON.stringify(score));
  const rotatedFirst = {...best,moves:[...best.moves].sort((a,b)=>Number(!!b.turn)-Number(!!a.turn))};
  await expectFailure({ confirm:()=>layout.writeCheckedGroup(fault,baseline,rotatedFirst) },
    '已整组回滚并核验。Error: after-first-move');
  const pending = await layout.preview(eda);
  check(await pending.confirm() === 2, 'missing moves');
  await guard();
  // Test ONLY: this fresh headless editor has no competing writers. Never do this in the extension.
  check(await eda.pcb_Document.undoLastCommandGroup(), 'undo failed');
  await guard();
  await select();
  await unchanged();
  await guard();
  check(await eda.pcb_Document.save(), 'scratch save failed');
  return { turnsTested:[90,180,270], rotatedWinner:score.turns, staleRejected:true, rollbackVerified:true, committed:2, undoVerified:true, pcb:q.uuid, ids:ids.sort() };
}
function cli(args, input) {
  let raw;
  try { raw = execFileSync('lceda-pro', args, { input, windowsHide:true, encoding:'utf8', timeout:100000, maxBuffer:4e6 }); }
  catch (e) { raw = e.stdout || e.stderr; if (!raw) throw e; }
  const result = JSON.parse(raw.trim());
  if (!result.ok) throw Error(result.error?.message ?? 'CLI failure');
  return result.value;
}
async function run() {
  const mixed = process.argv.length === 3 && process.argv[2] === '--mixed';
  if (!mixed && process.argv.length !== 2) throw Error('Only --mixed is supported');
  const code = await bundle(new URL('./pcb-isolated.mjs', import.meta.url));
  const name = 'PiLayout-' + randomUUID().slice(0,12);
  const root = new URL('../../../tmp/', import.meta.url), dir = new URL(name+'.eprj3/',root);
  const file = fileURLToPath(new URL(name+'.eprj3',dir));
  await mkdir(root,{recursive:true});
  await mkdir(dir);
  await writeFile(file, JSON.stringify({name, uuid:randomUUID().replaceAll('-',''),
    profile:{boards:{},schematics:{},sheets:{},pcbs:{},panels:{}}}), {flag:'wx'});
  console.log('Isolated fixture:',file);
  const sessions = () => cli(['session','list']).filter(s => s.headless === true && s.origin === 'cli' &&
    s.status === 'alive' && s.path === file && s.sessionId);
  // Exercise the production daemon path against this one generated session only.
  // Map its headless flag at the test boundary, never in the production service.
  async function externalReview(sid, baseline) {
    const { CliMcpTransport } = await tsImport('../src/bridge/cliTransport.ts', import.meta.url);
    const { createPcbLayout } = await tsImport('../src/pcb/layoutService.ts', import.meta.url);
    const mcp = new CliMcpTransport();
    const service = createPcbLayout({async callCliCommand(path, input, timeout) {
      const match = sessions().find(s => s.sessionId === sid);
      if (!match) throw Error('scratch session gone');
      if (path === 'session.list') return [{ ...match, headless:false }];
      if (path !== 'invoke' || input.session !== sid) throw Error('wrong command');
      const guard = `const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
        if(d?.uuid!==${JSON.stringify(baseline.pcb)})throw Error('wrong scratch board');`;
      return mcp.callCliCommand(path, { ...input,code:guard+'\n'+input.code }, timeout);
    }}, fn => fn());
    try {
      let review = await service({action:'preview',session:sid,compare:true,discover:true});
      if (mixed) {
        const ref=review.scope.links[0].ref;
        const partial=await service({action:'toggle',ticket:review.ticket,ref});
        if (partial.review.moves.length!==7) throw Error('toggle did not narrow discovery');
        review=await service({action:'toggle',ticket:partial.ticket,ref});
      }
      if (!review.translation || !review.review.moves.some(m=>m.to!==undefined) || !review.ticket || review.review?.moves.length !== (mixed?8:2)) throw Error('missing external preview');
      const result = await service({action:'confirm',ticket:review.ticket,choice:'best'});
      if (result.count !== (mixed?8:2)) throw Error('missing confirmation');
      return review.review;
    } finally { mcp.dispose(); }
  }
  async function phase(reopen) {
    let sid;
    try {
      const open = cli(['open','--path',file,'--headless','true']);
      if (!open.sessionId || open.headless !== true || open.path !== file) throw Error('not our scratch session');
      sid = open.sessionId;
      let project;
      function invoke(script) {
        if (!sessions().some(s => s.sessionId === sid)) throw Error('wrong session');
        return cli(['invoke','--session',sid,'--code-file','-','--args',JSON.stringify({name,project,reopen,mixed}),'--timeout','90000'],script);
      }
      for (let i=0; i<30 && !project; i++) {
        project = invoke(`const pr=eda.dmt_Project,p=await pr.getCurrentProjectInfo();
          return p?.uuid && p.friendlyName===__CLI__.args.name && await pr.waitForReady(p.uuid,3000) ? p.uuid : null;`);
        if (!project) await sleep(300);
      }
      if (!project) throw Error('not ready');
      const result = invoke(`${code}\nreturn await (${experiment.toString()})(eda,piLayout,__CLI__.args);`);
      if (mixed) {
        const review = await externalReview(sid,result);
        const after = invoke(`${code}
          const target=${JSON.stringify(result.scene.target)};
          await piLayout.assertCanvas(eda,target);
          if (!await eda.pcb_Document.undoLastCommandGroup()) throw Error('mixed undo failed');
          return await piLayout.readScene(eda,target);`);
        if (JSON.stringify(after)!==JSON.stringify(result.scene)) throw Error('mixed undo mismatch');
        await writeFile(new URL(name+'.review.json',root),JSON.stringify(review),{flag:'wx'});
        await writeFile(new URL(name+'.scene.json',root),JSON.stringify({version:1,discover:true,scene:after}),{flag:'wx'});
        return {initial:result.initial,score:result.score,singleAndOutline:true,toggleVerified:true,externalApplyAndUndo:true};
      }
      if (reopen && result?.reopened) {
        const review = await externalReview(sid, reopen);
        const verifyUndo = invoke(`const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
          if(d?.uuid!==__CLI__.args.reopen.pcb || d.parentProjectUuid!==__CLI__.args.project)throw Error('wrong PCB');
          if(!await eda.pcb_Document.undoLastCommandGroup())throw Error('undo failed');
          return (await eda.pcb_PrimitiveComponent.getAll()).map(p=>[p.getState_Designator(),p.getState_X(),p.getState_Y(),p.getState_Rotation()]).sort();`);
        if (JSON.stringify(verifyUndo) !== JSON.stringify([['R1',2600,-600,0],['R2',2500,-900,180],['U1',900,-900,0]])) {
          throw Error('external undo mismatch');
        }
        await writeFile(new URL(name+'.review.json',root),JSON.stringify(review),{flag:'wx'});
        result.externalApplyAndUndo = true;
      }
      if (!reopen && result?.undoVerified) {
        let persisted = false;
        for (let i=0; i<50 && !persisted; i++) {
          const text = await readFile(new URL('pcb/PCB1.epcb2',dir),'utf8').catch(() => '');
          persisted = text.includes(result.pcb) && result.ids.every(id => text.includes(id));
          if (!persisted) await sleep(200);
        }
        if (!persisted) throw Error('scratch save did not converge');
      }
      return result;
    } finally {
      // open can time out after creating a renderer. Only clean up a uniquely matched scratch session.
      const owned = sessions().filter(s => !sid || s.sessionId === sid);
      if (owned.length === 1) cli(['session','close','--session',owned[0].sessionId,'--destroy','true']);
    }
  }
  const result = await phase();
  if (mixed && result?.externalApplyAndUndo) return console.log(result);
  if (!result?.undoVerified) throw Error('missing verification');
  console.log(result);
  const persisted = await phase(result);
  if (!persisted?.reopened) throw Error('missing reopen verification');
  console.log(persisted);
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
