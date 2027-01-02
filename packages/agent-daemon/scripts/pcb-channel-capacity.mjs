// Offline channel budgets. Inputs before placement deliberately contain no
// part coordinates. One signal net is a hyperedge, not a clique of pads.
const EPS = 1e-9;
const round = n => Math.round(n*1e6)/1e6;
const check = (ok, message) => { if (!ok) throw new Error(message); };

export function topology(modules, circuits) {
  const owner = new Map(), terminals = new Map();
  const ids = new Set();
  for (const {id, refs} of modules) {
    check(id && !ids.has(id), 'Missing or duplicate block');
    ids.add(id);
    for (const ref of refs) {
      check(ref && !owner.has(ref), 'Ambiguous owner: '+ref);
      owner.set(ref,id);
    }
  }
  const names = new Map();
  for (const circuit of circuits) for (const [name, pins] of Object.entries(circuit)) {
    const set = terminals.get(name) ?? new Set();
    for (const pin of pins) {
      const ref = pin.split('.')[0];
      check(pin.length>ref.length+1 && owner.has(ref), 'Unmapped terminal: '+pin);
      check(!names.has(pin) || names.get(pin)===name, 'Contradictory terminal: '+pin);
      names.set(pin,name);
      set.add(ref);
    }
    terminals.set(name,set);
  }
  return { owner, terminals };
}

// This is a physical ownership hypothesis, without changing schematic pages.
export function relocate(model, refs, destination) {
  const owner = new Map(model.owner);
  check([...owner.values()].includes(destination), 'Missing destination');
  for (const ref of refs) {
    check(owner.has(ref), 'Missing component: '+ref);
    owner.set(ref,destination);
  }
  return { owner, terminals:model.terminals };
}

// Crossing a complete partition is mandatory. Assigning the crossing to a
// particular segment is conditional on floorplan, detours and alternate paths.
export function crossingNets({owner,terminals}, left, scope) {
  const region = new Set(left), result = [];
  for (const name of new Set(scope)) {
    const refs = terminals.get(name);
    check(refs,'Unknown net: '+name);
    const sides = new Set([...refs].map(ref=>region.has(owner.get(ref))));
    if (sides.size === 2) result.push(name);
  }
  return result.sort();
}

// Distinct nets incident to each interface. A multi-block net is recorded
// once with its entire incidence set rather than charged to every pair.
export function interfaces({owner,terminals}, excluded=new Set()) {
  const result = new Map();
  for (const [net,refs] of terminals) {
    if (excluded.has(net)) continue;
    const blocks = [...new Set([...refs].map(r=>owner.get(r)))].sort();
    if (blocks.length < 2) continue;
    const key = JSON.stringify(blocks);
    const entry = result.get(key) ?? { blocks,nets:[] };
    entry.nets.push(net);
    result.set(key,entry);
  }
  return [...result.values()].map(e=>({...e,nets:e.nets.sort()})).sort((a,b)=>b.nets.length-a.nets.length);
}

function rule({ width, clearance, grid, edge=clearance, utilization=1 }) {
  check([width,clearance,grid,edge,utilization].every(Number.isFinite) &&
    width>0 && clearance>=0 && grid>0 && edge>=0 && utilization>0 && utilization<=1, 'Invalid routing rule');
  return { boundary:2*edge+width, pitch:width+clearance,
    stride:Math.ceil((width+clearance)/grid-EPS), grid,utilization };
}

// Clear opening measured PERPENDICULAR to the routes. Count usable track
// centers for any phase of a rectilinear grid. These are slots at one cut,
// not promises of reachable, simultaneous end-to-end routes.
export function slots(span, rules) {
  check(Number.isFinite(span) && span>=0,'Invalid opening');
  const {boundary,pitch,stride,grid,utilization} = rule(rules);
  const interior = span-boundary;
  const ideal = Math.max(0,1+Math.floor(interior/pitch+EPS));
  const centers = Math.max(0,Math.floor(interior/grid+EPS));
  const onGrid = Math.ceil(centers/stride);
  return { ideal, onGrid, budget:Math.floor(onGrid*utilization+EPS) };
}

export function requiredSpan(demand, layers, rules) {
  check(Number.isSafeInteger(demand) && demand>=0 && Number.isSafeInteger(layers) && layers>0,'Invalid demand/layers');
  const {boundary,pitch,stride,grid,utilization} = rule(rules);
  if (!demand) return { ideal:0,onGrid:0,budget:0 };
  const n = Math.ceil(demand/layers);
  const size = count=>round(boundary+((count-1)*stride+1)*grid);
  return { ideal:round(boundary+(n-1)*pitch),onGrid:size(n),budget:size(Math.ceil(n/utilization-EPS)) };
}

// Subtract the UNION of obstructions on this layer. Obstacles are physical
// extents, before center-to-edge clearance. Count each disjoint opening alone.
export function freeWindows([lo,hi], blocked) {
  check(Number.isFinite(lo) && Number.isFinite(hi) && lo<hi,'Invalid section');
  const result = [];
  let cursor=lo;
  for (const [a,b] of [...blocked].sort((p,q)=>p[0]-q[0])) {
    check(Number.isFinite(a) && Number.isFinite(b) && a<=b, 'Invalid obstruction');
    if (b<=cursor || a>=hi) continue;
    if (a>cursor) result.push([cursor,a]);
    cursor=Math.max(cursor,b);
    if (cursor>=hi) break;
  }
  if (cursor<hi) result.push([cursor,hi]);
  return result;
}

// Bipartite matching of unit-width demands to allowed openings and layers.
// Gates may represent independent side ports or separate layer slices of
// one port. A simple sum over layers misses forced layer overloads.
export function allocate(demands,gates) {
  const lookup = new Map(gates.map(g=>[g.id,g]));
  check(lookup.size===gates.length && new Set(demands.map(n=>n.net)).size===demands.length,'Duplicate gate or net');
  const occupants = new Map();
  for (const g of gates) {
    check(g.id && Number.isSafeInteger(g.slots) && g.slots>=0,'Bad gate');
    occupants.set(g.id,[]);
  }
  for (const d of demands) check(d.net && d.allowed.every(id=>lookup.has(id)), 'Unknown gate');
  function assign(d,seen) {
    for (const id of d.allowed) {
      if (seen.has(id)) continue;
      seen.add(id);
      const group=occupants.get(id);
      if (group.length<lookup.get(id).slots) { group.push(d); return true; }
      for (let i=0;i<group.length;i++) {
        if (assign(group[i],seen)) { group[i]=d; return true; }
      }
    }
    return false;
  }
  const unmatched=[];
  for (const d of [...demands].sort((a,b)=>a.allowed.length-b.allowed.length)) {
    if (!assign(d,new Set())) unmatched.push(d.net);
  }
  return { unmatched, usage:[...occupants].map(([id,group])=>({id,slots:lookup.get(id).slots,nets:group.map(d=>d.net)})) };
}

// Segment-center crossings of an off-grid vertical probe. Count each
// traversing net separately from total copper events, including recrossings.
export function sampleSection(tracks,x) {
  const result=[];
  for (const t of tracks) for (let k=1;k<t.pointsMm.length;k++) {
    const [x0,y0] = t.pointsMm[k-1], [x1,y1]=t.pointsMm[k];
    if ((x0<x)!==(x1<x)) result.push([t.net,t.layer,round(y0+(y1-y0)*(x-x0)/(x1-x0))]);
  }
  return result;
}

// Optional refinement after a dry-run placement exists but BEFORE routing.
// Choose the nearest terminal to the cut on each side. The median of the
// interval endpoints minimizes sum of vertical distances to those intervals.
export function centerFromPads(parts,nets,x) {
  const scope=new Set(nets), groups=new Map();
  for (const part of parts) for (const pin of part.pins) {
    if (!scope.has(pin.net)) continue;
    const index=pin.xNm<x*1e6 ? 0 : 1;
    const pair=groups.get(pin.net) ?? [null,null];
    if (!pair[index] || Math.abs(pin.xNm-x*1e6)<Math.abs(pair[index].xNm-x*1e6)) pair[index]=pin;
    groups.set(pin.net,pair);
  }
  const pairs=[...groups].filter(([,pair])=>pair.every(Boolean));
  const ys=pairs.flatMap(([,pair])=>pair.map(p=>p.yNm/1e6)).sort((a,b)=>a-b);
  const n=pairs.length;
  return { nets:pairs.map(([name])=>name).sort(), center:n ? round((ys[n-1]+ys[n])/2) : null };
}

// A placement-side diagnostic, distinct from the topology-only forecast.
// The current ModuleBlock sides are hints, not certified escape locations.
export function auditFaces(a,b,nets,fromSide,toSide) {
  const first=new Map(a.ports.map(p=>[p.net,p]));
  const last=new Map(b.ports.map(p=>[p.net,p]));
  const directions={N:'S',S:'N',E:'W',W:'E'};
  check(directions[fromSide]===toSide,'Not a pair of facing sides');
  const rows=[],missing=[];
  for (const net of new Set(nets)) {
    const p=first.get(net), q=last.get(net);
    if (!p || !q) { missing.push(net); continue; }
    rows.push([p,q]);
  }
  const count=index=>{
    const totals={N:0,S:0,W:0,E:0};
    for (const pair of rows) totals[pair[index].side]++;
    return totals;
  };
  const faces=rows.filter(([p,q])=>p.side===fromSide && q.side===toSide);
  const opposite=rows.filter(([p,q])=>directions[p.side]===q.side);
  // Straight chords are only an ordering proxy. Exclude shared endpoints,
  // tangencies and collinear segments. Never report these as DRC errors.
  const orient=(p,q,r)=>(q.worldXMm-p.worldXMm)*(r.worldYMm-p.worldYMm)
    -(q.worldYMm-p.worldYMm)*(r.worldXMm-p.worldXMm);
  let crossed=0;
  for (const [i,[p,q]] of rows.entries()) for (const [u,v] of rows.slice(i+1)) {
    if (orient(p,q,u)*orient(p,q,v)<-EPS && orient(u,v,p)*orient(u,v,q)<-EPS) crossed++;
  }
  return { from:a.blockId,to:b.blockId,fromSide,toSide,matched:rows.length,missing,
    fromHints:count(0),toHints:count(1),facing:faces.length,opposite:opposite.length,
    chordCrossings:crossed };
}
