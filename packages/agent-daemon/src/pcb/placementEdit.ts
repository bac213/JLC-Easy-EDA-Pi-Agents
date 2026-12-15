import { clear, contains, EDGE, expand, GAP, GRID, requireState, translate, type Scene } from './scene.js';
import { canTurn, canTurnCap, facingTurn, pose, type Turn } from './pose.js';
import { placementPolicy, type Placement, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { intersects, measure } from './placementQuality.js';
import { nonDnpContacts } from './signalPaths.js';
import { checkChannels } from './pairedPlacement.js';
import { priorityRequest, type PriorityNote } from './placementPriority.js';
import { inspectFeeds, type FeedReview } from './feedEscape.js';
import { placementBox } from './assembly.js';

type Single =
  | {kind:'move';ref:string;rightMm:number;upMm:number;turn?:Turn}
  | {kind:'rotate';ref:string;turn:Turn}
  | {kind:'swap';ref:string;peer:string;turn?:Turn};
export type Edit=Single|{kind:'batch';edits:Single[]};
const singleRefs=(edit:Single)=>edit.kind==='swap'?[edit.ref,edit.peer]:[edit.ref];
export const editRefs=(edit:Edit)=>edit.kind==='batch'?edit.edits.flatMap(singleRefs):singleRefs(edit);
export function readEdit(raw:unknown):Edit|{kind:'undo'|'reset'} {
  requireState(raw && typeof raw==='object' && !Array.isArray(raw),'调整请求无效');
  const {kind,ref,turn,peer,rightMm,upMm}=raw as Record<string,unknown>;
  const fields=(...names:string[])=>requireState(Object.keys(raw).every(k=>k==='kind'||names.includes(k)),'不接受额外的调整参数');
  if(kind==='undo' || kind==='reset') {fields();return {kind};}
  if(kind==='batch') {
    fields('edits');
    const items=(raw as Record<string,unknown>).edits;
    requireState(Array.isArray(items) && items.length>=2 && items.length<=3,'一组调整限 2–3 步');
    const edits=items.map((item):Single=>{
      requireState(item?.kind!=='batch','不允许嵌套调整');
      const step=readEdit(item);
      requireState('ref' in step,'组合调整仅支持移动、旋转或交换');
      return step;
    });
    const refs=edits.flatMap(singleRefs);
    requireState(new Set(refs).size===refs.length,'一组内不能重复调整同一器件');
    return {kind,edits};
  }
  requireState(typeof ref==='string' && (turn===undefined || turn===90 || turn===180 || turn===270),'位号或旋转角度无效');
  if(kind==='rotate') {
    fields('ref','turn');
    requireState(turn,'未指定旋转角度');
    return {kind,ref,turn};
  }
  if(kind==='swap') {
    fields('ref','peer','turn');
    requireState(typeof peer==='string' && peer!==ref,'请选择另一颗拟放器件');
    return {kind,ref,peer,turn};
  }
  fields('ref','turn','rightMm','upMm');
  requireState(kind==='move' && typeof rightMm==='number' && typeof upMm==='number' &&
    [rightMm,upMm].every(n=>Number.isSafeInteger(Math.round(n*1e6))),'调整位移无效');
  return {kind,ref,rightMm,upMm,turn};
}

// Offsets are hints relative to the last preview. Search the component's own
// grid, then independently reconstruct the full proposal against the capture.
export function snapEdit(scene:Scene,plan:Proposal,toggled:string[],edit:Edit):Proposal {
  // No intermediate plan reaches the ticket. Failure drops the entire group.
  if(edit.kind==='batch') return edit.edits.reduce((p,e)=>snapEdit(scene,p,toggled,e),plan);
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  function member(ref:string) {
    const found=plan.moves.filter(m=>m.ref===ref);
    requireState(found.length===1,'只能调整本次拟放的器件');
    return found[0];
  }
  const first=member(edit.ref),second=edit.kind==='swap'?member(edit.peer):undefined;
  const usable=expand(scene.board,-EDGE);
  const fixed=scene.parts.map(v=>({ref:v.ref,box:v===anchor?placementBox(scene,v):v.bounds}));
  for(const m of plan.moves) if(m!==first && m!==second)
    fixed.push({ref:m.ref,box:placementBox(scene,pose(bodies.get(m.id)!,m))});
  const radius=1_500_000;
  const conflicts=new Set<string>();
  function slots(m:ProposedMove,other?:ProposedMove,rotate?:Turn) {
    const body=bodies.get(m.id)!;
    requireState(!rotate || canTurn(body) || canTurnCap(body),'此封装暂不支持旋转');
    const turn=(((m.turn??0)+(rotate??0))%360 || undefined) as Turn|undefined;
    const c=pose(body,{...m,turn});
    const dest=other && pose(bodies.get(other.id)!,other);
    const x=dest?dest.xNm-c.xNm:edit.kind==='move'?Math.round(edit.rightMm*1e6):0;
    const y=dest?dest.yNm-c.yNm:edit.kind==='move'?Math.round(edit.upMm*1e6):0;
    const solidDrop=translate(c.bounds,x,y);
    if(!other) requireState(contains(expand(usable,radius),solidDrop),'落点超出可用板框，请移回板内');
    const envelope=placementBox(scene,c);
    const drop=translate(envelope,x,y),window=expand(drop,radius);
    const local=fixed.filter(v=>!clear(v.box,window,GAP));
    const copper=scene.obstacles.filter(o=>!clear(o.bounds,window,GAP));
    if(!contains(usable,solidDrop)) conflicts.add('板边');
    for(const v of local) if(!clear(v.box,drop,GAP)) conflicts.add(v.ref||'其他器件');
    if(copper.some(o=>!clear(o.bounds,solidDrop,GAP))) conflicts.add('铜线或障碍');
    const options=[];
    // Visit nearest grid lines first and stop once farther rows cannot win.
    function offsets(n:number) {
      const from=Math.ceil((n-radius)/GRID),to=Math.floor((n+radius)/GRID);
      return Array.from({length:to-from+1},(_,i)=>(from+i)*GRID).sort((a,b)=>Math.abs(a-n)-Math.abs(b-n));
    }
    const ys=offsets(y);
    let limit=radius**2;
    for(const dx of offsets(x)) {
      if((dx-x)**2>limit) break;
      for(const dy of ys) {
        const cost=(dx-x)**2+(dy-y)**2;
        if(cost>limit) break;
        const bounds=translate(envelope,dx,dy),solid=translate(c.bounds,dx,dy);
        if(!contains(usable,solid) || local.some(v=>!clear(v.box,bounds,GAP)) ||
          copper.some(o=>!clear(o.bounds,solid,GAP))) continue;
        const motion={id:m.id,dxNm:m.dxNm+dx,dyNm:m.dyNm+dy,turn};
        options.push({motion,bounds,cost});
        if(!other) limit=cost;
      }
    }
    return options.sort((a,b)=>a.cost-b.cost);
  }
  const changes=new Map<string,Placement>();
  function fit(left:ReturnType<typeof slots>,right:ReturnType<typeof slots>) {
    let cost=Infinity;
    for(const a of left) {
      if(a.cost>=cost) break;
      if(!second) {changes.set(first.id,a.motion);break;}
      for(const b of right) {
        if(a.cost+b.cost>=cost) break;
        if(!clear(a.bounds,b.bounds,GAP)) continue;
        changes.set(first.id,a.motion);changes.set(second.id,b.motion);
        cost=a.cost+b.cost;
        break;
      }
    }
  }
  const left=slots(first,second,edit.turn),right=second?slots(second,first):[];
  fit(left,right);
  if(second && !changes.size) {
    // Try the destination pad axis only if keeping the orientations failed.
    // An explicit rotation during a drag always wins over this fallback.
    function align(m:ProposedMove,other:ProposedMove) {
      const body=bodies.get(m.id)!;
      if(!canTurn(body) && !canTurnCap(body)) return;
      const src=pose(body,m),dest=pose(bodies.get(other.id)!,other);
      const pad=dest.pins.find(p=>p.number===other.pin)!,far=dest.pins.find(p=>p!==pad)!;
      const angle=facingTurn(src,src.pins.find(p=>p.number===m.pin)!,Math.sign(pad.xNm-far.xNm),Math.sign(pad.yNm-far.yNm));
      if(angle===90 || angle===270) return angle;
    }
    const a=!edit.turn && align(first,second),b=align(second,first);
    if(a || b) fit(a?slots(first,second,a):left,b?slots(second,first,b):right);
  }
  const reason=conflicts.size?'落点与 '+[...conflicts].slice(0,4).join('、')+' 的占用或留空冲突':
    second?'交换后两件间距不足':'落点附近没有可用网格';
  requireState(changes.size,reason+'，附近 1.5 mm 内无可用位置');
  const next=placementPolicy(scene,toggled).checkEdits(plan.moves.map(m=>changes.get(m.id)??m));
  requireState(JSON.stringify(next.moves)!==JSON.stringify(plan.moves),conflicts.size?reason+'，已吸附回原位':'已在最近的网格位置');
  return next;
}

// Re-evaluate the routes and priorities for this exact placement. Never run
// a repair pass here: it might move parts the operator deliberately left alone.
export function inspectEdit(scene:Scene,plan:Proposal,notes:PriorityNote[],feeds:FeedReview[]) {
  const contacts=nonDnpContacts(scene.parts);
  const {channels,unresolved,reserved,occupied:placed}=checkChannels(scene,plan,contacts);
  const request=priorityRequest(scene,plan,contacts,channels,unresolved);
  const anchor=scene.parts.find(c=>c.id===plan.anchor)!;
  const blocked=new Set<string>();
  measure(scene,plan,blocked);
  const priorities=notes.map(note=>{
    const group=request.groups.find(g=>g.caps.some(c=>c.ref===note.ref));
    const c=placed.find(c=>c.ref===note.ref);
    if(!group || !c) return {...note,met:false};
    const t=anchor.pins.find(p=>p.number===group.target && p.net===group.net)!;
    const pad=c.pins.find(p=>p.net===t.net)!;
    const distance=Math.hypot(t.xNm-pad.xNm,t.yNm-pad.yNm);
    const met=!blocked.has(c.id) && !reserved.some(b=>intersects(t,pad,b)) && placed.every(v=>{
      if(v.ref!==group.feedRef && !group.caps.some(k=>k.ref===v.ref)) return true;
      const pin=v.pins.find(p=>p.net===t.net)!;
      return Math.hypot(t.xNm-pin.xNm,t.yNm-pin.yNm)>=distance;
    });
    return {...note,met};
  });
  return {channels,unresolved,priorities,feeds:inspectFeeds(scene,plan,placed,reserved,request.ports,feeds)};
}
