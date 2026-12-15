import { pairedBranches } from './pairedPlacement.js';
import { common, ground, type SignalIndex } from './signalPaths.js';
import type { Body, Scene } from './scene.js';
import type { Link, Scope } from './peripheralScope.js';

export type SignalRole = {kind:'series'} | {kind:'shunt'|'bias'|'feed';rail:string} |
  {kind:'bypass';via:string;rail:string};
export type PairGroup = {kind:'pair';net:string;refs:string[];next:string[];bridge?:string};
const rail=/(?:^|[_+\-/])(?:V(?:CC|DD|BAT|BUS|IN)|[ADP]?\d+(?:\.\d+)?V\d*)(?:$|[_+\-/])/i;
type Confirmed = (body:Body)=>boolean;

// Low-ohm feeds are ambiguous. Restrict this heuristic to unnamed local
// nodes with a bank of parallel capacitors, never a named signal or pull-up.
export function localSupply(index:SignalIndex,anchor:Body,net:string,confirmed:Confirmed) {
  const branches=(index.get(net)??[]).filter(e=>e.body!==anchor);
  const caps:Body[]=[];
  let feed:Body|undefined, supply='', returnNet='';
  for(const {body,pin} of branches) {
    if(!confirmed(body) || body.pins.length!==2) return;
    const other=body.pins.find(p=>p!==pin)!.net;
    if(/^C\d+$/i.test(body.ref) && /^[ADP]?GND\d*$/i.test(other)) {
      if(returnNet && returnNet!==other) return;
      returnNet=other; caps.push(body); continue;
    }
    if(feed || !/^(?:L|FB|R)\d+$/i.test(body.ref) || !rail.test(other) || ground.test(other)) return;
    feed=body; supply=other;
  }
  if(!feed || !caps.length) return;
  if(/^R/i.test(feed.ref)) {
    const r=feed.name?.trim().match(/^(\d+(?:\.\d+)?)\s*(?:Ω|ohms?|R)$/i);
    if(!r || Number(r[1])>10 || !/^\$\d+N\d+$/i.test(net) || caps.length<2 ||
      !/^(?:\+)?(?:V(?:CC|DD|BAT|BUS|IN)|[ADP]?\d+(?:\.\d+)?V\d*)(?:_\w+)?$/i.test(supply)) return;
  }
  return {feed,caps,returnNet,supply};
}

function role(index:SignalIndex,anchor:Body,link:Link,confirmed:Confirmed):SignalRole|undefined {
  const {ref,net,other}=link;
  if(/^C/i.test(ref) && ground.test(other)) {
    const group=localSupply(index,anchor,net,confirmed);
    return group ? {kind:'bypass',via:group.feed.ref,rail:group.supply} : {kind:'shunt',rail:other};
  }
  if(!/^R/i.test(ref)) return;
  if(rail.test(other) && localSupply(index,anchor,net,confirmed)?.feed.ref===ref)
    return {kind:'feed',rail:other};
  if(ground.test(other) || rail.test(other)) return {kind:'bias',rail:other};
  if(!other || common.test(other)) return;
  // Multiple pads of one device are fine. Multiple destinations, another
  // device on the near side or a parallel bypass leave the role ambiguous.
  const ends=(index.get(other)??[]).filter(e=>e.body.ref!==ref);
  const peer=ends[0]?.body;
  if(!peer || peer===anchor || !confirmed(peer) || ends.length>8 || ends.some(e=>e.body!==peer)) return;
  if((index.get(net)??[]).some(({body})=>body!==anchor && body.ref!==ref &&
    (!confirmed(body) || !/^[RC]\d+$/i.test(body.ref) || body.pins.length!==2 ||
      body.pins.some(p=>p.net===other)))) return;
  return {kind:'series'};
}

// Run only in the daemon. Build shortcuts from eligible links, including
// inactive ones, without changing defaults, target pins or write permissions.
export function signalGroups(scene:Scene,anchor:Body,scope:Scope,index:SignalIndex):Scope {
  if(anchor.addIntoBom!==true) return scope;
  const byRef=new Map<string,Body|undefined>();
  for(const c of scene.parts) {
    const key=c.ref.toUpperCase();
    byRef.set(key,byRef.has(key)?undefined:c);
  }
  const confirmed=(c:Body)=>!!c.ref && c.addIntoBom===true && byRef.get(c.ref.toUpperCase())===c;
  const members:{ref:string;net:string;id:string}[]=[];
  const links=scope.links.map(link=>{
    const body=byRef.get(link.ref.toUpperCase());
    if(link.incomplete || !body || !confirmed(body)) return link;
    const evidence=role(index,anchor,link,confirmed);
    if(link.ask && evidence?.kind==='series') members.push({ref:link.ref,net:link.net,id:body.id});
    return evidence?{...link,role:evidence}:link;
  });
  const groups:PairGroup[]=[];
  if(members.length>=2) {
    const bodies=new Map(scene.parts.map(c=>[c.id,c]));
    for(const {legs,bridge} of pairedBranches(index,bodies,members,anchor)) {
      groups.push({kind:'pair',net:legs.map(l=>l.pad.net).join(' / '),
        refs:legs.map(l=>l.body.ref),next:legs.map(l=>l.next.ref),...(bridge?{bridge:bridge.ref}:{})});
    }
  }
  return {...scope,links,groups:[...groups,...scope.groups]};
}
