import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const loader=register({namespace:'pcb-agent'});
test.after(()=>loader.unregister());
const use=n=>loader.import('../src/pcb/'+n+'.ts',import.meta.url);
const {createPcbLayout}=await use('layoutService');
const turn={kind:'rotate',ref:'C2',turn:180};
const suggestion=edit=>({edit,reason:'检查信号焊盘朝向'});
const answer=(...edits)=>({summary:'核对局部引线',candidates:edits.map(suggestion)});
async function setup(agent,scene=sample([[3.7,1.7,2,1,-1],[3.7,-1.7,2,1,-1]])){
  for(const c of scene.parts)c.addIntoBom??=true;
  scene.parts.at(-1).name='100 nF';
  scene.target.project='PRIVATE_PROJECT';
  scene.parts.at(-1).uniqueId='PRIVATE_ID';
  const calls=[];
  const run=createPcbLayout({async callCliCommand(path,p){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    calls.push(p.args?.plan?'apply':'read');
    return p.args?.plan?p.args.plan.moves.length:{scene:structuredClone(scene),stamp:'a'.repeat(64)};
  }},fn=>fn(),undefined,undefined,agent);
  const first=await run({action:'preview',session:'one',compare:true,discover:true});
  const ask=(p=first,extra={})=>run({action:'agent',ticket:p.ticket,provider:'offline',modelId:'test',...extra});
  const adjust=(edit,stage=true,p=first)=>run({action:'adjust',ticket:p.ticket,stage,edit});
  return {first,ask,adjust,calls,run};
}
test('agent sees only local evidence, has two failed attempts, cannot write or consume approval',async()=>{
  let seen;
  const {first,ask,adjust,calls}=await setup(async input=>{
    seen=input;
    return answer({...turn,ref:'U1'},{...turn,ref:'C999'},{kind:'swap',ref:'R1',peer:'C2'});
  });
  const result=await ask();
  assert.equal(result.attempts.length,2);
  assert.equal(result.proposed,undefined);
  assert.doesNotMatch(JSON.stringify(seen),/PRIVATE_|ticket|project|uniqueId|dxNm|session|stamp/);
  assert.equal(seen.parts.find(c=>c.ref==='C2').name,'100 nF');
  assert.ok(seen.routes.length);
  assert.equal((await adjust(turn,false)).ticket,first.ticket);
  assert.deepEqual(calls,['read']);
});
test('legal turns survive heuristic warnings in model order; stage any one and undo without writing',async()=>{
  const second={...turn,ref:'R1'};
  const {first,ask,adjust,calls}=await setup(async()=>answer(turn,second));
  const r=await ask();
  assert.deepEqual(r.proposed?.edit,turn);
  assert.ok(r.proposed.warning);
  assert.deepEqual(r.alternatives.map(p=>p.edit),[second]);
  for(const p of [r.proposed,...r.alternatives])
    assert.deepEqual(p.review,(await adjust(p.edit,false)).review);
  const staged=await adjust(r.proposed.edit);
  assert.deepEqual(staged.review,r.proposed.review);
  assert.deepEqual(staged.historyLocks,['C2']);
  const undone=await adjust({kind:'undo'},true,staged);
  assert.deepEqual(undone.historyLocks,[]);
  assert.deepEqual(undone.review,first.review);
  assert.deepEqual(calls,['read']);
});
test('human agent locks only narrow the live scope and apply to either swap participant',async()=>{
  let seen;
  const {ask,adjust,calls}=await setup(async input=>{
    seen=input.locked;
    return answer({kind:'swap',ref:'R1',peer:'C2'},turn);
  });
  for(const locked of ['C2',['U1'],['C2','C2'],[{}],['C999']])
    await assert.rejects(ask(undefined,{locked}),/保护/);
  assert.equal(seen,undefined);
  const r=await ask(undefined,{locked:['C2']});
  assert.deepEqual(seen,['C2']);
  assert.equal(r.proposed,undefined);
  assert.ok(r.attempts.every(a=>a.status.includes('保护')));
  await ask(await adjust(turn),{locked:['R1']});
  assert.deepEqual(seen.sort(),['C2','R1']);
  assert.deepEqual(calls,['read']);
});
test('a compound suggestion is a single preview and undo step; every member must be eligible',async()=>{
  const second={kind:'rotate',ref:'R1',turn:180};
  const batch={kind:'batch',edits:[turn,second]};
  const {ask,adjust,calls,first}=await setup(async()=>answer(batch));
  assert.equal((await ask(first,{locked:['R1']})).proposed,undefined);
  const {proposed}=await ask();
  assert.deepEqual(proposed.edit,batch);
  const staged=await adjust(proposed.edit);
  assert.deepEqual(staged.review,proposed.review);
  assert.equal(staged.editDepth,1);
  assert.deepEqual(staged.historyLocks,['C2','R1']);
  assert.equal((await ask(staged)).proposed,undefined);
  const undone=await adjust({kind:'undo'},true,staged);
  assert.equal(undone.editDepth,0);
  assert.deepEqual(undone.review,first.review);
  assert.deepEqual(calls,['read']);
});
test('compound suggestions are flat, bounded and cannot reuse an edited or swapped ref',async()=>{
  const swap={kind:'swap',ref:'R1',peer:'C2'};
  const {first,adjust,calls}=await setup(async()=>answer());
  for(const edits of [[turn,turn],[swap,turn],[turn,{kind:'undo'}],[turn,{kind:'batch',edits:[]}],
    [turn],Array.from({length:4},(_,i)=>({...turn,ref:'C'+i})),[turn,{...turn,ref:'C999'}]]) {
    await assert.rejects(adjust({kind:'batch',edits}));
  }
  assert.equal((await adjust(turn,false)).ticket,first.ticket);
  assert.deepEqual(calls,['read']);
});
test('an approved combination replays as one history step without another model call',async()=>{
  const batch={kind:'batch',edits:[turn,{kind:'move',ref:'R1',rightMm:.5,upMm:0}]};
  let count=0;
  const {ask,adjust,run,calls}=await setup(async()=>{count++;return answer(batch)});
  const r=await ask();
  const staged=await adjust(r.proposed.edit);
  assert.deepEqual(staged.review,r.proposed.review);
  await run({action:'confirm',ticket:staged.ticket,...(staged.translation?{choice:'best'}:{})});
  assert.equal(count,1);
  assert.deepEqual(calls,['read','read','apply']);
});
test('a session renews on stage but not hover; expired tickets cannot be revived',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const {first,adjust,ask,calls}=await setup(async()=>answer());
  assert.equal(first.expires-now,30*60_000);
  t.mock.timers.tick(28*60_000);
  assert.equal((await adjust(turn,false)).expires,first.expires);
  const edited=await adjust(turn);
  assert.equal(edited.expires-Date.now(),30*60_000);
  t.mock.timers.tick(31*60_000);
  await assert.rejects(ask(edited),/过期/);
  assert.deepEqual(calls,['read']);
});
test('background trial has its own deadline and cancellation without consuming the editing ticket',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  let release;
  const {first,ask,adjust,run,calls}=await setup(()=>new Promise(resolve=>{release=resolve}));
  t.mock.timers.tick(29*60_000);
  const start=()=>ask(first,{background:true});
  const status=job=>run({action:'agentStatus',ticket:first.ticket,job});
  const cancel=job=>run({action:'agentStop',ticket:first.ticket,job});
  const one=await start();
  assert.equal(one.expires-Date.now(),30*60_000);
  t.mock.timers.tick(180_000);
  assert.equal((await status(one.job)).state,'running');
  await cancel(one.job);
  const two=await start();
  await assert.rejects(cancel(one.job),/失效/);
  assert.equal((await status(two.job)).state,'running');
  release(answer(turn));
  await new Promise(r=>setImmediate(r));
  assert.equal((await status(two.job)).report.proposed.edit.ref,'C2');
  const three=await start();
  t.mock.timers.tick(361_000);
  await new Promise(r=>setImmediate(r));
  assert.match((await status(three.job)).error,/超时/);
  await adjust(turn);
  await assert.rejects(status(three.job),/失效/);
  assert.deepEqual(calls,['read']);
});
test('Agent may propose a long move; approval locks it for the Agent, not the human',async()=>{
  const edit={kind:'move',ref:'C2',rightMm:10,upMm:-3};
  const {ask,adjust,calls}=await setup(async()=>answer(edit));
  const report=await ask();
  assert.deepEqual(report.proposed?.edit,{...edit,turn:undefined});
  assert.ok(report.proposed.review.moves.find(m=>m.ref==='C2').mm>10);
  const staged=await adjust(edit);
  assert.deepEqual(staged.review,report.proposed.review);
  assert.equal((await ask(staged)).proposed,undefined);
  const manual=await adjust({...edit,rightMm:1},true,staged);
  assert.equal(manual.editDepth,2);
  assert.deepEqual(calls,['read']);
});
test('changing the ticket discards old advice and protects the edited component',async()=>{
  let release,input;
  const setupRun=await setup(async data=>{input=data;return new Promise(resolve=>{release=resolve})});
  const {first,ask,adjust,calls}=setupRun;
  const request=ask();
  await assert.rejects(ask(),/正在/);
  const next=await adjust(turn);
  release(answer(turn));
  await assert.rejects(request,/更新|失效/);
  await assert.rejects(ask(first),/过期/);
  const second=ask(next);
  release(answer(turn,{kind:'swap',ref:'R1',peer:'C2'}));
  const result=await second;
  assert.deepEqual(input.locked,['C2']);
  assert.ok(result.attempts.every(a=>a.status.includes('保护')));
  assert.deepEqual(calls,['read']);
});
test('manual swaps protect both components until undo, and DNP stays protected even if explicitly included',async()=>{
  const swap={kind:'swap',ref:'R1',peer:'C2'};
  let evidence;
  const agent=async data=>{evidence=data;return answer(turn,{...turn,ref:'R1'})};
  const {ask,adjust,calls}=await setup(agent);
  const staged=await adjust(swap);
  const report=await ask(staged);
  assert.deepEqual(evidence.locked,['R1','C2']);
  assert.deepEqual(report.attempts.map(a=>a.status.includes('保护')),[true,true]);
  await ask(await adjust({kind:'undo'},true,staged));
  assert.deepEqual(evidence.locked,[]);
  assert.deepEqual(calls,['read']);

  const scene=sample([[3.7,1.7,2,1,-1],[3.7,-1.7,2,1,-1]]);
  scene.parts.find(c=>c.ref==='C2').addIntoBom=false;
  const dnp=await setup(async data=>{evidence=data;return answer(turn,swap)},scene);
  const current=dnp.first.review.moves.some(m=>m.ref==='C2')?dnp.first:
    await dnp.run({action:'toggle',ticket:dnp.first.ticket,ref:'C2'});
  const result=await dnp.ask(current);
  assert.equal(evidence.parts.find(c=>c.ref==='C2').fitted,false);
  assert.deepEqual(result.attempts.map(a=>a.status.includes('保护')),[true,true]);
  assert.deepEqual(dnp.calls,['read']);
});
const yieldClock={kind:'move',ref:'C88',rightMm:0,upMm:-.254};
function clock(){
  const s=sample([[3.7,0,2,1,-1,'AGND'],[3.7,.42]]);
  s.parts[0].pins[1].net='MCLK';s.parts[1].ref='C88';
  s.parts.pop();s.selected=s.parts.map(c=>c.id);
  return s;
}
test('clock clearance is previewed on the selected baseline, staged explicitly and replayed without another call',async()=>{
  let n=0;
  const {first,ask,run,calls}=await setup(async data=>{
    n++;
    assert.equal(data.affected[0].net,'MCLK');
    assert.deepEqual(data.anchor.pins.find(p=>p.net==='MCLK').xy,[3.7,.42]);
    return answer(yieldClock);
  },clock());
  const report=await ask(first,{prior:'before'});
  assert.equal(report.proposed.metrics.affected,0);
  assert.equal(report.baseline.affected,1);
  assert.deepEqual(calls,['read']);
  const next=await run({action:'adjust',prior:'before',edit:report.proposed.edit,stage:true,ticket:first.ticket});
  assert.deepEqual(next.review,report.proposed.review);
  assert.deepEqual(calls,['read']);
  await run({action:'confirm',ticket:next.ticket,...next.translation?{choice:'best'}:{}});
  assert.deepEqual(calls,['read','read','apply']);
  assert.equal(n,1);
});
test('endpoint changes veto; lost guides, entrances and channels warn even on a shorter proposal',async()=>{
  const {compareTrial,runAgent}=await use('layoutAgent');
  const {first}=await setup(async()=>answer());
  const base=first.review;
  base.feeds=[{ref:'R1',pin:'1',rail:'VCC',side:'left'}];
  base.priorities=[{ref:'C2',met:true}];
  base.channels=[{lanes:[{ref:'R1'},{ref:'C2'}]}];
  const input={locked:[],parts:[{ref:turn.ref,fitted:true}]};
  const check=other=>runAgent(async()=>answer(turn),{},input,base,()=>other,new AbortController().signal);
  for(const mutate of [r=>r.moves.pop(),r=>r.routes.pop(),r=>r.routes[0].pin='9',r=>r.moves[0].target='99']){
    const other=structuredClone(base);
    mutate(other);
    assert.equal((await check(other)).proposed,undefined);
  }
  for(const mutate of [r=>r.routes[0].reason='blocked',r=>r.feeds=[],r=>r.priorities[0].met=false,
    r=>r.channels=[],r=>r.access.crossings++,r=>r.access.blocked.push('C95')]){
    const other=structuredClone(base);
    other.routes[0].points.pop();mutate(other);
    assert.ok(compareTrial(base,other));
    assert.equal((await check(other)).proposed.warning,compareTrial(base,other));
  }
});
test('Pi transport with a local synthetic multimodal provider receives only the isolated board projection',async t=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {createServer}=await import('node:http');
  const {piLayoutAgent}=await use('piLayoutAgent');
  const home=await mkdtemp(join(tmpdir(),'pcb-agent-'));
  const requests=[];
  const server=createServer(async(req,res)=>{
    let data='';for await(const chunk of req)data+=chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const chunk=(delta,finish_reason=null)=>'data: '+JSON.stringify({id:'pcb',object:'chat.completion.chunk',model:'test',
      created:1,choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.end(chunk({role:'assistant',content:JSON.stringify(answer(yieldClock))})+chunk({},'stop')+'data: [DONE]\n\n');
  });
  t.after(async()=>{server.close();server.closeAllConnections();await rm(home,{recursive:true,force:true})});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await writeFile(join(home,'models.json'),JSON.stringify({providers:{offline:{api:'openai-completions',
    baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'local-test-only',
    models:[{id:'test',name:'test',input:['text','image'],contextWindow:32000,maxTokens:4096}]}}}));
  const pi=piLayoutAgent(home);
  const {ask,first,calls}=await setup(pi,clock());
  const report=await ask(first,{prior:'before'});
  assert.equal(report.proposed.edit.ref,'C88');
  assert.equal(requests.length,1);
  assert.equal(requests[0].tools?.length??0,0);
  const text=JSON.stringify(requests[0].messages);
  assert.match(text,/data:image\/png;base64,iVBOR/);
  assert.match(text,/MCLK/);
  assert.doesNotMatch(text,/PRIVATE_|ticket|project|uniqueId|dxNm|session|stamp/);
  assert.deepEqual(calls,['read']);
});
test('no acceptance of model commands, client supplied plans or model failures',async()=>{
  let raw;
  const {ask,adjust,calls}=await setup(async()=>{if(raw===null)throw Error('PRIVATE_ERR');return raw});
  for(raw of [null,{...answer(turn),confirm:true},answer(turn,turn,turn,turn),answer({kind:'reset'}),answer({...turn,dxNm:1})]){
    await assert.rejects(ask(),/模型|建议/);
  }
  await assert.rejects(ask(undefined,{edit:turn}),/额外/);
  await adjust(turn);
  assert.deepEqual(calls,['read']);
});
