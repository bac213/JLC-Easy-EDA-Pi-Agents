import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import type { drawing } from './layoutService.js';
import type { Scope } from './peripheralScope.js';
import { editRefs, readEdit, type Edit } from './placementEdit.js';
import { requireState, type Scene } from './scene.js';
import { matchSchematic, type SchematicSnapshot } from './schematicMap.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import { projectBriefForAnchor } from './briefStore.js';

type Review=ReturnType<typeof drawing>;
type Candidate={edit:Edit;reason:string};
type Attempt=Candidate & {status:string;metrics?:ReturnType<typeof metrics>};
export type ModelChoice={provider:string;modelId:string};
export type AgentInput=ReturnType<typeof localEvidence>;
export type LayoutAgent=(evidence:AgentInput,model:ModelChoice,signal:AbortSignal)=>Promise<unknown>;

// Keep the crop relative to the anchor. Explicitly project fields so that
// project identity, editor handles and approval capabilities stay local.
export function localEvidence(
  scene: Scene,
  review: Review,
  scope: Scope,
  locked: string[],
  sch?: SchematicSnapshot,
  brief?: PcbBrief | null,
  constraints?: PcbConstraints | null,
) {
  const anchor=scene.parts.find(c=>c.ref===review.anchor.ref)!;
  const mm=(n:number)=>Math.round(n/1000)/1000;
  const xy=({xNm,yNm}:PointNm)=>[mm(xNm-anchor.xNm),mm(yNm-anchor.yNm)];
  const box=(b:BoundsNm)=>[mm(b.minXNm-anchor.xNm),mm(b.minYNm-anchor.yNm),
    mm(b.maxXNm-anchor.xNm),mm(b.maxYNm-anchor.yNm)];
  const nets=new Set(review.routes.map(r=>r.net));
  for(const exit of review.access.affected)nets.add(exit.net);
  for(const m of review.moves){
    if(m.net)nets.add(m.net);
    for(const pn of m.padNets)if(pn)nets.add(pn);
  }
  let names:Map<string,string>|undefined;
  if(sch) {
    try {
      const matched=matchSchematic(scene,sch).matches.find(c=>c.ref===anchor.ref);
      if(matched) names=new Map(matched.pins.map(p=>[p.number,p.name]));
    } catch { /* Incompatible snapshot. No inferred pin functions. */ }
  }
  const briefData = brief
    ? projectBriefForAnchor(brief, anchor.ref, review.moves.map((m) => m.ref))
    : null;
  if (briefData && briefData.pinNames.size > 0) {
    names = new Map([...(briefData.pinNames.entries()), ...(names?.entries() ?? [])]);
  }
  if (constraints?.pin_name_overrides?.length) {
    const merged = new Map(names?.entries() ?? []);
    const anchorUpper = anchor.ref.toUpperCase();
    for (const ov of constraints.pin_name_overrides) {
      if (ov.ref.toUpperCase() === anchorUpper) {
        merged.set(ov.pin, ov.name);
      }
    }
    if (merged.size > 0) names = merged;
  }
  const localNetClasses = briefData
    ? Object.fromEntries(
        Object.entries(briefData.netClasses).filter(([netName]) => nets.has(netName)),
      )
    : undefined;
  const parts=review.moves.map(m=>{
    const link=scope.links.find(l=>l.ref===m.ref)!;
    const body=scene.parts.find(c=>c.ref===m.ref)!;
    return {ref:m.ref,name:link.name,fitted:body.addIntoBom??null,role:link.role,
      target:m.target,net:m.net,other:link.other,rotation:m.rotation,rotatable:m.rotatable,
      bounds:box(m.bounds),pads:m.pads.map((b,i)=>({net:m.padNets[i],bounds:box(b)})),
      endpoints:link.endpoints,paths:link.paths?.slice(0,4),uncertain:link.incomplete||undefined};
  });
  const pins=anchor.pins.filter(p=>nets.has(p.net)).map(p=>({pin:p.number,net:p.net,
    name:names?.get(p.number),xy:xy(p)}));
  const routes=review.routes.map(r=>({kind:r.kind,ref:r.ref,pin:r.pin,net:r.net,
    path:r.points.map(xy),reason:r.reason}));
  return {anchor:{ref:anchor.ref,name:anchor.name,bounds:box(anchor.bounds),pins,
    pads:anchor.pins.map(p=>box(p.bounds))},locked,parts,routes,obstacles:review.obstacles.map(box),
    pairs:review.channels?.map(c=>({refs:c.lanes.map(l=>l.ref),bridge:c.bridge?.ref})),
    unresolved:review.unresolved,priorities:review.priorities?.map(({ref,met})=>({ref,met})),
    feeds:review.feeds?.map(({ref,pin,rail,side})=>({ref,pin,rail,side})),
    blocked:review.access.blocked,affected:review.access.affected.map(({pin,net})=>({pin,net})),
    assembly:review.assembly?.flatMap(r=>r.bounds?[{ref:r.ref,bounds:box(r.bounds),edges:r.edges}]:[]),
    ...(localNetClasses && Object.keys(localNetClasses).length ? { netClasses: localNetClasses } : {}),
    gap:review.gap};
}

function fields(raw:unknown,keys:string[]):raw is Record<string,unknown>{
  return !!raw && typeof raw==='object' && !Array.isArray(raw) &&
    Object.keys(raw).length===keys.length && keys.every(k=>Object.hasOwn(raw,k));
}
function explanation(s:unknown):s is string {
  return typeof s==='string' && !!s.trim() && s.length<=240 && !/[\x00-\x1f\x7f]/.test(s);
}
function parse(raw:unknown) {
  const invalid='模型建议格式无效，保留原案';
  requireState(fields(raw,['summary','candidates']) && explanation(raw.summary) &&
    Array.isArray(raw.candidates) && raw.candidates.length<=3,invalid);
  const candidates=raw.candidates.map((c):Candidate=>{
    requireState(fields(c,['edit','reason']) && explanation(c.reason),invalid);
    let edit;
    try { edit=readEdit(c.edit); } catch { throw Error(invalid); }
    requireState('ref' in edit || edit.kind==='batch',invalid);
    return {edit,reason:c.reason.trim()};
  });
  return {summary:raw.summary.trim(),candidates};
}

function metrics(r:Review) {
  let length=0,bends=0,missed=0;
  for(const route of r.routes) {
    if(route.reason) { missed++; continue; }
    // Exit guides end at a moving boundary. Shrinking it isn't a wire saving.
    if(route.kind==='exit') continue;
    const points=route.points;
    for(let i=1;i<points.length;i++)length+=Math.hypot(points[i].xNm-points[i-1].xNm,points[i].yNm-points[i-1].yNm);
    bends+=Math.max(0,points.length-2);
  }
  return {missed,unresolved:r.unresolved?.length??0,blocked:r.access.blocked.length,
    crossings:r.access.crossings,affected:r.access.affected.length,bends,localMm:Math.round(length/10000)/100};
}

const routeKey=(r:Review['routes'][number])=>JSON.stringify([r.kind,r.ref,r.pin,r.net]);
const moveKey=(m:Review['moves'][number])=>JSON.stringify([m.ref,m.pin,m.net,m.target]);
const same=(x:string[],y:string[])=>JSON.stringify(x.sort())===JSON.stringify(y.sort());
function sameScope(a:Review,b:Review) {
  return a.anchor.ref===b.anchor.ref && same(a.moves.map(moveKey),b.moves.map(moveKey)) &&
    same(a.routes.map(routeKey),b.routes.map(routeKey));
}

// Advisory only. Straight-line access and estimated guides are not copper.
export function compareTrial(a:Review,b:Review):string|undefined {
  const live=b.routes.filter(r=>!r.reason).map(routeKey);
  for(const r of a.routes) if(!r.reason) {
    const i=live.indexOf(routeKey(r));
    if(i<0) return '原有引线预估未解：'+r.ref+'.'+r.pin+' '+r.net;
    live.splice(i,1);
  }
  if(a.channels?.some(c=>!b.channels?.some(d=>c.bridge?.ref===d.bridge?.ref &&
      same(c.lanes.map(l=>l.ref),d.lanes.map(l=>l.ref)))) ||
    a.priorities?.some(p=>p.met && !b.priorities?.some(q=>q.ref===p.ref && q.met)) ||
    a.feeds?.some(f=>f.side && !b.feeds?.some(g=>g.ref===f.ref && g.pin===f.pin && g.rail===f.rail &&
      g.side && (f.preferred!==f.side || g.side===f.preferred)))) return '影响通道、优先位或供电入口';
  const p=metrics(a),q=metrics(b);
  if(q.unresolved>p.unresolved || q.crossings>p.crossings ||
    b.access.affected.some(x=>!a.access.affected.some(y=>x.pin===y.pin && x.net===y.net))) return '新增交叉、受阻出口或未解支路';
  const blocked=b.access.blocked.filter(ref=>!a.access.blocked.includes(ref));
  if(blocked.length) return '新增直连遮挡：'+blocked.join('、');
  if(q.missed<p.missed || q.unresolved<p.unresolved) return;
  if(q.crossings<p.crossings || q.affected<p.affected || q.blocked<p.blocked) return;
  if(q.bends<=p.bends && q.localMm<=p.localMm && (q.bends<p.bends || q.localMm+0.05<=p.localMm)) return;
  return '预估指标未显示明确改善';
}

// One model call, up to three independent trials. Never mutate the base,
// promote a suggestion, or give the model a way to invoke the editor.
export async function runAgent(agent:LayoutAgent,model:ModelChoice,input:AgentInput,baseline:Review,
    trial:(edit:Edit)=>Review,signal:AbortSignal) {
  const locked=new Set(input.locked);
  const available=new Set(input.parts.filter(p=>p.fitted!==false).map(p=>p.ref));
  requireState(JSON.stringify(input).length<=60_000,'局部数据过大，请缩小选区');
  let raw;
  try {
    raw=await Promise.race([agent(structuredClone(input),model,signal),new Promise<never>((_,reject)=>{
      signal.addEventListener('abort',()=>reject(Error()),{once:true});
    })]);
  } catch {
    throw Error(signal.aborted?'试排超时或预览已更新，保留原案':'模型调用失败，请检查 PCB 局部布局 (pcb_layout) 模型配置，保留原案');
  }
  const {summary,candidates}=parse(raw);
  const attempts:Attempt[]=[];
  const valid:(Candidate & {review:Review;metrics:ReturnType<typeof metrics>;warning?:string})[]=[];
  let stalled=0;
  for(const c of candidates){
    if(stalled>=2) break;
    const {edit}=c;
    const refs=editRefs(edit);
    const attempt:Attempt={...c,status:'受保护或不在可调整范围'};
    attempts.push(attempt);stalled++;
    if(refs.some(ref=>locked.has(ref) || !available.has(ref)))continue;
    let review;
    try { review=trial(edit); } catch { attempt.status='未通过几何复核或未发生位移';continue; }
    if(!sameScope(baseline,review)){attempt.status='连接或成员变化';continue;}
    attempt.metrics=metrics(review);
    const warning=compareTrial(baseline,review);
    valid.push({...c,review,metrics:attempt.metrics,warning});
    attempt.status=warning?'可试放 · '+warning:'改善';
    stalled=0;
  }
  // Keep the model's order; only the human can promote a preview.
  const [proposed,...alternatives]=valid;
  return {summary,attempts,baseline:metrics(baseline),proposed,alternatives,model:model.provider+'/'+model.modelId};
}
