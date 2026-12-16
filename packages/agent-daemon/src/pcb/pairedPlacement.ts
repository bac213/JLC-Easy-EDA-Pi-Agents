import { anchorExit, intersects, measure, properCross } from './placementQuality.js';
import { edgeOffset, placementBox } from './assembly.js';
import { canTurn, facingTurn, pose, type Turn } from './pose.js';
import { clear, contains, expand, translate, EDGE, GAP, GRID, REACH, type Body, type Pin, type Scene } from './scene.js';
import { common, placementPolicy, PlacementConflict, type Placement, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { solvePeripherals } from './peripheralSolver.js';
import { nonDnpContacts, type SignalIndex } from './signalPaths.js';
import type { PlacementProblem, PointNm } from './peripheralTypes.js';
import type { BoundsNm } from './padBounds.js';

type Lane = { ref:string; points:PointNm[] };
export type PairChannel = { lanes:Lane[]; bridge?:{ref:string;bounds:BoundsNm} };
type Member = Pick<ProposedMove,'id'|'ref'|'net'>;
type Leg<T> = { body:Body; move:T; pad:Pin; input:Pin; output:Pin; next:Body; end:Pin };
type Pair<T> = { legs:Leg<T>[]; bridge?:Body };
const distance=(p:PointNm,q:PointNm)=>Math.hypot(p.xNm-q.xNm,p.yNm-q.yNm);
const span=(b:BoundsNm)=>[b.maxXNm-b.minXNm,b.maxYNm-b.minYNm].sort((a,b)=>a-b);
const cap=(c:Body)=>/^C\d+$/i.test(c.ref) && c.pins.length===2 && c.addIntoBom===true;
const same=(a:Body,b:Body)=>!!a.name && a.name===b.name &&
  span(a.bounds).every((d,i)=>Math.abs(d-span(b.bounds)[i])<=2);

// Evidence from the PCB netlist only. Never infer a short across a capacitor,
// grant ownership of its pads or interpret a +/- suffix alone as a pair.
export function pairedBranches<T extends Member>(contacts:SignalIndex, bodies:Map<string,Body>, members:T[], anchor:Body):Pair<T>[] {
  if(anchor.addIntoBom!==true) return [];
  const candidates=new Map<string,Leg<T>[]>();
  const refs=new Map<string,number>();
  for(const body of bodies.values()) {
    const key=body.ref.toUpperCase();
    refs.set(key,(refs.get(key)??0)+1);
  }
  const unique=(c:Body)=>refs.get(c.ref.toUpperCase())===1;
  for(const move of members) {
    const suffix=move.net.match(/^(.+)([+-]|_[PN])$/);
    if(!/^R\d+$/i.test(move.ref) || !suffix) continue;
    const body=bodies.get(move.id)!;
    if(!canTurn(body) || body.addIntoBom!==true || !unique(body)) continue;
    const pad=anchor.pins.find(p=>p.net===move.net)!;
    const input=body.pins.find(p=>p.net===move.net)!, output=body.pins.find(p=>p!==input)!;
    const peers=contacts.get(output.net)?.filter(e=>e.body!==body);
    if(!output.net || common.test(output.net) || peers?.length!==1 || !cap(peers[0].body) || !unique(peers[0].body) ||
      peers[0].body===anchor || peers[0].body.layer!==body.layer ||
      members.some(m=>m.id===peers[0].body.id)) continue;
    const {body:next,pin:end}=peers[0];
    const tail=next.pins.find(p=>p!==end)!.net;
    if(!tail || common.test(tail) || anchor.pins.some(p=>p.net===tail)) continue;
    const key=JSON.stringify([suffix[1],suffix[2].length]), list=candidates.get(key)??[];
    list.push({move,body,pad,input,output,next,end}); candidates.set(key,list);
  }
  const result:Pair<T>[]=[];
  for(const legs of candidates.values()) {
    if(legs.length!==2) continue;
    const [a,b]=legs;
    const tails=legs.map(l=>l.next.pins.find(p=>p!==l.end)!.net);
    if(tails[0]===tails[1] || tails.some(n=>legs.some(l=>l.pad.net===n || l.output.net===n))) continue;
    if(a.pad.net===b.pad.net || a.next===b.next || a.output.net===b.output.net ||
      !same(a.body,b.body) || !same(a.next,b.next)) continue;
    const n=anchorExit(a.pad,anchor.bounds), m=anchorExit(b.pad,anchor.bounds);
    const pitch=distance(a.pad,b.pad);
    if(n.x!==m.x || n.y!==m.y || Math.abs(n.depth-m.depth)>GRID ||
        pitch<300_000 || pitch>1_500_000 || n.depth>1_500_000) continue;
    const along=(p:PointNm)=>n.x*p.yNm-n.y*p.xNm;
    const lo=Math.min(along(a.pad),along(b.pad)), hi=Math.max(along(a.pad),along(b.pad));
    if(anchor.pins.some(p=>p!==a.pad && p!==b.pad && along(p)>lo && along(p)<hi &&
        Math.abs((p.xNm-a.pad.xNm)*n.x+(p.yNm-a.pad.yNm)*n.y)<pitch)) continue;
    const branches=legs.map(l=>(contacts.get(l.pad.net)??[]).filter(e=>e.body!==anchor && e.body!==l.body));
    const bridge=branches[0][0]?.body;
    if(branches.some(list=>list.length) && (!bridge || !cap(bridge) || !unique(bridge) ||
      branches.some(list=>list.length!==1 || list[0].body!==bridge))) continue;
    result.push({legs:legs.sort((l,r)=>along(l.pad)-along(r.pad)),bridge});
  }
  return result;
}

const snap=(n:number)=>Math.round(n/GRID)*GRID;
function segment(a:PointNm,b:PointNm):BoundsNm {
  return {minXNm:Math.min(a.xNm,b.xNm),maxXNm:Math.max(a.xNm,b.xNm),
    minYNm:Math.min(a.yNm,b.yNm),maxYNm:Math.max(a.yNm,b.yNm)};
}
export function channelBounds({bridge,lanes}:PairChannel) {
  return [...(bridge?[bridge.bounds]:[]),
    ...lanes.flatMap(({points})=>points.slice(1).map((q,i)=>expand(segment(points[i],q),1)))];
}
type Trial={ moves:ProposedMove[]; channel:PairChannel; reserved:BoundsNm[]; cost:number };

// u runs along the anchor edge, v points outwards. Turning towards -u puts
// the low-u leg on the inside (smaller v). This rule rotates with the chip.
function templates(pair:Pair<ProposedMove>,anchor:Body,scene:Scene,fixed:BoundsNm[]) {
  const {legs,bridge}=pair;
  const [a,b]=legs, {x,y,depth}=anchorExit(a.pad,anchor.bounds);
  const offsetNm=edgeOffset(scene,anchor,x,y);
  const envelope=placementBox(scene,anchor);
  const origin={xNm:(a.pad.xNm+b.pad.xNm)/2+x*depth,yNm:(a.pad.yNm+b.pad.yNm)/2+y*depth};
  const at=(u:number,v:number)=>({xNm:Math.round(origin.xNm-y*u+x*v),yNm:Math.round(origin.yNm+x*u+y*v)});
  const u=(p:PointNm)=>x*(p.yNm-origin.yNm)-y*(p.xNm-origin.xNm);
  const v=(p:PointNm)=>x*(p.xNm-origin.xNm)+y*(p.yNm-origin.yNm);
  const [width,length]=span(a.body.bounds);
  const pitch=width+GAP+GRID*1.5;
  const usable=expand(scene.board,-EDGE);
  const free=(box:BoundsNm)=>contains(usable,box) && fixed.every(r=>clear(box,r,GAP));
  let slot:PairChannel['bridge'], lead=200_000, split=0;
  if(bridge) {
    // A reservation is centred on the pad midpoint, not the insertion point.
    // It grants no move or rotation, even for slightly asymmetric courtyards.
    const [p,q]=bridge.pins;
    if(bridge.fixed || bridge.layer!==anchor.layer || !clear(scene.board,bridge.bounds,GAP) ||
      (p.xNm===q.xNm)===(p.yNm===q.yNm)) return [];
    const {minXNm,maxXNm,minYNm,maxYNm}=bridge.bounds;
    const mx=(p.xNm+q.xNm)/2,my=(p.yNm+q.yNm)/2;
    const sx=2*Math.max(mx-minXNm,maxXNm-mx),sy=2*Math.max(my-minYNm,maxYNm-my);
    const [h,w]=p.xNm===q.xNm?[sx,sy]:[sy,sx];
    split=distance(p,q)/2;
    // Leave room to fan out the immediate neighbours at 45 degrees before
    // the bridge. A wide cross-cap can otherwise cover several adjacent pins.
    let mouth=GAP;
    for(const p of anchor.pins) {
      if(p===a.pad || p===b.pad || Math.abs(v(p)+depth)>GRID || !p.net) continue;
      mouth=Math.max(mouth,w/2-Math.abs(u(p))+GAP);
    }
    const centre=offsetNm+Math.max(mouth+h/2,lead+Math.abs(split-u(b.pad))+GRID);
    const bounds=segment(at(-w/2,centre-h/2),at(w/2,centre+h/2));
    if(!free(bounds) || !clear(envelope,bounds,GAP)) return [];
    slot={ref:bridge.ref,bounds};
    lead=centre+h/2+GAP;
  }
  const trials:Trial[]=[];
  const nextOnBoard=legs.filter(l=>contains(scene.board,l.next.bounds)).length;
  for(const bend of [0,-1,1]) {
    const dx=bend?-y*bend:x, dy=bend?x*bend:y;
    const turns=legs.map(l=>facingTurn(l.body,l.input,-dx,-dy));
    if(turns.includes(undefined)) continue;
    const first=(slot?lead:offsetNm+GAP)+(bend?width:length)/2+GRID;
    const depths=[first,first+500_000,first+1_000_000,first+2_000_000];
    if(bend) for(const [i,l] of legs.entries()) if(contains(scene.board,l.next.bounds))
      depths.push(v(l.end)-(bend<0?i:1-i)*pitch);
    for(const d of depths) for(const offset of bend?[800_000,1_300_000,1_800_000]:[0]) {
      if(d<first-GRID/2) continue;
      const reserved:BoundsNm[]=slot?[slot.bounds]:[];
      const moves:ProposedMove[]=[], lanes:Lane[]=[];
      const bodies:Body[]=[], tails:{start:Pin;end:Pin;next:Body}[]=[];
      let cost=0;
      for(const [i,l] of legs.entries()) {
        const sign=i?1:-1;
        const start=slot?sign*split:u(l.pad);
        const centre=bend?at(bend*(Math.max(split,Math.abs(u(l.pad)))+offset+distance(l.input,l.body)),
          d+pitch*(bend<0?i:1-i)):at(sign*pitch/2,d);
        const turn=turns[i];
        const move={...l.move,dxNm:snap(centre.xNm-l.body.xNm),dyNm:snap(centre.yNm-l.body.yNm),turn:turn||undefined};
        const body=pose(l.body,move), input=body.pins.find(p=>p.net===l.pad.net)!;
        const output=body.pins.find(p=>p.net===l.output.net)!;
        if(!free(body.bounds) || !clear(envelope,placementBox(scene,body),GAP) ||
          reserved.some(r=>!clear(r,body.bounds,GAP)) || distance(input,l.pad)>REACH) break;
        const points:PointNm[]=[l.pad];
        if(slot) points.push(at(u(l.pad),200_000),at(start,200_000+Math.abs(start-u(l.pad))));
        const delta=Math.abs(u(input)-start);
        if(bend) {
          const diagonal=Math.min(delta,600_000);
          if(v(input)-diagonal<lead) break;
          points.push(at(start,v(input)-diagonal),at(start+bend*diagonal,v(input)));
        } else {
          if(v(input)<lead+delta) break;
          points.push(at(start,lead),at(u(input),lead+delta));
        }
        points.push(input);
        // Only expose the geometry of the guide, never full pin records.
        lanes.push({ref:l.body.ref,points:points.map(({xNm,yNm})=>({xNm,yNm}))});
        bodies.push(body); moves.push(move); reserved.push(body.bounds);
        cost+=points.slice(1).reduce((sum,p,j)=>sum+distance(points[j],p),0);
        if(contains(scene.board,l.next.bounds)) {
          const ex=l.end.xNm-output.xNm, ey=l.end.yNm-output.yNm;
          if(ex*dx+ey*dy<=0 || l.next.pins.some(p=>p!==l.end && intersects(output,l.end,p.bounds))) break;
          cost+=distance(l.end,output)+2*Math.abs(ex*dy-ey*dx);
          tails.push({start:output,end:l.end,next:l.next});
        }
      }
      if(moves.length!==2 || tails.length!==nextOnBoard) continue;
      const paths=lanes.map(({points})=>points.slice(1).map((q,i)=>({p:points[i],q})));
      if(paths.some((path,i)=>path.some(({p,q})=>fixed.some(r=>intersects(p,q,expand(r,150_000))) ||
        intersects(p,q,expand(bodies[1-i].bounds,150_000)) ||
        anchor.pins.some(t=>t!==legs[i].pad && intersects(p,q,t.bounds))))) continue;
      if(paths[0].some(e=>paths[1].some(f=>properCross(e.p,e.q,f.p,f.q)))) continue;
      if(tails.length===2 && properCross(tails[0].start,tails[0].end,tails[1].start,tails[1].end)) continue;
      if(tails.some(t=>fixed.some(r=>r!==t.next.bounds && intersects(t.start,t.end,expand(r,150_000))) ||
        bodies.some(c=>!c.pins.includes(t.start) && intersects(t.start,t.end,c.bounds)))) continue;
      const channel={lanes,...(slot?{bridge:slot}:{})};
      reserved.push(...channelBounds({lanes}));
      for(const t of tails) reserved.push(expand(segment(t.start,t.end),1));
      trials.push({moves,reserved,channel,cost});
    }
  }
  return trials.sort((p,q)=>p.cost-q.cost);
}

// Relaxed placement starts with an empty neighbourhood. Reserve complete
// templates before packing the other parts. Their staging poses are not a
// compact placement and cannot be scored or refitted by planPairs.
export function reserveRelaxedPairs(scene:Scene, anchor:Body, members:ProposedMove[],
    preferred:ProposedMove[]) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const groups=pairedBranches(nonDnpContacts(scene.parts),bodies,members,anchor);
  const prior=new Map(preferred.map(m=>[m.id,m]));
  const fixed=[...scene.parts.filter(c=>c!==anchor),...scene.obstacles]
    .map(c=>c.bounds).filter(r=>!clear(scene.board,r,GAP));
  const moves=new Map<string,ProposedMove>(), channels:PairChannel[]=[], reserved:BoundsNm[]=[];
  // Preserve already verified templates before allocating missing pairs.
  const seeded=(g:typeof groups[number])=>g.legs.every(l=>prior.has(l.body.id));
  groups.sort((a,b)=>Number(seeded(b))-Number(seeded(a)));
  for(const group of groups) {
    const choices=templates(group,anchor,scene,[...fixed,...reserved]);
    const trial=choices.find(t=>t.moves.every(m=>{
      const old=prior.get(m.id);
      return old && m.dxNm===old.dxNm && m.dyNm===old.dyNm && m.turn===old.turn;
    }))??choices[0];
    if(!trial) continue;
    for(const m of trial.moves) moves.set(m.id,m);
    channels.push(trial.channel);
    reserved.push(...trial.reserved);
  }
  return {moves,channels,reserved};
}

// A wide capacitor may fit on its own side but have its connected pad
// facing away from the chip. Retry that side once with just this pad reversed.
function retryCap(scene:Scene,problem:PlacementProblem,solve:typeof solvePeripherals,oriented:Body[],
    old:ProposedMove[]):Placement[] {
  const done=solve(problem);
  if(done.length!==problem.parts.length-1) return done;
  const part=problem.parts.find(p=>!done.some(v=>v.id===p.id))!;
  const initial=oriented.find(c=>c.id===part.id)!;
  if(!cap(initial) || !canTurn(initial)) return done;
  const flipped=pose(initial,{dxNm:0,dyNm:0,turn:180});
  const m=old.find(m=>m.id===part.id)!;
  const turn=(((m.turn??0)+180)%360 || undefined) as Turn|undefined;
  const pin=flipped.pins.find(p=>p.number===m.pin)!;
  const parts=problem.parts.map(p=>p===part?{...part,pin,bounds:placementBox(scene,flipped)}:p);
  return solve({...problem,parts}).map(v=>v.id===m.id?{...v,turn}:v);
}

// When both neighbours must give way, keep them on their respective sides
// of the pad midpoint. Fit clear connections first, outside the short fanout
// zone. The two remaining subproblems have disjoint usable areas.
function refitSides(problem:PlacementProblem,group:Pair<ProposedMove>,blocked:Set<string>,
    solve:(problem:PlacementProblem)=>Placement[]) {
  const {parts,anchor,usable,obstacles}=problem;
  const [a,b]=group.legs;
  const {x,y}=anchorExit(a.pad,anchor);
  const axis=x?'yNm':'xNm';
  const mid=Math.round((a.pad[axis]+b.pad[axis])/2);
  const side=(p:PointNm)=>Math.sign(p[axis]-mid);
  if(parts.some(p=>{
    const n=anchorExit(p.target,anchor);
    return n.x!==x || n.y!==y || !side(p.target);
  }) || ![-1,1].every(sign=>parts.some(p=>side(p.target)===sign))) return [];
  const first=parts.filter(p=>!blocked.has(p.id));
  if(!first.length) return [];
  const done=solve({...problem,parts:first,obstacles:[...obstacles,expand(anchor,1_500_000)]});
  if(done.length!==first.length) return [];
  const fixed=obstacles.slice();
  for(const v of done) {
    const p=first.find(p=>p.id===v.id)!;
    const bounds=translate(p.bounds,v.dxNm,v.dyNm);
    const low=x?bounds.minYNm:bounds.minXNm, high=x?bounds.maxYNm:bounds.maxXNm;
    if(side(p.target)<0 ? high>=mid : low<=mid) return [];
    fixed.push(bounds);
  }
  for(const sign of [-1,1]) {
    const rest=parts.filter(p=>blocked.has(p.id) && side(p.target)===sign);
    if(!rest.length) continue;
    const barrier={...usable};
    if(x) barrier[sign<0?'minYNm':'maxYNm']=mid;
    else barrier[sign<0?'minXNm':'maxXNm']=mid;
    done.push(...solve({...problem,parts:rest,obstacles:[...fixed,barrier]}));
  }
  return done;
}

// Reserve both legs before fitting displaced neighbours. Keep all other moves
// intact. All pairs in this pass share the same refit budget.
export function planPairs(scene:Scene,plan:Proposal,toggled?:string[],contacts=nonDnpContacts(scene.parts),refits=24) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const groups=pairedBranches(contacts,bodies,plan.moves,anchor);
  const channels:PairChannel[]=[], unresolved:string[][]=[];
  const reserved:BoundsNm[]=[];
  if(!groups.length) return {best:plan,channels,unresolved,reserved};
  const {check}=placementPolicy(scene,toggled);
  const moving=new Set(plan.moves.map(m=>m.id));
  const fixed=[...scene.parts.filter(c=>c!==anchor&&!moving.has(c.id)),...scene.obstacles]
    .map(c=>c.bounds).filter(r=>!clear(scene.board,r,GAP));
  const protectedIds=new Set<string>();
  let best=plan, budget=refits;
  function refit(problem:PlacementProblem) {
    if(budget<=0) throw new PlacementConflict();
    budget--;
    return solvePeripherals(problem);
  }
  for(const group of groups) {
    const ids=new Set(group.legs.map(l=>l.body.id));
    const others=best.moves.filter(m=>!ids.has(m.id)).map(m=>({m,c:pose(bodies.get(m.id)!,m)}));
    const blockedBefore=new Set<string>();
    const baseline=measure(scene,best,blockedBefore);
    let chosen:{trial:Trial;plan:Proposal;cost:number}|undefined;
    const trials=templates(group,anchor,scene,fixed);
    for(const {trial,includePeers,split} of trials.flatMap(trial=>[
      {trial,includePeers:false,split:false},{trial,includePeers:true,split:false},
      {trial,includePeers:true,split:true}
    ])) {
      if(chosen && trial.cost>=chosen.cost) break;
      const clashes=({c}:typeof others[number])=>trial.reserved.some(r=>!clear(c.bounds,r,GAP));
      // A bypass capacitor and a resistor can share the same anchor pad.
      // Try refitting that branch together before giving up on the pair.
      const direct=others.filter(clashes);
      const displaced=includePeers ? others.filter(e=>direct.some(d=>d.m.net===e.m.net)) : direct;
      // A feasible one-sided refit can still displace an entire RC bank.
      // Compare the split within the same cost bound and refit budget.
      if(split && !displaced.some(e=>!blockedBefore.has(e.m.id))) continue;
      if(includePeers && !split && displaced.length===direct.length) continue;
      if(displaced.some(e=>protectedIds.has(e.m.id)) || (displaced.length && budget<=0)) continue;
      const keep=others.filter(e=>!displaced.includes(e));
      let candidate:Proposal;
      try {
        candidate=check(problem=>{
          const changes=[...trial.moves];
          if(displaced.length) {
            const oriented=displaced.map(({m})=>pose(bodies.get(m.id)!,{dxNm:0,dyNm:0,turn:m.turn}));
            const parts=displaced.map(({m,c},i)=>{
              const initial=oriented[i];
              return {id:c.id,bounds:placementBox(scene,initial),pin:initial.pins.find(p=>p.net===m.net)!,
                target:anchor.pins.find(p=>p.net===m.net)!};
            });
            const subproblem={...problem,parts,obstacles:[...fixed,...trial.reserved,...keep.map(e=>placementBox(scene,e.c))]};
            const done=split ? refitSides(subproblem,group,blockedBefore,p=>retryCap(scene,p,refit,oriented,best.moves)) : refit(subproblem);
            for(const v of done) {
              const {m}=displaced.find(e=>e.m.id===v.id)!;
              changes.push({...m,...v});
            }
            if(done.length!==displaced.length) throw new PlacementConflict();
          }
          return best.moves.map(m=>changes.find(c=>c.id===m.id)??m);
        });
      } catch(error) {
        if(error instanceof PlacementConflict) continue;
        throw error;
      }
      const blockedAfter=new Set<string>();
      const q=measure(scene,candidate,blockedAfter);
      // Guide bends can make the old straight-line proxy look worse for this
      // pair. No other previously clear direct connection should lose its exit.
      if([...blockedAfter].some(id=>!ids.has(id) && !blockedBefore.has(id))) continue;
      if(q.crossings>baseline.crossings || q.escapeBlocked>baseline.escapeBlocked) continue;
      const cost=trial.cost+displaced.reduce((sum,{m,c})=>{
        const next=pose(bodies.get(m.id)!,candidate.moves.find(k=>k.id===m.id)!);
        return sum+250_000+distance(c,next);
      },0);
      if(!chosen || cost<chosen.cost) chosen={trial,plan:candidate,cost};
    }
    if(chosen) {
      best=chosen.plan;
      for(const id of ids) protectedIds.add(id);
      fixed.push(...chosen.trial.reserved);
      reserved.push(...chosen.trial.reserved);
      channels.push(chosen.trial.channel);
    } else unresolved.push(group.legs.map(l=>l.body.ref));
  }
  return {best,channels,unresolved,reserved};
}

// When extending a placement, resolve topology against the new membership
// but only test occupied slots from the previous placement.
export function checkChannels(scene:Scene,plan:Proposal,contacts:SignalIndex,members=plan.moves) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const moves=new Map(plan.moves.map(m=>[m.id,m]));
  const occupied=plan.moves.map(m=>pose(bodies.get(m.id)!,m));
  const ids=new Set(members.map(m=>m.id));
  const fixed=[...scene.parts.filter(c=>c!==anchor && !ids.has(c.id)),...scene.obstacles]
    .map(c=>c.bounds).filter(r=>!clear(scene.board,r,GAP));
  const channels:PairChannel[]=[],unresolved:string[][]=[],reserved:BoundsNm[]=[];
  for(const group of pairedBranches(contacts,bodies,members,anchor)) {
    const trial=templates(group,anchor,scene,[...fixed,...reserved]).find(t=>t.moves.every(m=>{
      const prior=moves.get(m.id);
      return prior && prior.dxNm===m.dxNm && prior.dyNm===m.dyNm && prior.turn===m.turn;
    }));
    if(!trial || occupied.some(c=>!trial.moves.some(m=>m.id===c.id) &&
      trial.reserved.some(r=>!clear(c.bounds,r,GAP)))) {
      unresolved.push(group.legs.map(l=>l.body.ref));
      continue;
    }
    channels.push(trial.channel);
    reserved.push(...trial.reserved);
  }
  return {channels,unresolved,reserved,occupied};
}

// One extra capacitor on the same captured board. Previous poses are a
// candidate only. Rebuild both the pair corridors and the current permissions.
export function extendPairs(scene:Scene,previous:Proposal,fresh:Proposal,contacts:SignalIndex,
    check:ReturnType<typeof placementPolicy>['check']) {
  const old=new Map(previous.moves.map(m=>[m.id,m]));
  if(previous.anchor!==fresh.anchor || old.size+1!==fresh.moves.length) return;
  const added=fresh.moves.filter(m=>!old.has(m.id));
  if(added.length!==1) return;
  const extra=scene.parts.find(c=>c.id===added[0].id)!;
  if(!cap(extra)) return;
  const {channels,unresolved,reserved,occupied}=checkChannels(scene,previous,contacts,fresh.moves);
  if(!channels.length || unresolved.length) return;
  const blocked=new Set<string>();
  const before=measure(scene,previous,blocked), full=measure(scene,fresh);
  let best:Proposal|undefined, score:ReturnType<typeof measure>|undefined;
  const turns:(Turn|undefined)[]=canTurn(extra)?[undefined,90,180,270]:[undefined];
  for(const turn of turns) {
    const initial=pose(extra,{dxNm:0,dyNm:0,turn});
    let candidate:Proposal;
    try {
      candidate=check(problem=>{
        const part=problem.parts.find(p=>p.id===extra.id)!;
        const pin=initial.pins.find(p=>p.number===added[0].pin)!;
        const [move]=solvePeripherals({...problem,parts:[{...part,pin,bounds:placementBox(scene,initial)}],
          obstacles:[...problem.obstacles,...occupied.map(c=>placementBox(scene,c)),...reserved]});
        if(!move || reserved.some(r=>!clear(translate(initial.bounds,move.dxNm,move.dyNm),r,GAP))) throw new PlacementConflict();
        return [...previous.moves,{...move,turn}];
      });
    } catch(error) {
      if(error instanceof PlacementConflict) continue;
      throw error;
    }
    const after=new Set<string>(), q=measure(scene,candidate,after);
    if([...after].some(id=>id!==extra.id && !blocked.has(id)) ||
      q.crossings>full.crossings || q.blocked>full.blocked ||
      q.escapeBlocked>Math.max(before.escapeBlocked,full.escapeBlocked)) continue;
    if(!score || q.crossings<score.crossings || q.crossings===score.crossings &&
      (q.escapeBlocked<score.escapeBlocked || q.escapeBlocked===score.escapeBlocked && q.totalNm<score.totalNm)) {
      best=candidate; score=q;
    }
  }
  if(best && score) return {best,channels,unresolved:[] as string[][],score,reserved};
}
