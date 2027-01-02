// Inverse placement for the archived, unpoured clock board. This is a proposal
// generator. Independent 2D waves cannot promise simultaneous track capacity.
const mm = n => n / 1e6;
const point = p => [mm(p.xNm), mm(p.yNm)];
const rect = b => [mm(b.minXNm), mm(b.minYNm), mm(b.maxXNm), mm(b.maxYNm)];
const rnd = n => Math.round(n * 1000) / 1000;
const shift = ([a,b,c,d], x, y) => [a+x,b+y,c+x,d+y];
const outside = ([a,b,c,d], [l,t,r,u], margin) =>
  a < l + margin || b < t + margin || c > r - margin || d > u - margin;
const intersects = ([a,b,c,d], [l,t,r,u], margin) =>
  a < r + margin && b < u + margin && c > l - margin && d > t - margin;
const inflate = ([a,b,c,d], w) => [a-w,b-w,c+w,d+w];

// One k-component signal net contributes 1/(k-1) to each pair. Multiple
// pads on the same component count once. Pin identities are retained for
// later checks. This projection does not change the electrical netlist.
export function boundaryPairs(circuits, blockOf, excluded) {
  const signals = new Map(), pairs = new Map();
  for (const circuit of circuits) for (const [net, pads] of Object.entries(circuit)) {
    if (excluded.has(net)) continue;
    const set = signals.get(net) ?? new Set();
    for (const pad of pads) set.add(pad.split('.')[0]);
    signals.set(net,set);
  }
  for (const [net, refs] of signals) {
    const ordered = [...refs].sort();
    for (const [i,a] of ordered.entries()) for (const b of ordered.slice(i+1)) {
      if (!blockOf.has(a) || !blockOf.has(b) || blockOf.get(a) === blockOf.get(b)) continue;
      const key = JSON.stringify([a,b]);
      const edge = pairs.get(key) ?? { a,b, weight:0, nets:[] };
      edge.weight += 1/(refs.size-1);
      edge.nets.push(net);
      pairs.set(key,edge);
    }
  }
  return [...pairs.values()].sort((a,b)=>b.weight-a.weight).map(e=>({...e,weight:rnd(e.weight)}));
}

// A narrow diagnostic for two-terminal signals between parallel pad rows.
// The order on the actual escape boundary may differ from the order here.
export function rowOrder(scene, nets, a, b) {
  const groups = new Map();
  const scope = new Set(nets);
  for (const part of scene.parts) for (const pin of part.pins) {
    if (!scope.has(pin.net)) continue;
    const ends = groups.get(pin.net) ?? [];
    ends.push({ ref:part.ref, ...pin });
    groups.set(pin.net,ends);
  }
  const rows = new Map();
  for (const [net,ends] of groups) {
    if (ends.length !== 2) continue;
    const src = ends.find(p=>p.ref===a), dst = ends.find(p=>p.ref===b);
    if (!src || !dst) continue;
    const key = [src.layer,src.yNm,dst.layer,dst.yNm].join('/');
    const row = rows.get(key) ?? [];
    row.push({ net, x:src.xNm, target:dst.xNm });
    rows.set(key,row);
  }
  return [...rows.values()].filter(r=>r.length>1).map(r=>{
    const start = r.sort((p,q)=>p.x-q.x);
    const target = [...start].sort((p,q)=>p.target-q.target);
    const inversions = start.reduce((acc,p,i)=>acc+start.slice(i+1).filter(q=>p.target>q.target).length,0);
    return { from:start.map(p=>p.net), to:target.map(p=>p.net), inversions };
  });
}

// Work in the translation space of a rigid footprint. For half turns the
// reference stays at the origin and the other origins and pin offsets flip.
function template(group, sign) {
  const [ox,oy] = point(group[0]);
  const rel = p => [sign*(mm(p.xNm)-ox), sign*(mm(p.yNm)-oy)];
  const bounds = p => {
    const [l,t,r,b] = shift(rect(p.bounds),-ox,-oy);
    return sign === 1 ? [l,t,r,b] : [-r,-b,-l,-t];
  };
  return {
    bodies: group.map(bounds),
    pads: group.flatMap(p => p.pins.map(pin => ({ net: pin.net, box: bounds(pin), xy: rel(pin) }))),
    moves: (x,y) => group.map(p => ({
      ref: p.ref, xMm: x+rel(p)[0], yMm: y+rel(p)[1],
      rotationDeg: (p.rotation + (sign === 1 ? 0 : 180)) % 360,
    })),
  };
}

function waveMap(board, fixed, copper, nets, grid) {
  const [x0,y0,x1,y1] = board;
  const cols = Math.floor((x1-x0)/grid)+1;
  const rows = Math.floor((y1-y0)/grid)+1;
  const size = cols*rows;
  if (size > 1e6 || size * nets.length > 25e6) throw new Error('Search exceeds coarse grid limit');
  const at = (x,y) => Math.round((x-x0)/grid)+cols*Math.round((y-y0)/grid);
  const blocked = new Uint8Array(size);
  const owners = new Map(nets.map((n,i) => [n,i+1]));
  const seeds = new Map(nets.map(n => [n, []]));
  // 255 denotes all foreign copper, unknown bodies, and overlapping halos.
  const paint = ([l,b,r,t], owner=255) => {
    const a = Math.max(0,Math.ceil((l-x0)/grid));
    const z = Math.min(cols-1,Math.floor((r-x0)/grid));
    const first = Math.max(0,Math.ceil((b-y0)/grid));
    const last = Math.min(rows-1,Math.floor((t-y0)/grid));
    for (let j=first; j<=last; j++) for (let i=a; i<=z; i++) {
      const k = i+j*cols;
      blocked[k] = blocked[k] && blocked[k] !== owner ? 255 : owner;
    }
  };
  // Board edge guards keep the 4-neighbour search inside each row.
  for (let j=0; j<rows; j++) blocked[j*cols] = blocked[j*cols+cols-1] = 255;
  blocked.fill(255,0,cols);
  blocked.fill(255,size-cols);
  for (const p of fixed) {
    if (!p.pins.length) paint(inflate(rect(p.bounds),.225));
    for (const pad of p.pins) {
      if (![1,12].includes(pad.layer)) continue;
      paint(inflate(rect(pad.bounds),.225),owners.get(pad.net));
      seeds.get(pad.net)?.push(point(pad));
    }
  }
  // Multi-drop nets can start from any already-connected top-layer segment
  // or through via. Retain the pad-only distances as an independent control.
  for (const obstacle of copper) paint(inflate(obstacle.box,.075),owners.get(obstacle.net));
  const taps = new Map(nets.map(n=>[n,[]]));
  for (const t of copper) {
    if (!taps.has(t.net)) continue;
    const [[x,y],[u,v]] = t.endpoints;
    const steps = Math.max(1,Math.ceil(Math.hypot(u-x,v-y)/grid));
    for (let i=0; i<=steps; i++) taps.get(t.net).push([x+(u-x)*i/steps,y+(v-y)*i/steps]);
  }
  const queue = new Int32Array(size);
  const offsets = [1,-1,cols,-cols];
  const fields = new Map();
  for (const [net,sources] of seeds) {
    if (!sources.length) throw new Error('No fixed source for ' + net);
    const owner = owners.get(net);
    const dist = new Int32Array(size).fill(-1);
    let tail = 0;
    for (const [x,y] of [...sources,...taps.get(net)]) {
      const k = at(x,y);
      if (blocked[k] === owner && dist[k] < 0) {
        queue[tail++] = k;
        dist[k] = 0;
      }
    }
    for (let head=0; head<tail; head++) {
      const k = queue[head];
      for (let j=0; j<4; j++) {
        const q = k+offsets[j];
        if (dist[q] >= 0 || (blocked[q] && blocked[q] !== owner)) continue;
        dist[q] = dist[k]+1;
        queue[tail++] = q;
      }
    }
    fields.set(net, { sources, dist });
  }
  return { fields, at };
}

// Split diagonals into short boxes for conservative pad/copper screening.
// The router and patch validators independently check the full result.
function topCopper(scene) {
  const boxes = [];
  for (const t of scene.tracks) {
    if (t.layer !== 1) continue;
    const [x,y] = point(t.a);
    const [u,v] = point(t.b);
    const count = x===u || y===v ? 1 : Math.ceil(Math.max(Math.abs(x-u),Math.abs(y-v))/.25);
    for (let i=0; i<count; i++) {
      const dx = (u-x)/count, dy = (v-y)/count;
      const l = x+i*dx+Math.min(dx,0), b = y+i*dy+Math.min(dy,0);
      boxes.push({ box:inflate([l,b,l+Math.abs(dx),b+Math.abs(dy)],mm(t.widthNm)/2+.15),
        net:t.net, endpoints:[[x+i*dx,y+i*dy],[x+(i+1)*dx,y+(i+1)*dy]] });
    }
  }
  for (const via of scene.vias) {
    const [x,y] = point(via);
    boxes.push({ box:inflate([x,y,x,y],mm(via.diameterNm)/2+.15),
      net:via.net, endpoints:[[x,y],[x,y]] });
  }
  return boxes;
}

export function inversePlacement(scene, { refs, nets, grid=.25, step=.5, turns=[0,180], count=3, spacing=8 }) {
  const group = refs.map(ref => scene.parts.find(p => p.ref===ref));
  if (!group.length || group.some(p => !p?.pins.length || p.fixed || p.layer !== 1) ||
      new Set(refs).size !== refs.length) throw new Error('Expected movable top-side group');
  if (!nets.length || nets.length > 200 || nets.some(n => !n || !group.some(p=>p.pins.some(pin=>pin.net===n))) ||
      new Set(nets).size !== nets.length) throw new Error('Expected unique interface nets');
  if (!(grid > 0 && step >= grid && Number.isInteger(step/grid)) || !turns.length ||
      !(Number.isInteger(count) && count > 0 && spacing >= 0) ||
      turns.some(t => ![0,180].includes(t))) throw new Error('Bad grid or orientation');
  const vias = new Set(scene.vias.map(v=>v.id));
  if (scene.pours.length || scene.obstacles.some(o => o.type !== 'Via' || !vias.has(o.id)))
    throw new Error('Unsupported scene obstacles in inverse placement');
  const fixed = scene.parts.filter(p => !refs.includes(p.ref));
  const fixedBodies = fixed.map(p => rect(p.bounds));
  const board = rect(scene.board);
  const copper = topCopper(scene);
  const { fields, at } = waveMap(board,fixed,copper,nets,grid);
  const stats = { sampled: 0, bodyClear: 0, padClear: 0, reachable: 0 };
  const legal = [];
  for (const turn of turns) {
    const shape = template(group,turn === 0 ? 1 : -1);
    const pins = shape.pads.filter(p => fields.has(p.net));
    for (let x=board[0]; x<=board[2]; x+=step) for (let y=board[1]; y<=board[3]; y+=step) {
      stats.sampled++;
      const bodies = shape.bodies.map(b => shift(b,x,y));
      if (bodies.some(b => outside(b,board,.2) || fixedBodies.some(f=>intersects(b,f,.2)))) continue;
      stats.bodyClear++;
      const nearby = copper.filter(c => bodies.some(b => intersects(c.box,b,0)));
      if (nearby.length && shape.pads.some(p => {
        const box = shift(p.box,x,y);
        return nearby.some(c => intersects(c.box,box,0));
      })) continue;
      stats.padClear++;
      let cost = 0, direct = 0, worst = 0, reachable = true;
      // Pull each already-computed wave back by its pad offset. The
      // intersection across all pins defines the feasible group origins.
      for (const p of pins) {
        const { sources, dist } = fields.get(p.net);
        const px = x+p.xy[0], py = y+p.xy[1];
        const d = dist[at(px,py)];
        if (!(d >= 0)) reachable = false;
        cost += d*grid;
        worst = Math.max(worst,d*grid);
        let min = Infinity;
        for (const [sx,sy] of sources) min = Math.min(min,Math.abs(px-sx)+Math.abs(py-sy));
        direct += min;
      }
      if (reachable) stats.reachable++;
      legal.push({ x,y,turn, directMm:rnd(direct), waveMm:reachable ? rnd(cost) : null,
        longestMm: reachable ? rnd(worst) : null, shape });
    }
  }
  const materialize = ({shape,...pose}) => ({ ...pose, moves:shape.moves(pose.x,pose.y) });
  const nearest = legal.sort((a,b)=>a.directMm-b.directMm)[0];
  const ranked = legal.filter(p=>p.waveMm!==null)
    .sort((a,b)=>a.waveMm-b.waveMm || a.longestMm-b.longestMm || a.directMm-b.directMm);
  const choices = [];
  for (const p of ranked) {
    if (choices.some(q => p.turn===q.turn && Math.hypot(p.x-q.x,p.y-q.y)<spacing)) continue;
    choices.push(materialize(p));
    if (choices.length>=count) break;
  }
  return { grid, step, stats, nearest:nearest ? materialize(nearest) : null, choices };
}
