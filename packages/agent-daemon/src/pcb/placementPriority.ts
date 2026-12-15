import type { Body, Scene } from './scene.js';
import type { Proposal } from './peripheralPolicy.js';
import type { SignalIndex } from './signalPaths.js';
import { localSupply } from './signalGroups.js';
import type { PairChannel } from './pairedPlacement.js';
import { matchSchematic, type SchematicSnapshot } from './schematicMap.js';

const units:Record<string,number>={p:1,n:1e3,u:1e6,'µ':1e6,'μ':1e6,m:1e9};
function capacitancePf(c:Body) {
  const value=c.name?.trim().match(/^(\d+(?:\.\d+)?)\s*([pnuµμm])F$/);
  if(!value) return;
  const pf=Number(value[1])*units[value[2]];
  return pf>0 && Number.isFinite(pf) ? pf : undefined;
}

type Bank = {
  net:string; target:string; rail:string; ground:string; feedKind:'R'|'L'|'FB';
  feedRef?:string; caps:{ref:string;value:string;pf:number}[];
};
export const sides=['left','right','top','bottom'] as const;
export type FeedSide=typeof sides[number];
export type FeedPort={ref:string;pin:string;rail:string;net:string;target:string;caps:string[];
  functionName?:string;initialSides?:FeedSide[]};
export type PriorityRequest = {
  version:1; anchor:string; groups:Bank[];
  ports:FeedPort[];
  pairs:{refs:string[];reserved:boolean}[];
};
export type PriorityAdvice = {version:1;choices:{ref:string;reason:string}[];
  exits?:{ref:string;pin:string;side:FeedSide;reason:string}[]};
export type PriorityAdvisor = (request:PriorityRequest, signal:AbortSignal)=>Promise<unknown>;
export type PriorityNote = {ref:string;source:'advisor'|'rule';reason:string;met:boolean};

// Supply evidence comes from the whole local net. Only members already in
// the checked proposal can be named as choices, even when the feed is fixed.
export function priorityRequest(scene:Scene,plan:Proposal,index:SignalIndex,
    channels:PairChannel[],unresolved:string[][]):PriorityRequest {
  const anchor=scene.parts.find(c=>c.id===plan.anchor)!;
  const groups:Bank[]=[];
  const pairs=[...channels.map(c=>({refs:c.lanes.map(l=>l.ref),reserved:true})),
    ...unresolved.map(refs=>({refs:[...refs],reserved:false}))];
  const request:PriorityRequest={version:1,anchor:anchor.ref,groups,pairs,ports:[]};
  const counts=new Map<string,number>();
  for(const c of scene.parts) {
    const ref=c.ref.toUpperCase();
    counts.set(ref,(counts.get(ref)??0)+1);
  }
  const confirmed=(c:Body)=>!!c.ref && c.addIntoBom===true && counts.get(c.ref.toUpperCase())===1;
  if(!confirmed(anchor)) return request;
  const active=new Set(plan.moves.map(m=>m.id));
  const seen=new Set<string>();
  for(const {net,target} of plan.moves) {
    if(seen.has(net)) continue;
    seen.add(net);
    const bank=localSupply(index,anchor,net,confirmed);
    if(!bank || bank.caps.length<2) continue;
    const {caps,feed,supply,returnNet}=bank;
    const feedRef=active.has(feed.id)?feed.ref:undefined;
    const input=feed.pins.find(p=>p.net===supply);
    if(feedRef && input?.number && feed.pins.every(p=>p===input || p.number!==input.number)) {
      request.ports.push({ref:feedRef,pin:input.number,rail:supply,net,target,
        caps:caps.filter(c=>active.has(c.id)).map(c=>c.ref)});
    }
    const values=caps.map(c=>({ref:c.ref,value:c.name??'',pf:capacitancePf(c)??0}));
    if(values.some(c=>!c.pf)) continue;
    const ordered=values.slice().sort((a,b)=>a.pf-b.pf);
    // A strong separation is a preference, never proof of pin function.
    if(ordered[1].pf<10*ordered[0].pf) continue;
    const choices=ordered.filter(c=>plan.moves.some(m=>m.ref===c.ref));
    if(choices[0]!==ordered[0] || (choices.length<2 && !feedRef)) continue;
    groups.push({net,target,rail:supply,ground:returnNet,
      feedKind:/^R/i.test(feed.ref)?'R':/^L/i.test(feed.ref)?'L':'FB',
      ...(feedRef?{feedRef}:{}),caps:choices});
  }
  return request;
}

// Only enrich an existing PCB-derived port. No schematic lookup can add a
// member or change the net, the outer pad, the anchor pin or the write scope.
export function withPinNames(request:PriorityRequest,scene:Scene,sch?:SchematicSnapshot):PriorityRequest {
  if(!sch || !request.ports.length) return request;
  try {
    const anchor=matchSchematic(scene,sch).matches.find(c=>c.ref===request.anchor);
    if(!anchor) return request;
    return {...request,ports:request.ports.map(port=>{
      const pins=anchor.pins.filter(p=>p.number===port.target && p.net===port.net);
      return pins.length===1 && pins[0].name ? {...port,functionName:pins[0].name} : port;
    })};
  } catch { return request; }
}

function fields(value:unknown,keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}

// Empty choices abstain. Reject the whole response on a single bad field.
// Copy the two primitives so an adapter cannot mutate a pending ticket.
const reason=(s:unknown):s is string=>typeof s==='string' && s.length<=160 && !!s.trim() && !/[\u0000-\u001f\u007f]/.test(s);
export function validateAdvice(request:PriorityRequest,raw:unknown):PriorityAdvice|undefined {
  if(!(fields(raw,['version','choices']) || fields(raw,['version','choices','exits'])) ||
    raw.version!==1 || !Array.isArray(raw.choices) || raw.choices.length>request.groups.length) return;
  const seen=new Set<Bank>();
  const choices:PriorityAdvice['choices']=[];
  for(const item of raw.choices) {
    if(!fields(item,['ref','reason']) || typeof item.ref!=='string' || !reason(item.reason)) return;
    const group=request.groups.find(g=>g.caps.some(c=>c.ref===item.ref));
    if(!group || seen.has(group)) return;
    seen.add(group);
    choices.push({ref:item.ref,reason:item.reason.trim()});
  }
  const exits:NonNullable<PriorityAdvice['exits']>=[];
  if(Object.hasOwn(raw,'exits')) {
    if(!Array.isArray(raw.exits) || raw.exits.length>request.ports.length) return;
    for(const e of raw.exits) {
      if(!fields(e,['ref','pin','side','reason']) || !reason(e.reason)) return;
      const port=request.ports.find(p=>p.ref===e.ref && p.pin===e.pin);
      const side=sides.find(s=>s===e.side);
      if(!port || !side || exits.some(x=>x.ref===port.ref)) return;
      exits.push({ref:port.ref,pin:port.pin,side,reason:e.reason.trim()});
    }
  }
  if(choices.length || exits.length) return {version:1,choices,...(exits.length?{exits}:{})};
}

export async function askAdvisor(advisor:PriorityAdvisor,request:PriorityRequest) {
  const abort=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const timeout=new Promise<undefined>(resolve=>{
      timer=setTimeout(()=>{resolve(undefined);abort.abort()},5000);
    });
    const raw=await Promise.race([advisor(structuredClone(request),abort.signal),timeout]);
    return validateAdvice(request,raw);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
