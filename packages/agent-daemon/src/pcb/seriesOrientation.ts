import { canTurn, pose, type Turn } from './pose.js';
import { common, placementPolicy, PlacementConflict, type Proposal } from './peripheralPolicy.js';
import { intersects, measure } from './placementQuality.js';
import { contains, type Body, type Pin, type Scene } from './scene.js';
import { channelBounds, type PairChannel } from './pairedPlacement.js';
import { nonDnpContacts } from './signalPaths.js';

const distance=(p:Pin,q:Pin)=>Math.hypot(p.xNm-q.xNm,p.yNm-q.yNm);

// One fixed-centre alternative per approved resistor. A half turn keeps the
// same slot, so late entries don't need another whole-board placement search.
export function orientSeries(scene:Scene, plan:Proposal, toggled?:string[], channels:PairChannel[]=[],
    contacts=nonDnpContacts(scene.parts)) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  if(anchor.addIntoBom!==true) return plan;
  const grouped=new Set(channels.flatMap(c=>c.lanes.map(l=>l.ref)));
  const moving=new Map(plan.moves.map(m=>[m.id,m]));
  const occupied=scene.parts.map(c=>{
    const m=moving.get(c.id);
    return m?pose(c,m):c;
  });
  const slots=channels.flatMap(channelBounds);

  let best=plan;
  let policy:ReturnType<typeof placementPolicy>|undefined;
  for(const m of plan.moves) {
    if(!/^R\d+$/i.test(m.ref) || grouped.has(m.ref)) continue;
    const body=bodies.get(m.id)!;
    if(!canTurn(body) || body.addIntoBom!==true || contacts.get(m.net)?.length!==2) continue;
    const target=anchor.pins.find(p=>p.net===m.net && p.number===m.target)!;
    const farNet=body.pins.find(p=>p.net!==m.net)?.net;
    if(!farNet || common.test(farNet) || scene.obstacles.some(o=>o.net===farNet)) continue;
    const peers=contacts.get(farNet)?.filter(e=>e.body!==body);
    if(!peers?.length || peers.length>8) continue;
    const peer=peers[0].body;
    if(peer===anchor || peer.addIntoBom!==true || moving.has(peer.id) ||
      peers.some(e=>e.body!==peer)) continue;

    // The other device may have several electrically common pins. Its staging
    // position has no geometric meaning until the whole body is on the board.
    const ends=contains(scene.board,peer.bounds)?peers.map(e=>e.pin):[];
    function access(c:Body) {
      const near=c.pins.find(p=>p.net===m.net)!, far=c.pins.find(p=>p.net===farNet)!;
      const end=ends.reduce<Pin|undefined>((a,p)=>!a||distance(far,p)<distance(far,a)?p:a,undefined);
      const through=intersects(near,target,far.bounds) || !!end && intersects(far,end,near.bounds);
      const blocked=!!end && (occupied.some(o=>o.id!==c.id && (o===peer ?
          o.pins.some(p=>p.net!==farNet && intersects(far,end,p.bounds)) : intersects(far,end,o.bounds))) ||
        scene.obstacles.some(o=>intersects(far,end,o.bounds)) || slots.some(b=>intersects(far,end,b)));
      return {through,blocked,length:distance(near,target)+(end?distance(far,end):0),
        reserved:slots.some(b=>intersects(near,target,b))};
    }
    const turn=((m.turn??0)+180)%360;
    const flip={...m,turn:turn?turn as Turn:undefined};
    const before=access(pose(body,m)), after=access(pose(body,flip));
    if(after.through || after.blocked || after.reserved) continue;
    if(!before.through && !before.blocked && after.length+10_000>=before.length) continue;
    policy??=placementPolicy(scene,toggled);
    let candidate:Proposal;
    try {
      candidate=policy.check(()=>best.moves.map(v=>v.id===m.id?flip:v));
    } catch(error) {
      if(error instanceof PlacementConflict) continue;
      throw error;
    }
    const blocked=new Set<string>();
    const q=measure(scene,candidate,blocked), prior=measure(scene,best);
    if(blocked.has(m.id) || q.blocked>prior.blocked || q.crossings>prior.crossings ||
        q.escapeBlocked>prior.escapeBlocked || q.mstNm>prior.mstNm) continue;
    best=candidate;
  }
  return best;
}
