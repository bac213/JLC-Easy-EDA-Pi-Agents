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

export interface LocalFilterCluster {
  kind: 'rc_filter' | 'cap_bank';
  net: string;
  /** Capacitors ordered from smallest footprint (HF cap closest to IC) to largest bulk cap. */
  caps: Body[];
  /** Optional series RC/LC feed resistor or ferrite bead placed outermost facing the supply rail. */
  feed?: Body;
  supply?: string;
  /** Strict current-flow ordering from IC outward: `[hfCap, ..., bulkCap, feed]`. */
  orderedIds: string[];
}

/**
 * Unified local power/bias filter cluster detector shared by Rust relaxed layout and 3D copper routing.
 * Recognizes:
 * - 1-resistor/bead + 1-cap RC filters (e.g. `R32+C89`, `R33+C90`, `R34+C96`),
 * - 1-resistor/bead + multi-cap RC/LC banks (e.g. `R30+C85+C83+C84`, `R31+C88+C86+C87`),
 * - pure multi-cap bypass banks (e.g. `C95+C94`).
 */
export function detectLocalFilterClusters(
  index: SignalIndex,
  anchor: Body,
  activeIds: ReadonlySet<string>,
  confirmed: Confirmed = (c) => Boolean(c.ref && c.addIntoBom !== false),
): LocalFilterCluster[] {
  const clusters: LocalFilterCluster[] = [];
  const seenNets = new Set<string>();

  for (const pin of anchor.pins) {
    const net = pin.net;
    if (!net || seenNets.has(net) || common.test(net)) continue;
    seenNets.add(net);

    const branches = (index.get(net) ?? []).filter((e) => e.body !== anchor && activeIds.has(e.body.id));
    if (branches.length < 2) continue;

    // Also inspect all non-anchor branches on this net so we don't misclassify a multi-IC signal bus
    const allBranches = (index.get(net) ?? []).filter((e) => e.body !== anchor);
    const caps: Body[] = [];
    let feed: Body | undefined;
    let supply = '';
    let valid = true;

    for (const { body, pin: bpin } of allBranches) {
      if (!confirmed(body) || body.pins.length !== 2) {
        valid = false;
        break;
      }
      const otherPin = body.pins.find((p) => p !== bpin);
      const other = otherPin?.net ?? '';
      if (/^C\d+$/i.test(body.ref) && ground.test(other)) {
        if (activeIds.has(body.id)) caps.push(body);
        continue;
      }
      if (!feed && /^(?:L|FB|R)\d+$/i.test(body.ref) && rail.test(other) && !ground.test(other)) {
        if (activeIds.has(body.id)) {
          feed = body;
          supply = other;
        }
        continue;
      }
      valid = false;
      break;
    }

    if (!valid || caps.length === 0) continue;
    caps.sort((a, b) => {
      const areaA = (a.bounds.maxXNm - a.bounds.minXNm) * (a.bounds.maxYNm - a.bounds.minYNm);
      const areaB = (b.bounds.maxXNm - b.bounds.minXNm) * (b.bounds.maxYNm - b.bounds.minYNm);
      return areaA - areaB || a.ref.localeCompare(b.ref, undefined, { numeric: true });
    });

    if (feed) {
      clusters.push({
        kind: 'rc_filter',
        net,
        caps,
        feed,
        supply,
        orderedIds: [...caps.map((c) => c.id), feed.id],
      });
    } else if (caps.length >= 2) {
      clusters.push({
        kind: 'cap_bank',
        net,
        caps,
        orderedIds: caps.map((c) => c.id),
      });
    }
  }

  return clusters;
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
