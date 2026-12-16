import { tsImport } from 'tsx/esm/api';
import assert from 'node:assert/strict';
import test from 'node:test';
const { preview, readScene } = await tsImport('../src/pcb/peripheralTransaction.ts', import.meta.url);
const { planPeripherals } = await tsImport('../src/pcb/peripheralPlan.ts', import.meta.url);
const { renderReview } = await tsImport('../src/pcb/peripheralView.ts', import.meta.url);

// Model the editor, not the transaction. All plan/preview/readback paths use readScene.
function fixture() {
  const state = { selection: ['U1', 'R1', 'C1'], tab: 'tab', pcb: 'pcb', project: 'p',
    header: true, source: ['R', 0, 0, 1800, 1800, 0, 0], extra: [],
    parts: [['U1', 900, -900, 'A', 'B'], ['R1', 2000, -600, 'A', 'GND'], ['C1', 2100, -800, 'B', 'VCC'],
      ['R9', 2400, -800, 'GND', 'VCC']].map(([id,x,y,n1,n2]) => ({ id,x,y,n1,n2,locked:id==='U1',group:0,layer:1 })) };
  const log = [];
  const box = (x,y,w,h) => ({ left:x-w, right:x+w, top:y+h, bottom:y-h });
  const component = c => ({ getState_PrimitiveId: () => c.id, getState_Designator: () => c.id,
    getState_AddIntoBom: () => c.bom, getState_UniqueId: () => c.uid,
    getState_Layer: () => c.layer, getState_Rotation: () => 180, getState_PrimitiveLock: () => c.locked,
    getState_X: () => c.x, getState_Y: () => c.y,
    getState_Pads: () => [c.n1,c.n2].map((net,i) => ({ net, primitiveId: 'p'+i, padNumber: String(i+1) })) });
  let saved;
  const info = () => ({ uuid: state.pcb, parentProjectUuid: state.project, tabId: state.tab, documentType: 3 });
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: info }, dmt_Pcb: { getCurrentPcbInfo: info },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: () => state.selection },
    pcb_PrimitivePolyline: { getAll: () => [{ getState_PrimitiveId: () => 'edge', getState_LineWidth: () => 4,
      getState_Polygon: () => ({ getSource: () => state.source }) }] },
    sys_FileManager: { getDocumentSource: () => [state.header ? '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb"}|' : '',
      ...state.parts.map(c => JSON.stringify({ type:'COMPONENT', id:c.id }) + '||' + JSON.stringify({ locked:c.locked,
        groupId:c.group, partitionId:'', attrs:{'Group ID':'','Reuse Block':''} }) + '|')].join('\n') },
    pcb_Primitive: { findPrimitives: ({cursor}) => {
      const rows = [{ primitiveId:'edge', type:'Region', layerId:11, bbox: box(900,-900,902,902) }, ...state.extra];
      for (const c of state.parts) {
        const r = c.id === 'U1' ? 200 : 32;
        rows.push({ primitiveId:c.id, type:'Component', layerId:c.layer, locked:c.locked, bbox:box(c.x,c.y,r,r) });
        for (const [i,p] of component(c).getState_Pads().entries()) rows.push({ primitiveId:c.id+p.primitiveId,
          type:'ComponentPad', layerId:c.layer, componentId:c.id, net:p.net, bbox:box(c.x+(i?1:-1)*(r-15),c.y,10,12) });
        rows.push({ primitiveId:c.id+'text', type:'Attribute', layerId:3, componentId:c.id, bbox:box(c.x,c.y+r,14,9) });
      }
      return { total:rows.length, items:cursor?rows.slice(5):rows.slice(0,5), hasMore: !cursor, nextCursor:cursor?undefined:'page2' };
    } },
    pcb_PrimitiveComponent: { getAll: () => state.parts.map(component), get: id => component(state.parts.find(c=>c.id===id)),
      modify(id,patch) {
        log.push(id); assert.deepEqual(Object.keys(patch), ['x','y']);
        Object.assign(state.parts.find(c=>c.id===id),patch);
        state.onModify?.(id);
      } },
    pcb_Document: {
      beginCommandGroup() { log.push('begin'); saved=structuredClone(state.parts); return {groupId:'owned'}; },
      commitCommandGroup(id) { assert.equal(id,'owned'); log.push('commit'); state.onCommit?.(); return !state.failCommit; },
      rollbackCommandGroup(id) { assert.equal(id,'owned'); log.push('rollback'); state.parts=saved;return true; },
    },
  };
  return { eda, log, state };
}

test('one selection, one explicit consent, one group; rendering and caller mutations cannot change the approved plan', async () => {
  const { eda,log,state }=fixture();
  const initial=structuredClone(state.parts);
  const pending=await preview(eda);
  assert.equal(pending.plan.moves.length,2);
  assert.deepEqual(log,[]);
  const drawing=renderReview(pending.scene,pending.plan);
  assert.match(drawing.svg,/U1/);assert.match(drawing.html,/R1\.1/);
  pending.plan.moves[0].id='U1';pending.scene.parts[0].xNm=123;
  const run=pending.confirm();await assert.rejects(pending.confirm(),/没有可执行/);
  assert.equal(await run,2);assert.deepEqual(log,['begin','C1','R1','commit']);
  assert.deepEqual(state.parts[0],initial[0]);assert.deepEqual(state.parts[3],initial[3]);
  for(const p of state.parts.slice(1,3)) assert.ok(p.x>0&&p.x<1800);
});
test('ownership: fixed, grouped, opposite side, board interior, shared supply and routed signal stay put', async () => {
  for (const change of [{locked:true},{group:1},{layer:2},{x:500},{n1:'VCC'},{n1:'B',n2:'A'}]) {
    const {eda,state}=fixture();Object.assign(state.parts[1],change);
    assert.deepEqual((await preview(eda)).plan.moves.map(m=>m.id),['C1']);
  }
  const {eda,state}=fixture();state.extra.push({primitiveId:'trace',layerId:1,type:'Line',net:'A',bbox:{left:10,right:20,top:-10,bottom:-20}});
  assert.deepEqual((await preview(eda)).plan.moves.map(m=>m.id),['C1']);
  state.selection=['R9','U1'];const pending=await preview(eda);await assert.rejects(pending.confirm(),/没有可执行/);
});
test('unsupported outline, missing metadata, extra edge, missing anchor, mixed selection and duplicate pages stop',async()=>{
  for (const change of [s=>s.source[6]=1,s=>s.header=false,s=>s.selection=['R1'],s=>s.selection.push('edge'),
    s=>s.extra.push({primitiveId:'x',layerId:11,type:'Arc',bbox:{left:0,right:10,top:0,bottom:-10}}),
    s=>s.extra.push({primitiveId:'R1'})]) {
    const {eda,state,log}=fixture();change(state);await assert.rejects(preview(eda));assert.deepEqual(log,[]);
  }
});
test('changing tab/project/selection, unrelated part, net or lock invalidates approval before any write',async()=>{
  for (const change of [s=>s.tab='t2',s=>s.project='p2',s=>s.pcb='pcb2',s=>s.selection.pop(),s=>s.parts[3].x++,
    s=>s.parts[0].n1='SIG',s=>s.parts[1].locked=true]) {
    const {eda,state,log}=fixture();const p=await preview(eda);change(state);await assert.rejects(p.confirm());assert.deepEqual(log,[]);
  }
});
test('mid-group error, unexpected edits or wrong pose roll back the exact group and verify baseline',async()=>{
  for(const change of [s=>{throw Error('injected')},s=>s.parts[3].x++,s=>s.parts[2].x++,s=>s.parts[1].n1='OTHER']) {
    const {eda,state,log}=fixture();const original=await readScene(eda);const p=await preview(eda);
    state.onModify=()=>change(state);await assert.rejects(p.confirm(),/已整组回滚并核验/);
    assert.deepEqual(await readScene(eda),original);assert.equal(log.at(-1),'rollback');assert.ok(!log.includes('commit'));
  }
});
test('lost target or unknown commit/post-commit state: never touch another canvas, retry or undo',async()=>{
  for(const change of [s=>s.onModify=()=>s.tab='other',s=>s.failCommit=true,s=>s.onCommit=()=>s.parts[2].x++]) {
    const {eda,state,log}=fixture();const p=await preview(eda);change(state);await assert.rejects(p.confirm(),/停手检查/);
    assert.ok(!log.includes('rollback'));assert.equal(log.filter(v=>v==='begin').length,1);
    await assert.rejects(p.confirm(),/没有可执行/);
  }
});
test('untrusted solver: id, grid, duplicate, overlap and mutated bounds rejected',async()=>{
  const scene=await readScene(fixture().eda);const good=planPeripherals(scene).moves[0];
  for(const bad of [()=>[{...good,id:'U1'}],()=>[{...good,dxNm:1}],()=>[good,good],()=>[{...good,dyNm:0,dxNm:0}],
    p=>{p.usable.maxXNm=1e12;return [{...good,dxNm:50800*2000}]}])assert.throws(()=>planPeripherals(scene,bad));
});
test('review escapes untrusted net labels',async()=>{
  const {eda,state}=fixture();state.parts[1].n1=state.parts[0].n1='<img src=x onerror=alert()>';
  const {scene,plan}=await preview(eda);const {html}=renderReview(scene,plan);assert.doesNotMatch(html,/<img/);assert.match(html,/&lt;img/);
});

test('bundled menu + private iframe bridge: close and untrusted clicks cannot authorize; one trusted click commits once', async()=>{
  const {bundle}=await import('../scripts/pcb-bundle.mjs');
  const {runInNewContext}=await import('node:vm');
  const {readFile}=await import('node:fs/promises');
  const root=new URL('../../../scripts/pcb-copilot/',import.meta.url);
  const entry=await bundle(new URL('index.js',root),'edaEsbuildExportName');
  assert.doesNotMatch(entry,/undoLastCommandGroup|\.save\(|sys_ExternalApi|doSelectPrimitives|\.openDocument\(/);
  const readonly=await bundle(new URL('../scripts/pcb-review.mjs',import.meta.url));
  assert.doesNotMatch(readonly,/solvePeripherals|renderReview|beginCommandGroup|\.modify\(|doSelectPrimitives|\.save\(/);
  const bridge=await readFile(new URL('bridge.js',root),'utf8');
  const {eda,log}=fixture();const callbacks=new Map();let elements, options;
  eda.sys_MessageBus={
    subscribeOnce(topic,cb){callbacks.set(topic,cb);return {cancel:()=>callbacks.delete(topic)};},
    publish(topic,msg){const cb=callbacks.get(topic);callbacks.delete(topic);cb?.(msg);},
  };
  eda.sys_IFrame={
    openIFrame(path,w,h,id,props){
      assert.equal(path,'/iframe/index.html');options=props;
      elements={status:{},apply:{disabled:true},cancel:{},review:{}};
      runInNewContext(bridge,{eda:{sys_MessageBus:eda.sys_MessageBus,sys_IFrame:eda.sys_IFrame},
        document:{getElementById:id=>elements[id]},setTimeout,clearTimeout});
      return true;
    },
    closeIFrame(){options.buttonCallbackFn('close');},
  };
  const menu=runInNewContext(entry+';edaEsbuildExportName',{eda});
  await menu.reviewSelection();assert.match(elements.review.innerHTML,/R1\.1/);
  elements.apply.onclick({isTrusted:false});await elements.cancel.onclick();assert.deepEqual(log,[]);
  await menu.reviewSelection();elements.apply.onclick({isTrusted:true});elements.apply.onclick({isTrusted:true});
  assert.equal(options.onBeforeCloseCallFn(),false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(log,['begin','C1','R1','commit']);assert.match(elements.status.textContent,/回读核验/);
  assert.equal(options.onBeforeCloseCallFn(),true);
});

// M3c runs the actual CLI bundles against the editor fixture. No automatic
// evalScript retry, editor-side solver or caller-supplied placement is allowed.
async function desktopFixture() {
  await import('../scripts/build-pcb-canvas.mjs');
  const {createPcbLayout}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
  const f=fixture();
  const calls=[];
  const sessions=[{sessionId:'gui',status:'alive',headless:false,title:'Board A'},
    {sessionId:'test',status:'alive',headless:true},{sessionId:'closed',status:'closed',headless:false}];
  const cli={async callCliCommand(path,input){
    if(path==='session.list')return sessions;
    assert.equal(path,'invoke');assert.equal(input.session,'gui');
    const {code,args}=input;
    assert.doesNotMatch(code,/solvePeripherals|undoLastCommandGroup|\.save\(|doSelectPrimitives|openDocument|renderReview/);
    if(code.includes('piLayout.capture(') || code.includes('piLayout.copper(')) {
      assert.doesNotMatch(code,/\.modify\(|beginCommandGroup/);
      calls.push(code.includes('piLayout.copper(')?'copper':'capture');
    } else {
      calls.push('apply');f.state.beforeApply?.(args);
    }
    const invoke=new Function('eda','__CLI__',`return (async()=>{${code}\n})();`);
    const result=await invoke(f.eda,{args:structuredClone(args)});
    if(typeof result==='number' && f.state.loseReply)throw Error('transport timeout');
    return structuredClone(result);
  }};
  const dispatch=createPcbLayout(cli,fn=>fn());
  return {...f,calls,sessions,dispatch,load:()=>dispatch({action:'preview',session:'gui',tab:'tab'})};
}

test('explicit placement outside automatic reach survives daemon replay and the actual CLI apply bundle',async()=>{
  const {dispatch,log}=await desktopFixture();
  const first=await dispatch({action:'preview',session:'gui',compare:true,discover:true});
  // The editor fixture supports translation only. Explicitly restore the
  // captured orientation while dragging the auto-rotated part.
  const part=first.review.moves.find(m=>m.ref==='R1');
  const edit={kind:'move',ref:'R1',rightMm:0,upMm:17,...(part.to!==undefined?{turn:(part.from-part.to+360)%360}:{})};
  const trial=await dispatch({action:'adjust',stage:false,edit,ticket:first.ticket});
  const next=await dispatch({action:'adjust',stage:true,edit,ticket:first.ticket});
  assert.deepEqual(next.review,trial.review);
  assert.ok(next.review.moves.find(m=>m.ref==='R1').mm>16);
  assert.deepEqual(log,[]);
  const cmd={action:'confirm',ticket:next.ticket,...(next.translation?{choice:'best'}:{})};
  await assert.rejects(dispatch({...cmd,explicit:true}),/额外/);
  await dispatch(cmd);
  assert.deepEqual(log,['begin','C1','R1','commit']);
});
test('desktop copper bundle verifies native pads and rules twice; stale or special pads are not accepted',async()=>{
  const {eda,state,dispatch,calls,log}=await desktopFixture();
  const defaults={unit:'mm',isSetDefault:true};
  const track={...defaults,form:{status:1,data:{1:{minValue:.127,defaultValue:.254,maxValue:1}}}};
  const spacing={...defaults,column:['Track'],row:['Track','SMD Pad','Board Outline'],status:0,
    tables:{1:{status:1,content:[[.12],[.15],[.3]]}}};
  let reads=0,unstable=false,special=false;
  eda.pcb_Drc={
    getCurrentRuleConfiguration:()=>{reads++;
      if(unstable && !(reads%2))track.form.data[1].defaultValue=.25;
      return {config:{Physics:{Track:{track}},Spacing:{'Safe Spacing':{spacing}}}};
    },
    getRegionRules:()=>[],getAllDifferentialPairs:()=>[],getAllNetClasses:()=>[],
    getAllEqualLengthNetGroups:()=>[],getAllPadPairGroups:()=>[],
    getNetByNetRules:()=>({'Safe Spacing':[],'Creepage Distance':[]}),
    getNetRules:()=>['A','B'].map(name=>({name,type:'net',Track:'default','Safe Spacing':'default'}))
  };
  eda.pcb_PrimitiveLine={getAll:()=>[]};
  eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId=id=>{
    const c=state.parts.find(c=>c.id===id);
    return [c.n1,c.n2].map((net,i)=>({
      getState_PrimitiveId:()=>id+'p'+i,getState_Net:()=>net,getState_PadNumber:()=>String(i+1),
      getState_Layer:()=>1,getState_X:()=>c.x+(i?1:-1)*(id==='U1'?185:17),getState_Y:()=>c.y,
      getState_Rotation:()=>0,getState_Pad:()=>['RECT',20,24,0],getState_Hole:()=>null,
      getState_SpecialPad:()=>special && id==='R1'?[{}]:[],
    }));
  };
  const base=await dispatch({action:'preview',session:'gui',compare:true,discover:true});
  const ask=()=>dispatch({action:'copper',ticket:base.ticket,choice:'best'});
  const first=await ask();
  assert.equal(reads,2);
  assert.equal(first.segments.filter(t=>t.status==='proposed').length,2);
  special=true;
  assert.equal((await ask()).segments.find(t=>t.toRef==='R1').status,'unsupported');
  unstable=true;
  await assert.rejects(ask(),/规则/);
  state.parts[0].x++;
  await assert.rejects(ask(),/变化/);
  assert.deepEqual(calls,['capture','copper','copper','copper','copper']);
  assert.deepEqual(log,[]);
});
test('CLI bundle validates assembly rules as part of the digest before writing the approved group',async()=>{
  for(const tamper of [true,false]){
    const {dispatch,calls,log,state}=await desktopFixture();
    const first=await dispatch({action:'preview',session:'gui',compare:true,discover:true});
    const next=await dispatch({action:'clearance',ticket:first.ticket,ref:'U1',edges:[0,1.5,0,1]});
    assert.deepEqual(calls,['capture']);
    assert.equal(next.review.moves.length,2);
    assert.equal(next.review.assembly[0].bounds.maxXNm,next.review.anchor.bounds.maxXNm+1500000);
    if(tamper) state.beforeApply=({plan})=>{plan.assembly[0].edges[0]=5};
    const run=dispatch({action:'confirm',ticket:next.ticket,...(next.translation?{choice:'translation'}:{})});
    if(tamper) {
      await assert.rejects(run,/摘要/);
      assert.deepEqual(log,[]);
    }else{
      assert.deepEqual(await run,{count:2});
      assert.deepEqual(log,['begin','C1','R1','commit']);
    }
  }
});
test('Pinion gets only local geometry, confirmation is single-use and locked to an explicit GUI session',async()=>{
  const {dispatch,calls,log,load}=await desktopFixture();
  assert.deepEqual(await dispatch({action:'sessions'}),{sessions:[{id:'gui',title:'Board A'}]});
  await assert.rejects(dispatch({action:'preview',session:'test'}),/窗口已关闭/);
  await assert.rejects(dispatch({action:'preview',session:'gui',tab:'other'}),/已切换/);
  const {review,ticket}=await load();assert.equal(review.moves.length,2);
  assert.doesNotMatch(JSON.stringify(review),/DOCHEAD|R9|dxNm|dyNm|groupId|project/);
  assert.deepEqual(log,[]);assert.deepEqual(calls,['capture','capture']);
  review.moves[0].bounds.minXNm=Infinity;
  await assert.rejects(dispatch({action:'confirm',ticket,moves:[]}),/额外参数/);
  const request={action:'confirm',ticket};const first=dispatch(request);
  await assert.rejects(dispatch(request),/已使用/);
  assert.deepEqual(await first,{count:2});assert.deepEqual(log,['begin','C1','R1','commit']);
  assert.deepEqual(calls,['capture','capture','capture','apply']);
});
test('refresh, cancel, source-only edits and session replacement all invalidate the old preview',async()=>{
  const {dispatch,load,log,eda,sessions}=await desktopFixture();
  const confirm=ticket=>dispatch({action:'confirm',ticket});
  const first=await load(),next=await load();await assert.rejects(confirm(first.ticket),/已使用/);
  await dispatch({action:'cancel',ticket:next.ticket});await assert.rejects(confirm(next.ticket),/已使用/);
  const pending=await load(),source=eda.sys_FileManager.getDocumentSource;
  eda.sys_FileManager.getDocumentSource=()=>source()+'\n{"type":"META"}||{}|';
  await assert.rejects(confirm(pending.ticket),/已失效/);
  const other=await load();sessions[0].sessionId='other';
  await assert.rejects(confirm(other.ticket),/窗口已关闭/);assert.deepEqual(log,[]);
});
test('editor revalidates after daemon replan; reject intervening movement, group changes, forged vectors and expiry',async()=>{
  for (const hook of [(_,s)=>s.parts[0].x++,(_,s)=>s.parts[1].group=4,a=>a.plan.moves[0].id='U1',
    a=>a.plan.moves[0].dxNm=1,a=>a.expires=0]) {
    const {dispatch,load,state,log}=await desktopFixture();const {ticket}=await load();
    state.beforeApply=a=>hook(a,state);await assert.rejects(dispatch({action:'confirm',ticket}));assert.deepEqual(log,[]);
  }
});
test('lost response after commit never replays, falls back to another window or undoes',async()=>{
  const {dispatch,load,state,log,calls}=await desktopFixture();const {ticket}=await load();state.loseReply=true;
  await assert.rejects(dispatch({action:'confirm',ticket}),/不要重试/);
  await assert.rejects(dispatch({action:'confirm',ticket}),/已使用/);
  assert.deepEqual(calls,['capture','capture','apply']);assert.deepEqual(log,['begin','C1','R1','commit']);
});
test('thin launcher only opens the local preview; no solve/write, source or selection data in URL',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const code=await readFile(new URL('../../../scripts/pcb-copilot/launcher.js',import.meta.url),'utf8');
  assert.doesNotMatch(code,/solvePeripherals|\.modify\(|CommandGroup|sys_IFrame|sys_FileManager/);
  const {eda,state}=fixture();const urls=[];eda.sys_Window={open:u=>urls.push(u)};
  state.tab='board@project';eda.sys_Dialog={showInformationMessage(){}};
  const menu=runInNewContext(code+';edaEsbuildExportName',{eda});
  await menu.reviewSelection();state.selection=[];await menu.reviewSelection();
  assert.deepEqual(urls,['http://127.0.0.1:49630/pcb-layout#tab=board%40project']);
});

test('wrong launcher tab fails before reading board source and even a failed refresh revokes the last ticket', async()=>{
  const {dispatch,load,eda,log}=await desktopFixture();
  const first=await load();let reads=0;
  const source=eda.sys_FileManager.getDocumentSource;
  eda.sys_FileManager.getDocumentSource=()=>{reads++;return source();};
  await assert.rejects(dispatch({action:'preview',session:'gui',tab:'wrong'}),/已切换/);
  assert.equal(reads,0);
  await assert.rejects(dispatch({action:'confirm',ticket:first.ticket}),/已使用/);
  assert.deepEqual(log,[]);
});

test('overlapping previews cannot mint two live approvals or confirm an older ticket while waiting for the canvas',async()=>{
  const {dispatch,load,log}=await desktopFixture();
  const first=await load();
  const slow=load();
  const latest=load();
  const results=await Promise.allSettled([slow,latest,dispatch({action:'confirm',ticket:first.ticket})]);
  assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled','rejected']);
  assert.deepEqual(log,[]);
  assert.deepEqual(await dispatch({action:'confirm',ticket:results[1].value.ticket}),{count:2});
});

test('all PCB CLI bundles are standalone JS assets for the desktop runtime filter',async()=>{
  await import('../scripts/build-pcb-canvas.mjs');
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  for(const method of ['capture','apply','copper']){
    const code=await readFile(new URL(`../dist/pcb/${method}.iife.js`,import.meta.url),'utf8');
    assert.equal(runInNewContext(code+`;typeof piLayout.${method}`,{}),'function');
    if(method==='copper') assert.doesNotMatch(code,/\.modify\(|\.create\(|\.delete\(|\.save\(|beginCommandGroup|openDocument/);
  }
});

test('official component box is independent of non-silk child occupancy for anchor, translated parts and readback',async()=>{
  const {eda,load}=await desktopFixture();
  // A non-silk child extending beyond Component.bbox must still expand clearance.
  const find=eda.pcb_Primitive.findPrimitives;
  eda.pcb_Primitive.findPrimitives=async args=>{
    const page=await find(args);
    for(const r of page.items)if(r.type==='Attribute'){r.type='Polyline';r.layerId=48;}
    return page;
  };
  const pending=await preview(eda);const {review}=await load();
  const {translate}=await tsImport('../src/pcb/scene.ts',import.meta.url);
  for(const item of [review.anchor,...review.moves]){
    const source=pending.scene.parts.find(p=>p.ref===item.ref);
    const m=pending.plan.moves.find(p=>p.ref===item.ref);
    const dx=m?.dxNm??0,dy=m?.dyNm??0;
    const radius=(item.ref==='U1'?200:32)*25400;
    const frame={minXNm:source.xNm-radius,minYNm:source.yNm-radius,maxXNm:source.xNm+radius,maxYNm:source.yNm+radius};
    assert.deepEqual(item.frame,translate(frame,dx,dy));
    assert.equal(item.bounds.maxYNm-item.frame.maxYNm,9*25400);
    assert.deepEqual(item.bounds,translate(source.bounds,dx,dy));
  }
  await pending.confirm();
  const after=await readScene(eda);
  const moved=after.parts.find(p=>p.ref==='R1');moved.frame.maxYNm-=25400;
  const {verifyReadback}=await tsImport('../src/pcb/pcbCanvasTx.ts',import.meta.url);
  assert.throws(()=>verifyReadback(pending.scene,after,pending.plan),/平移/);
});

test('silkscreen is a later pass: remote designators, silk drawings and board text must not influence placement or crop',async()=>{
  const {eda,state,load}=await desktopFixture();
  const original=await load();const baseline=await readScene(eda);
  const find=eda.pcb_Primitive.findPrimitives;
  eda.pcb_Primitive.findPrimitives=async args=>{
    const page=await find(args);
    for(const r of page.items)if(r.type==='Attribute'){
      r.bbox={left:-1500,right:-1460,top:1320,bottom:1280};
      if(r.componentId==='R1')r.layerId=4;
    }
    return page;
  };
  const bbox={left:-450,right:3400,top:320,bottom:-2000};
  state.extra.push({primitiveId:'boardText',layerId:3,type:'String',bbox},
    {primitiveId:'farLogo',componentId:'R1',layerId:4,type:'Polyline',bbox});
  const scene=await readScene(eda);
  assert.deepEqual(planPeripherals(scene),planPeripherals(baseline));
  assert.deepEqual((await load()).review,original.review);
  assert.deepEqual(scene.obstacles,[]);
  assert.deepEqual(scene.parts.map(p=>p.bounds),scene.parts.map(p=>p.frame));
  assert.notDeepEqual(scene,baseline);
});

test('deferred ink stays in the approval baseline and readback, with child locks and copper text still protected',async()=>{
  const {eda,state,log}=fixture();
  const find=eda.pcb_Primitive.findPrimitives;
  let offset=0,locked=false;
  eda.pcb_Primitive.findPrimitives=async args=>{
    const page=await find(args);
    for(const r of page.items)if(r.primitiveId==='R1text'){
      r.bbox.left+=offset;r.bbox.right+=offset;r.locked=locked;
    }
    return page;
  };
  const pending=await preview(eda);offset=1;
  await assert.rejects(pending.confirm(),/失效|过期/);assert.deepEqual(log,[]);
  locked=true;assert.ok(!(await preview(eda)).plan.moves.some(m=>m.ref==='R1'));
  locked=false;const next=await preview(eda);await next.confirm();
  const after=await readScene(eda);const text=after.silk.find(s=>s.id==='R1text');text.bounds.minXNm+=1000;
  const {verifyReadback}=await tsImport('../src/pcb/pcbCanvasTx.ts',import.meta.url);
  assert.throws(()=>verifyReadback(next.scene,after,next.plan),/丝印/);
  state.extra.push({primitiveId:'copperText',type:'String',layerId:1,net:'A',bbox:{left:1,right:2,top:2,bottom:1}});
  assert.ok((await readScene(eda)).obstacles.some(p=>p.id==='copperText'));
});
test('pose comparison is opt-in; either approval consumes both variants and cannot inject an angle',async()=>{
  for(const choice of ['translation','best','forged',undefined]) {
    const {dispatch,log,state,load}=await desktopFixture();
    const legacy=await load();assert.equal(legacy.translation,undefined);
    const request={action:'preview',session:'gui',compare:true};
    await assert.rejects(dispatch({...request,turn:90}),/额外参数/);
    const {ticket,review,translation}=await dispatch(request);
    assert.ok(translation);assert.deepEqual(translation,legacy.review);
    assert.ok(review.moves.some(m=>m.to!==undefined));
    const confirm=()=>dispatch({action:'confirm',ticket,choice});
    if(choice==='translation')assert.deepEqual(await confirm(),{count:2});
    else if(choice==='best') {
      state.beforeApply=a=>{a.plan.moves.find(m=>m.turn).turn=90; a.plan.moves[0].dxNm+=50800;};
      await assert.rejects(confirm(),/未写入/);
    } else await assert.rejects(confirm(),/方案/);
    if(choice!=='translation')assert.deepEqual(log,[]);
    await assert.rejects(confirm(),/已使用/);
  }
});

const discover = {action:'preview',session:'gui',compare:true,discover:true};
test('pair shortcut: complete a partial pair on one capture and apply only the two resistors',async()=>{
  const {eda,state,dispatch,calls,log}=await desktopFixture();
  state.selection=['U1'];
  const [u,r]=state.parts;
  Object.assign(u,{bom:true,n1:'ADC_N',n2:'ADC_P'});
  const part=(id,x,n1,n2)=>({...r,id,x,n1,n2,bom:true});
  state.parts=[u,part('R1',2000,'ADC_N','L'),part('R2',2100,'ADC_P','H'),
    part('C1',2200,'L','IN1'),part('C2',2300,'H','IN2'),part('C3',2400,'ADC_N','ADC_P')];
  const all=eda.pcb_PrimitiveComponent.getAll,find=eda.pcb_Primitive.findPrimitives;
  eda.pcb_PrimitiveComponent.getAll=()=>all().map(p=>({...p,
    getState_Name:()=>p.getState_Designator().startsWith('R')?'22Ω':'10nF'}));
  eda.pcb_Primitive.findPrimitives=args=>{
    const page=find(args);
    for (const p of page.items) if(p.type==='ComponentPad' && p.componentId==='U1'){
      const x=p.net==='ADC_N'?880:920;
      p.bbox={left:x-10,right:x+10,top:-1073,bottom:-1097};
    }
    return page;
  };
  const first=await dispatch(discover);
  assert.equal(first.scope.groups[0].kind,'pair');
  assert.deepEqual(first.review.moves,[]);
  const select=(p,ref)=>dispatch({action:'toggle',ticket:p.ticket,ref,group:true});
  const one=await dispatch({action:'toggle',ticket:first.ticket,ref:'R1'});
  const both=await select(one,'R1');
  await assert.rejects(select(one,'R2'),/已使用/);
  const none=await select(both,'R2');
  assert.deepEqual(none.review.moves,[]);
  const ready=await select(none,'R1');
  assert.deepEqual(ready.review.moves.map(m=>m.ref).sort(),['R1','R2']);
  assert.equal(ready.expires,first.expires);
  assert.deepEqual(calls,['capture']);assert.deepEqual(log,[]);
  await dispatch({action:'confirm',ticket:ready.ticket,choice:ready.translation?'translation':undefined});
  assert.deepEqual(log,['begin','R1','R2','commit']);
});
test('signal group: select local branches in one preview, exclude DNP and series parts, preserve individual choice',async()=>{
  const {state,dispatch,calls,log}=await desktopFixture();
  state.selection=['U1'];
  state.parts[1].n2='D3V3';state.parts[2].n1='A';state.parts[2].n2='GND';
  for(const p of state.parts)p.bom=true;
  const extra=(id,n1,n2,bom=true)=>({...state.parts[3],id,n1,n2,bom});
  state.parts.push(extra('R2','A','BTN'),extra('SW1','BTN','GND'),extra('C2','A','GND',false));
  const first=await dispatch(discover);
  const [group]=first.scope.groups;
  assert.deepEqual(group.refs,['C1','R1']);assert.equal(group.net,'A');
  const change=(p,ref,group)=>dispatch({action:'toggle',ticket:p.ticket,ref,group});
  const both=await change(first,'R1',true);
  assert.deepEqual(both.review.moves.map(m=>m.ref).sort(),['C1','R1']);
  const one=await change(both,'C1',undefined);
  assert.deepEqual(one.review.moves.map(m=>m.ref),['R1']);
  const again=await change(one,'C1',true);
  const none=await change(again,'R1',true);
  assert.equal(none.review.moves.length,0);assert.equal(first.expires,none.expires);
  assert.deepEqual(calls,['capture']);assert.deepEqual(log,[]);
  await assert.rejects(change(none,'C2',true),/组/);
  const ready=await change(await dispatch(discover),'C1',true);
  await dispatch({action:'confirm',ticket:ready.ticket,choice:ready.translation?'translation':undefined});
  assert.deepEqual(log,['begin','C1','R1','commit']);
});
test('DNP: explicit BOM exclusion needs opt-in, preserves geometry and keeps UniqueId private', async()=>{
  const {eda,state,log}=fixture();
  const {comparePeripherals}=await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
  const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
  Object.assign(state.parts[1],{bom:false,uid:'private-sch-id'});
  state.parts[2].bom=true;
  const scene=await readScene(eda);
  const r=scene.parts.find(p=>p.ref==='R1');
  assert.equal(r.addIntoBom,false);assert.equal(r.uniqueId,'private-sch-id');
  assert.equal(r.pins.length,2);assert.equal(scene.parts.find(p=>p.ref==='C1').addIntoBom,true);
  assert.equal(scene.parts.find(p=>p.ref==='R9').addIntoBom,undefined);
  assert.deepEqual(planPeripherals(scene).moves.map(m=>m.ref),['C1']);
  const {best,scope}=comparePeripherals(scene,[]);
  assert.deepEqual(best.moves.map(m=>m.ref),['C1']);
  const link=scope.links.find(l=>l.ref==='R1');
  assert.equal(link.dnp,true);assert.equal(link.ask,true);assert.equal(link.active,false);
  const selected=comparePeripherals(scene,['R1']);
  const review=drawing(scene,selected.best);
  assert.equal(review.moves.find(m=>m.ref==='R1').dnp,true);
  assert.doesNotMatch(JSON.stringify({review,scope}),/private-sch-id/);
  state.parts[1].locked=true;
  const locked=await readScene(eda);
  assert.throws(()=>comparePeripherals(locked,['R1']),/候选/);
  assert.match(comparePeripherals(locked,[]).best.skipped.find(m=>m.ref==='R1').reason,/DNP.*锁定/);
  assert.deepEqual(log,[]);
});
test('DNP: desk preview shows excluded endpoints, only an explicit toggle moves the reserved footprint',async()=>{
  const {state,dispatch,log}=await desktopFixture();
  state.selection=['U1','R1'];
  state.parts[1].bom=false;
  state.parts.push({...state.parts[3],id:'J2',n1:'A',bom:false});
  const first=await dispatch(discover);
  assert.equal(first.review.moves.length,0);
  assert.equal(first.scope.links[0].endpoints[0].dnp,true);
  const next=await dispatch({action:'toggle',ticket:first.ticket,ref:'R1'});
  assert.equal(next.review.moves[0].dnp,true);
  assert.deepEqual(log,[]);
  await dispatch({action:'confirm',ticket:next.ticket,choice:next.translation?'translation':undefined});
  assert.deepEqual(log,['begin','R1','commit']);
  assert.equal(state.parts[1].bom,false);
});
test('DNP: a BOM or identity change invalidates consent and is checked after moving',async()=>{
  for(const field of ['bom','uid']) {
    const {eda,state,log}=fixture();
    Object.assign(state.parts[1],{bom:true,uid:'original'});
    const change=()=>{state.parts[1][field]=field==='bom'?false:'different';};
    const pending=await preview(eda);change();
    await assert.rejects(pending.confirm(),/失效|过期/);assert.deepEqual(log,[]);
    Object.assign(state.parts[1],{bom:true,uid:'original'});
    const next=await preview(eda);state.onModify=change;
    await assert.rejects(next.confirm(),/已整组回滚并核验/);
  }
});
test('discovery: single non-U anchor + validated outline, no selection mutation; group narrows the search',async()=>{
  const {dispatch,state,log}=await desktopFixture();
  state.parts[0].id='PJ1';state.selection=['PJ1','edge'];
  const a=await dispatch(discover);
  assert.equal(a.scope.single,true);assert.equal(a.scope.outline,true);assert.equal(a.review.anchor.ref,'PJ1');
  assert.deepEqual(a.review.moves.map(m=>m.ref),['R1','C1']);assert.deepEqual(state.selection,['PJ1','edge']);
  assert.doesNotMatch(JSON.stringify(a.scope),/R9/);
  state.parts[3].x+=10;
  await assert.rejects(dispatch({action:'confirm',ticket:a.ticket,choice:a.translation?'translation':undefined}),/失效/);
  state.parts[3].x-=10;
  state.selection=['PJ1','edge','R1'];
  const b=await dispatch(discover);assert.deepEqual(b.review.moves.map(m=>m.ref),['R1']);assert.equal(b.scope.single,false);
  await dispatch({action:'confirm',ticket:b.ticket,choice:b.translation?'translation':undefined});
  assert.deepEqual(log,['begin','R1','commit']);assert.deepEqual(state.selection,['PJ1','edge','R1']);
  for (const bad of [['edge'],['PJ1','text'],['PJ1','R1p0'],['R9']]) {
    state.selection=bad;await assert.rejects(dispatch(discover));
  }
});
test('discovery: shared pull-up and series branch await one-click attribution, replan uses snapshot, stale ticket cannot write',async()=>{
  const {state,dispatch,calls,log}=await desktopFixture();state.selection=['U1'];
  state.parts[1].n2='D3V3';state.parts[2].n2='OUT';
  state.parts.push({...state.parts[3],id:'J2',n1:'A',n2:'OUT'});
  const first=await dispatch(discover);
  assert.equal(first.review.moves.length,0);assert.ok(first.ticket);
  assert.equal(first.scope.links.length,2);
  for (const link of first.scope.links){assert.equal(link.active,false);assert.ok(link.peers.some(p=>p.includes('J2.')));}
  assert.equal(first.scope.links.find(l=>l.ref==='R1').other,'D3V3');
  const next=await dispatch({action:'toggle',ticket:first.ticket,ref:'R1'});
  assert.equal(first.expires,next.expires);assert.deepEqual(next.review.moves.map(m=>m.ref),['R1']);
  assert.deepEqual(calls,['capture']);assert.deepEqual(log,[]);
  await assert.rejects(dispatch({action:'confirm',ticket:first.ticket}),/已使用/);
  await dispatch({action:'confirm',ticket:next.ticket,choice:next.translation?'translation':undefined});
  assert.deepEqual(log,['begin','R1','commit']);assert.deepEqual(state.selection,['U1']);
});
test('discovery: power-only cluster is reported but never claimed, locked or unrelated parts cannot be toggled',async()=>{
  const {state,dispatch,log}=await desktopFixture();state.selection=['U1'];
  state.parts[0].n2='D5V';state.parts[2].n1='D5V';state.parts[2].n2='GND';
  const a=await dispatch(discover);
  assert.ok(a.review.skipped.some(p=>p.ref==='C1'&&p.reason.includes('D5V')));
  assert.deepEqual(a.scope.links.map(l=>l.ref),['R1']);
  for(const ref of ['R9','C1','U1']){
    const p=await dispatch(discover);await assert.rejects(dispatch({action:'toggle',ticket:p.ticket,ref}));
  }
  const b=await dispatch(discover);const off=await dispatch({action:'toggle',ticket:b.ticket,ref:'R1'});
  assert.equal(off.review.moves.length,0);await assert.rejects(dispatch({action:'confirm',ticket:off.ticket}));
  state.parts[1].locked=true;const locked=await dispatch(discover);assert.equal(locked.ticket,null);
  assert.deepEqual(log,[]);
});
test('discovery: parallel pulls and multiple series branches stay ambiguous even outside a narrowed selection',async()=>{
  const {state,dispatch,log}=await desktopFixture();
  state.selection=['U1','R1'];state.parts[1].n2='D3V3';
  const extra=(id,n1,n2)=>({...state.parts[3],id,n1,n2});
  state.parts.push(extra('R2','D3V3','A'));
  const pull=await dispatch(discover);
  assert.equal(pull.review.moves.length,0);
  assert.ok(pull.scope.links[0].peers.some(p=>p.includes('R2.2')));
  state.parts.pop();state.parts.push(extra('R3','A','SW_A'),extra('R4','SW_B','A'));
  const branches=await dispatch(discover);
  assert.equal(branches.review.moves.length,0);
  assert.equal(branches.scope.links[0].peers.length,2);
  state.parts.pop();state.parts.push(extra('C2','A','GND'));
  const local=await dispatch(discover);
  assert.deepEqual(local.review.moves.map(m=>m.ref),['R1']);
  assert.deepEqual(log,[]);
});
test('discovery: resolve board labels, values and library device names for the actual peer pin, without exposing metadata',async()=>{
  const {state,eda,dispatch}=await desktopFixture();state.selection=['U1'];
  state.parts[1].n2='$2N16';state.parts[2].n2='GND';
  state.parts.push({...state.parts[3],id:'PORT',n1:'$2N16',n2:'GND'}, {...state.parts[3],id:'U3',n1:'B',n2:'VCC'});
  const get=eda.pcb_PrimitiveComponent.getAll;
  eda.pcb_PrimitiveComponent.getAll=()=>get().map(p=>({...p,
    getState_Name:()=>({U1:'DemoBoard',R1:'={Value}',U3:'={Manufacturer Part}',PORT:'',C1:'={Unknown}'})[p.getState_Designator()],
    getState_ManufacturerId:()=>p.getState_Designator()==='U3'?'DemoPanel(V2)':undefined,
    getState_OtherProperty:()=>p.getState_Designator()==='R1'?{Value:'100Ω',Private:'internal-notes'}:{}
  }));
  const source=eda.sys_FileManager.getDocumentSource;
  eda.sys_FileManager.getDocumentSource=()=>source().split('\n').map(line=>{
    const [h,v]=line.split('||'), {id}=JSON.parse(h);if (!['PORT','C1'].includes(id))return line;
    const row=JSON.parse(v.slice(0,-1));row.attrs.DeviceName=id==='PORT'?JSON.stringify({name:'Header 1x5',uuid:'private-uuid'}):'{broken';
    return h+'||'+JSON.stringify(row)+'|';
  }).join('\n');
  const result=await dispatch(discover);
  assert.equal(result.review.anchor.name,'DemoBoard');
  const r=result.scope.links.find(l=>l.ref==='R1'), c=result.scope.links.find(l=>l.ref==='C1');
  assert.equal(r.name,'100Ω');
  assert.deepEqual(r.endpoints,[{ref:'PORT',pin:'1',name:'Header 1x5',net:'$2N16'}]);
  assert.equal(c.endpoints[0].name,'DemoPanel(V2)');
  assert.doesNotMatch(JSON.stringify(result),/private-uuid|internal-notes|=\{|broken/);
});
