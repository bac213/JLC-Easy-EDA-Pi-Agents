import { createHash } from 'node:crypto';

// A projection for placement, NOT a full-board revision or write authorization.
export type PlacementTarget = { project: string; pcb: string; tab: string };
type Pose = { id: string; type: string; ref: string | null; x: number; y: number; rotation: number; layer: number; locked: boolean };
type Contact = { id: string; number: string; net: string };
type Pad = Contact & Pick<Pose, 'x' | 'y' | 'rotation' | 'layer'>;
type Via = { id: string; net: string; x: number; y: number; diameter: number; hole: number };
export type PlacementCapture = { parts: (Pose & { contacts: Contact[] })[]; pads: Pad[]; vias: Via[] };

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error('Placement IR: ' + message);
}
const text = (value: unknown) => typeof value === 'string' && value.length > 0;
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
function index<T extends { id: string }>(rows: T[]) {
  const map = new Map<string, T>();
  for (const row of rows) {
    check(text(row.id) && !map.has(row.id), 'missing or duplicate ID: ' + row.id);
    map.set(row.id, row);
  }
  return map;
}

// Units encode the returned values, not the editor's measurement accuracy.
export function milToNm(mil: number) {
  const nm = Math.sign(mil) * Math.round(Math.abs(mil) * 25_400);
  check(Number.isFinite(mil) && Number.isSafeInteger(nm), 'invalid coordinate');
  return nm || 0;
}
export function angleDeg(angle: number) {
  check(Number.isFinite(angle), 'invalid rotation');
  return (Math.round((angle % 360) * 1e6) + 360e6) % 360e6 / 1e6;
}
function pose(row: Pose) {
  check(row.type === 'Component' && (row.layer === 1 || row.layer === 2) && typeof row.locked === 'boolean',
    'invalid component state: ' + row.id);
  return { id: row.id, ref: row.ref, xNm: milToNm(row.x), yNm: milToNm(row.y),
    rotationDeg: angleDeg(row.rotation), layer: row.layer, locked: row.locked };
}

export function buildPlacementIr(target: PlacementTarget, selection: Pose[], capture: PlacementCapture) {
  check(text(target.project) && text(target.pcb) && text(target.tab), 'missing binding');
  const parts = index(capture.parts), pendingPads = index(capture.pads), viaIndex = index(capture.vias);
  const used = new Set(parts.keys());
  const viaOwners = new Map<string, string>();
  const components = [...parts.values()].sort(byId).map(part => {
    const pads = [];
    for (const contact of [...part.contacts].sort(byId)) {
      // Local pad IDs repeat across instances. Only the editor adapter uses this 4.1.128 convention.
      const id = part.id + contact.id;
      check(text(contact.id) && !used.has(id) && typeof contact.net === 'string', 'ambiguous contact: ' + id);
      used.add(id);
      const via = viaIndex.get(id);
      if (via) {
        check(via.net === contact.net && !pendingPads.has(id), 'via conflict: ' + id);
        viaOwners.set(id, part.id);
        continue;
      }
      const pad = pendingPads.get(id);
      check(pad && text(pad.number) && pad.number === contact.number && pad.net === contact.net,
        'pad identity or net mismatch: ' + id);
      check([1, 2, 12].includes(pad.layer), 'invalid pad layer: ' + id);
      pendingPads.delete(id);
      // getState_X/Y already reflect rotation and mirroring in board coordinates.
      pads.push({ id, number: pad.number, net: pad.net || null, layer: pad.layer,
        xNm: milToNm(pad.x), yNm: milToNm(pad.y), rotationDeg: angleDeg(pad.rotation) });
    }
    return { ...pose(part), pads };
  });
  check(!pendingPads.size, 'unexpected pad in batch');
  const vias = [...viaIndex.values()].sort(byId).map(v => {
    check(!parts.has(v.id) && typeof v.net === 'string' && v.hole > 0 && v.diameter >= v.hole, 'invalid via: ' + v.id);
    return { id: v.id, ownerId: viaOwners.get(v.id) ?? null, net: v.net || null,
      xNm: milToNm(v.x), yNm: milToNm(v.y), diameterNm: milToNm(v.diameter), holeNm: milToNm(v.hole) };
  });
  const selectedIds = [...index(selection.filter(s => s.type === 'Component')).values()].sort(byId).map(s => {
    const part = parts.get(s.id);
    check(part && JSON.stringify(pose(s)) === JSON.stringify(pose(part)), 'stale selection: ' + s.id);
    return s.id;
  });
  const design = { schema: 'pcb-placement/v1' as const, projectUuid: target.project, pcbUuid: target.pcb, components, vias };
  const placementHash = createHash('sha256').update(JSON.stringify(design)).digest('hex');
  return { ...design, placementHash, selectedIds };
}
export type PlacementIr = ReturnType<typeof buildPlacementIr>;
