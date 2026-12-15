import { intersects, properCross } from './placementQuality.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm as Point } from './peripheralTypes.js';
import { expand } from './scene.js';

// Centreline estimates only. The editor's actual widths and rule deck aren't
// available here. Keep clearance between whole segments, including their ends.
const spacing=250_000, step=200_000;
export const margin=150_000;
export const point=(xNm:number,yNm:number)=>({xNm,yNm});
const span=(a:Point,b:Point)=>({minXNm:Math.min(a.xNm,b.xNm),maxXNm:Math.max(a.xNm,b.xNm),
  minYNm:Math.min(a.yNm,b.yNm),maxYNm:Math.max(a.yNm,b.yNm)});
export type Track={net:string;a:Point;b:Point;bounds:BoundsNm};
export function reserve(tracks:Track[],net:string,points:Point[]) {
  for(let i=1;i<points.length;i++) {
    const a=points[i-1],b=points[i];
    tracks.push({net,a,b,bounds:expand(span(a,b),spacing)});
  }
}
function near(p:Point,a:Point,b:Point) {
  return distanceSquared(p,a,b)<spacing**2;
}
function distanceSquared(p:Point,a:Point,b:Point) {
  const x=p.xNm-a.xNm,y=p.yNm-a.yNm,u=b.xNm-a.xNm,v=b.yNm-a.yNm;
  const t=Math.max(0,Math.min(1,(x*u+y*v)/(u*u+v*v||1)));
  return (x-t*u)**2+(y-t*v)**2;
}
export function tooClose(a:Point,b:Point,c:Point,d:Point,gap:number) {
  if(Math.max(a.xNm,b.xNm)+gap<Math.min(c.xNm,d.xNm) || Math.max(c.xNm,d.xNm)+gap<Math.min(a.xNm,b.xNm) ||
    Math.max(a.yNm,b.yNm)+gap<Math.min(c.yNm,d.yNm) || Math.max(c.yNm,d.yNm)+gap<Math.min(a.yNm,b.yNm)) return false;
  return properCross(a,b,c,d) || Math.min(distanceSquared(a,c,d),distanceSquared(b,c,d),
    distanceSquared(c,a,b),distanceSquared(d,a,b))<gap**2;
}
export function inside(p:Point,b:BoundsNm) {
  return p.xNm>=b.minXNm && p.xNm<=b.maxXNm && p.yNm>=b.minYNm && p.yNm<=b.maxYNm;
}
export function visibility(board:BoundsNm,boxes:BoundsNm[],tracks:Track[],net:string) {
  return (a:Point,b:Point)=>{
    if(!inside(b,board)) return false;
    const x=Math.min(a.xNm,b.xNm),y=Math.min(a.yNm,b.yNm);
    const u=Math.max(a.xNm,b.xNm),v=Math.max(a.yNm,b.yNm);
    for(const r of boxes) {
      if(x<=r.maxXNm && y<=r.maxYNm && u>=r.minXNm && v>=r.minYNm && intersects(a,b,r)) return false;
    }
    for(const {net:other,a:c,b:d,bounds:r} of tracks) {
      if(other===net || x>r.maxXNm || y>r.maxYNm || u<r.minXNm || v<r.minYNm) continue;
      if(properCross(a,b,c,d)||near(a,c,d)||near(b,c,d)||near(c,a,b)||near(d,a,b)) return false;
    }
    return true;
  };
}

export type Exit={x:number;y:number;limit:number};
const dirs=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];
type Node={p:Point;cost:number;rank:number;prev?:Node;dir:number};
function simplify(path:Point[]) {
  const out:Point[]=[];
  for(const p of path) {
    const a=out.at(-2),b=out.at(-1);
    if(b && b.xNm===p.xNm && b.yNm===p.yNm) continue;
    if(a && b && Math.sign(b.xNm-a.xNm)===Math.sign(p.xNm-b.xNm)
      && Math.sign(b.yNm-a.yNm)===Math.sign(p.yNm-b.yNm)) out.pop();
    out.push(point(p.xNm,p.yNm));
  }
  return out;
}
// Try both exact octilinear joins from each visited point. Exit goals are
// half-planes, so the search can slide sideways past a row of passives.
export function search(prefix:Point[],goal:Point|Exit,free:ReturnType<typeof visibility>,budget:{left:number}) {
  const start=prefix.at(-1)!;
  const open:Node[]=[{p:start,cost:0,rank:0,dir:-1}];
  const seen=new Map<string,number>();
  for(let n=0;open.length && n<210 && budget.left>0;n++) {
    budget.left--;
    let index=0;
    for(let i=1;i<open.length;i++) if(open[i].rank<open[index].rank) index=i;
    const cur=open[index],p=cur.p;
    open[index]=open[open.length-1];open.pop();
    const tail=()=>{
      const path:Point[]=[];
      for(let a:Node|undefined=cur;a?.prev;a=a.prev)path.push(a.p);
      return prefix.concat(path.reverse());
    };
    if('limit' in goal) {
      const {x,y,limit}=goal,d=Math.max(0,limit-x*p.xNm-y*p.yNm);
      const q=point(p.xNm+x*d,p.yNm+y*d);
      if(free(p,q)) return simplify([...tail(),q]);
    } else {
      const dx=goal.xNm-p.xNm,dy=goal.yNm-p.yNm,t=Math.min(Math.abs(dx),Math.abs(dy));
      const x=Math.sign(dx)*t,y=Math.sign(dy)*t;
      for(const q of [point(p.xNm+x,p.yNm+y),point(goal.xNm-x,goal.yNm-y)]) {
        if(free(p,q) && free(q,goal)) return simplify([...tail(),q,goal]);
      }
    }
    for(let i=0;i<8;i++) {
      const turn=cur.dir<0?0:Math.min(Math.abs(i-cur.dir),8-Math.abs(i-cur.dir));
      if(turn>2) continue;
      const [x,y]=dirs[i],q=point(p.xNm+x*step,p.yNm+y*step);
      const cost=cur.cost+(i%2?1.414:1)*step+turn*110_000;
      const key=q.xNm+','+q.yNm;
      if((seen.get(key)??Infinity)<=cost || !free(p,q)) continue;
      seen.set(key,cost);
      const h='limit' in goal?Math.max(0,goal.limit-goal.x*q.xNm-goal.y*q.yNm)
        :Math.hypot(goal.xNm-q.xNm,goal.yNm-q.yNm);
      open.push({p:q,cost,rank:cost+1.35*h,prev:cur,dir:i});
    }
  }
}
