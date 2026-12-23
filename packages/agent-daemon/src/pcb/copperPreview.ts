import type { CopperEvidence } from './pcbCopperCapture.js';
import type { drawing } from './layoutService.js';
import type { Proposal } from './peripheralPolicy.js';
import type { PointNm } from './peripheralTypes.js';
import type { BoundsNm } from './padBounds.js';
import { clear, expand, requireState, type Body, type Pin, type Scene } from './scene.js';
import { inside, point, search, tooClose, visibility } from './guideSearch.js';
import { anchorExit } from './placementQuality.js';
import { landing } from './routeGuides.js';
import { pose } from './pose.js';
import { ground } from './signalPaths.js';

type Segment={
  id:string;layer:'top'|'bottom';net:string;widthMm:number;
  status:'proposed'|'preserved'|'unsupported';fromRef:string;fromPin:string;
  toRef?:string;toPin?:string;points:PointNm[];reason?:string;
  checks:{sameLayer:boolean;clearanceOk:boolean;boardEdgeOk:boolean;connected:boolean};
};
type Terminal={body:Body;pin:Pin};
type Stroke={net:string;a:PointNm;b:PointNm;width:number};
const xy=(p:PointNm)=>point(p.xNm,p.yNm);
const distance=(p:PointNm,q:PointNm)=>Math.hypot(p.xNm-q.xNm,p.yNm-q.yNm);
const layerName=(n:number)=>n===1?'top' as const:'bottom' as const;
const steps=(path:PointNm[])=>path.slice(1).map((b,i)=>({a:path[i],b}));
const octilinear=(a:PointNm,b:PointNm)=>{
  const x=Math.abs(a.xNm-b.xNm),y=Math.abs(a.yNm-b.yNm);
  return (x>0 || y>0) && (!x || !y || x===y);
};

// Distance between a round trace and a pad rectangle. A square-inflated box
// is only a broad phase: its corner can falsely close a legal 45° fanout.
export function tooCloseToBox(a:PointNm,b:PointNm,box:BoundsNm,gap:number) {
  const {minXNm:x,maxXNm:u,minYNm:y,maxYNm:v}=box;
  if(Math.max(a.xNm,b.xNm)+gap<x || Math.min(a.xNm,b.xNm)-gap>u ||
    Math.max(a.yNm,b.yNm)+gap<y || Math.min(a.yNm,b.yNm)-gap>v) return false;
  if(inside(a,box) || inside(b,box)) return true;
  const sw=point(x,y),se=point(u,y),ne=point(u,v),nw=point(x,v);
  return tooClose(a,b,sw,se,gap) || tooClose(a,b,se,ne,gap) ||
    tooClose(a,b,ne,nw,gap) || tooClose(a,b,nw,sw,gap);
}

// New search from actual posed pads. Guide paths are only reservations for
// other nets' exits, never accepted as proof of contact or as proposed copper.
export function previewCopper(scene:Scene,plan:Proposal,view:ReturnType<typeof drawing>,data:CopperEvidence) {
  const {rules:r}=data;
  requireState(r && [r.width,r.minWidth,r.maxWidth,r.pad,r.track,r.edge,r.other].every(n=>Number.isSafeInteger(n)&&n>0)
    && r.minWidth<=r.width && r.width<=r.maxWidth,'缺少可核实的补线规则');
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const layer=anchor.layer;
  requireState(layer===1 || layer===2,'补线仅支持顶层和底层');
  const placed=plan.moves.map(m=>pose(bodies.get(m.id)!,m));
  const selected=new Set([anchor.id,...placed.map(c=>c.id)]);
  const pads=new Set(data.pads),nets=new Set(data.nets);
  const segments:Segment[]=[],tracks:Stroke[]=[];
  const radius=Math.ceil(r.width/2),edge=r.edge+radius,padGap=r.pad+radius;
  const inset=expand(scene.board,-edge);
  const board={minXNm:Math.max(inset.minXNm,view.crop.minXNm),maxXNm:Math.min(inset.maxXNm,view.crop.maxXNm),
    minYNm:Math.max(inset.minYNm,view.crop.minYNm),maxYNm:Math.min(inset.maxYNm,view.crop.maxYNm)};
  const fixed=scene.parts.filter(c=>!selected.has(c.id) && !clear(c.bounds,board,r.other+radius))
    .map(c=>expand(c.bounds,r.other+radius));
  const lines=new Map(data.lines.map(l=>[l.id,l]));
  const occupiedNets=new Set<string>();
  for(const o of scene.obstacles) {
    if(clear(o.bounds,board,r.other+radius)) continue;
    const l=lines.get(o.id);
    if(o.type==='Line' && l && l.layer===o.layer && l.net===o.net && [1,2].includes(l.layer) &&
      [l.a.xNm,l.a.yNm,l.b.xNm,l.b.yNm,l.width].every(Number.isSafeInteger) && l.width>0 &&
      inside(l.a,o.bounds) && inside(l.b,o.bounds) &&
      Math.abs(Math.abs(l.a.xNm-l.b.xNm)+l.width-(o.bounds.maxXNm-o.bounds.minXNm))<=5100 &&
      Math.abs(Math.abs(l.a.yNm-l.b.yNm)+l.width-(o.bounds.maxYNm-o.bounds.minYNm))<=5100) {
      segments.push({id:'existing-'+segments.length,layer:layerName(l.layer),net:l.net,widthMm:l.width/1e6,
        status:'preserved',fromRef:'已有铜',fromPin:'',points:[xy(l.a),xy(l.b)],
        checks:{sameLayer:l.layer===layer,clearanceOk:false,boardEdgeOk:false,connected:false}});
      if(l.layer!==layer) continue;
      // Native line coordinates can round to 0.1 mil. Reserve an extra
      // 0.2 mil per side when checking them against new copper.
      tracks.push({...l,width:l.width+10160});
    } else {
      // Includes vias, regions, keepouts, board voids, and unrecognised copper. Bounding
      // boxes intentionally over-block; unsupported shapes are never deleted.
      const padMargin = o.type === 'BoardVoid' || o.layer === 11 ? r.edge : r.other;
      fixed.push(expand(o.bounds, padMargin + radius));
    }
    if(o.net) occupiedNets.add(o.net);
  }
  const exits=view.routes.filter(g=>g.kind==='exit');
  for(const g of exits) if(!g.reason)
    for(const step of steps(g.points)) tracks.push({...step,net:g.net,width:r.width});
  const verified=(t:Terminal)=>pads.has(t.pin.id) && t.pin.layer===layer && t.body.layer===layer &&
    t.body.addIntoBom!==false && inside(t.pin,t.pin.bounds) &&
    t.body.pins.filter(p=>p.number===t.pin.number).length===1;
  const trees=new Map<Pin,Terminal[]>();
  const budget={left:8000};
  function pathBetween(from:Terminal,to:Terminal) {
    const {pin:start}=from,goal=to.pin;
    if(!inside(start,board) || !inside(goal,board)) return;
    const net=goal.net;
    const boxes=fixed.slice(),foreignPads:Pin[]=[];
    for(const c of [anchor,...placed]) {
      for(const p of c.pins) if(p!==start && p!==goal) foreignPads.push(p);
      if(c!==anchor) {
        const end=c===from.body?start:c===to.body?goal:undefined;
        boxes.push(end?landing(c,end,radius):expand(c.bounds,radius));
      }
    }
    // A paired trace may traverse its own reserved slot only along the
    // specific pad axis. It still has to pass all real width/spacing checks.
    let lane:PointNm[]|undefined;
    for(const pair of view.channels??[]) {
      const member=pair.lanes.find(l=>l.ref===to.body.ref);
      if(member) lane=member.points;
      else if(pair.bridge) boxes.push(expand(pair.bridge.bounds,padGap));
    }
    const foreign=tracks.filter(t=>t.net!==net);
    const visible=visibility(board,boxes,[],net);
    const free=(a:PointNm,b:PointNm)=>visible(a,b) && !foreignPads.some(p=>
      tooCloseToBox(a,b,p.bounds,pads.has(p.id)?padGap:r.other+radius)) && !foreign.some(t=>
      tooClose(a,b,t.a,t.b,r.track+radius+Math.ceil(t.width/2)));
    const prefix=[xy(start)];
    if(from.body===anchor) {
      const {x,y,depth}=anchorExit(start,anchor.bounds);
      if(depth>1_500_000) return;
      const d=lane && lane.length>1?distance(start,lane[1]):depth+radius+1;
      if(d<=depth+radius) return;
      const tip=point(start.xNm+x*d,start.yNm+y*d);
      if(lane && (lane.length<2 || distance(tip,lane[1])!==0)) return;
      if(!free(start,tip)) return;
      prefix.push(tip);
    }
    boxes.push(expand(anchor.bounds,radius));
    const path=lane?lane.map(xy):search(prefix,goal,free,budget);
    if(!path || path.length<2 || distance(path[0],start)!==0 || distance(path.at(-1)!,goal)!==0) return;
    // Recheck the actual line segments after simplification, not just grid
    // samples. Reinsert the validated lead if it merged into a straight run.
    if(prefix.length===2 && distance(path[1],prefix[1])>0) path.splice(1,0,prefix[1]);
    if(!steps(path).every(({a,b},i)=>octilinear(a,b) && inside(a,board) && inside(b,board) &&
      ((i===0 && prefix.length===2) || free(a,b)))) return;
    return path;
  }
  const jobs=plan.moves.flatMap((m,i)=>{
    const body=placed[i];
    if(body.addIntoBom===false) return [];
    const pin=body.pins.find(p=>p.number===m.pin && p.net===m.net)!;
    const root=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    return [{body,pin,root}];
  }).sort((a,b)=>distance(a.pin,a.root)-distance(b.pin,b.root));
  for(const {body,pin,root} of jobs) {
    const net=pin.net;
    const item:Segment={id:'local-'+segments.length,net,layer:layerName(layer),widthMm:r.width/1e6,
      fromRef:anchor.ref,fromPin:root.number,toRef:body.ref,toPin:pin.number,points:[],status:'unsupported',
      checks:{sameLayer:pin.layer===layer && root.layer===layer,clearanceOk:false,boardEdgeOk:false,connected:false}};
    segments.push(item);
    const target={body,pin},source={body:anchor,pin:root};
    if(!item.checks.sameLayer) item.reason='非同层焊盘，需换层';
    else if(!verified(target) || !verified(source)) item.reason='未核实实体焊盘形状、编号或装配';
    else if(!nets.has(net) || ground.test(net)) item.reason='特殊网络规则或地回流待核对';
    else if(occupiedNets.has(net)) item.reason='局部已有同网铜，暂不自动续接';
    else if(!inside(pin,inset) || !inside(root,inset)) item.reason='端点距板边不足';
    if(item.reason) continue;
    // Each accepted path touches two verified same-net pad centres. Only
    // terminals already connected to this exact anchor pin may extend a tree.
    const tree=trees.get(root)??[source];
    const options=tree.slice().sort((a,b)=>distance(a.pin,pin)-distance(b.pin,pin));
    for(const from of options) {
      const path=pathBetween(from,target);
      if(!path) continue;
      item.fromRef=from.body.ref;item.fromPin=from.pin.number;item.points=path;
      item.status='proposed';
      item.checks={sameLayer:true,clearanceOk:true,boardEdgeOk:true,connected:true};
      for(const step of steps(path)) tracks.push({...step,net,width:r.width});
      tree.push(target);trees.set(root,tree);
      break;
    }
    if(!item.points.length) item.reason=!budget.left?'局部补线预算已用完':
      view.channels?.some(c=>c.lanes.some(l=>l.ref===body.ref))?'成组通道未通过线宽、间距或端点核验':
        '按当前线宽、间距、禁布及外引约束未找到路径';
  }
  for(const g of view.routes) if(g.kind==='local' && !segments.some(s=>s.toRef===g.ref && s.toPin===g.pin && s.net===g.net))
    segments.push({id:'unverified-'+segments.length,layer:layerName(layer),net:g.net,widthMm:r.width/1e6,
      status:'unsupported',fromRef:g.ref,fromPin:g.pin,points:[],reason:'非主件直连支路，仍需核实另一端',
      checks:{sameLayer:false,clearanceOk:false,boardEdgeOk:false,connected:false}});
  return {segments,exits:exits.length,unresolvedExits:exits.filter(e=>e.reason).length,
    widthMm:r.width/1e6,padMm:r.pad/1e6,trackMm:r.track/1e6,edgeMm:r.edge/1e6};
}
