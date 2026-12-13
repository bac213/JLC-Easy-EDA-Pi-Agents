import { readPlacement } from './pcb-placement.mjs';
import { readTopology } from './pcb-topology.mjs';

// M2c-A: this function is also serialized into the editor. Keep it self-contained,
// with a fixed set of read calls; never accept source or method names from the CLI.
export async function readPcbSnapshot(eda, pcbType, { target, components, net, padBounds }, topologyReader, placementReader) {
  const current = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
  const doc = await current();
  if (!doc || doc.documentType !== pcbType) {
    return { status: target ? 'target_changed' : 'not_pcb', documentType: doc?.documentType ?? null };
  }
  const { parentProjectUuid: project, uuid: pcb, tabId: tab } = doc;
  const matches = d => d?.documentType === pcbType && d.uuid === pcb && d.tabId === tab && d.parentProjectUuid === project;
  if (!project || !pcb || !tab || (target && (target.project !== project || target.pcb !== pcb || target.tab !== tab))) {
    return { status: 'target_changed' };
  }
  const info = await eda.dmt_Pcb.getCurrentPcbInfo();
  if (info?.uuid !== pcb || info.parentProjectUuid !== project) return { status: 'target_mismatch' };

  const warnings = [];
  async function optional(label, read) {
    try { return (await read()) ?? null; }
    catch { warnings.push(label); return null; }
  }
  function summarize(item) {
    const id = item.getState_PrimitiveId();
    const type = item.getState_PrimitiveType();
    if (!id || !type) throw new Error('Missing primitive identity');
    const row = { id, type };
    if (type === 'Component') {
      row.ref = item.getState_Designator() ?? null;
      row.x = item.getState_X(); row.y = item.getState_Y();
      row.rotation = item.getState_Rotation(); row.layer = item.getState_Layer();
      row.locked = item.getState_PrimitiveLock();
      if (![row.x, row.y, row.rotation, row.layer].every(Number.isFinite)) throw new Error('Missing component state');
    } else if (type === 'Line' || type === 'Arc') {
      row.net = item.getState_Net(); row.layer = item.getState_Layer();
      row.start = [item.getState_StartX(), item.getState_StartY()];
      row.end = [item.getState_EndX(), item.getState_EndY()];
      row.width = item.getState_LineWidth();
      if (![...row.start, ...row.end, row.width, row.layer].every(Number.isFinite)) throw new Error('Missing line geometry');
      if (type === 'Arc') row.angle = item.getState_ArcAngle();
    } else if (type === 'Via') {
      row.net = item.getState_Net(); row.x = item.getState_X(); row.y = item.getState_Y();
    }
    return row;
  }
  const select = eda.pcb_SelectControl;
  const ids = await select.getAllSelectedPrimitives_PrimitiveId();
  if (!Array.isArray(ids)) throw new Error('Missing selection IDs');
  const selected = await select.getAllSelectedPrimitives();
  if (!Array.isArray(selected)) throw new Error('Missing selection objects');
  const selection = selected.map(summarize);
  const sorted = ids.slice().sort();
  const sameIds = list => Array.isArray(list) && list.length === ids.length
    && list.slice().sort().every((id, i) => id === sorted[i]);
  if (!sameIds(selection.map(p => p.id))) {
    if (!matches(await current())) return { status: 'target_changed' };
    return { status: 'selection_changed', target: { project, pcb, tab } };
  }
  const mouse = await optional('mouse', () => select.getCurrentMousePosition());
  const result = { status: 'ok', target: { project, pcb, tab }, selection, mouse, warnings };
  if (net && selection.length === 1 && ['Line', 'Arc'].includes(selection[0].type) && selection[0].net) {
    const name = selection[0].net;
    result.routes = await optional('net', async () => {
      // 4.1.128 getAllPrimitivesByNet returns raw Track records without getState_*.
      // Typed queries return the same coordinate precision and IDs as selection.
      const lines = await eda.pcb_PrimitiveLine.getAll(name);
      const arcs = await eda.pcb_PrimitiveArc.getAll(name);
      const vias = await eda.pcb_PrimitiveVia.getAll(name);
      const rows = [...lines, ...arcs, ...vias].map(summarize);
      if (!rows.some(p => p.id === selection[0].id) || rows.some(p => p.net !== name)) throw new Error('Net mismatch');
      return rows;
    });
  }
  if (components || topologyReader || placementReader) {
    const all = Promise.resolve().then(() => eda.pcb_PrimitiveComponent.getAll());
    if (placementReader) result.placement = await placementReader(eda, await all, summarize, padBounds, async () => matches(await current()));
    if (topologyReader) result.topology = await optional('topology', async () => topologyReader(selected, await all, result.placement?.vias));
    if (components) result.components = await optional('components', async () => {
      const rows = (await all).map(summarize);
      if (new Set(rows.map(p => p.id)).size !== rows.length || rows.some(p => p.type !== 'Component')) throw new Error('Invalid batch');
      return rows;
    });
  }
  const endIds = await select.getAllSelectedPrimitives_PrimitiveId();
  if (!matches(await current())) return { status: 'target_changed' };
  if (!sameIds(endIds)) return { status: 'selection_changed', target: result.target };
  return result;
}

// EDMT_EditorDocumentType.PCB is 3 on 4.1.128, not the shortcut scope number (4).
function makeSnapshotCode(...readers) {
  const extra = readers.map(fn => fn ? `, (${fn.toString()})` : ', undefined').join('');
  return `return await (${readPcbSnapshot.toString()})(eda, EDMT_EditorDocumentType.PCB, __CLI__.args${extra});`;
}
export const snapshotCode = makeSnapshotCode();
export const topologyCode = makeSnapshotCode(readTopology);
export const placementCode = makeSnapshotCode(null, readPlacement);
export const placementTopologyCode = makeSnapshotCode(readTopology, readPlacement);

export function componentDiff(before, after) {
  const previous = new Map(before.map(row => [row.id, row]));
  const added = [], changed = [];
  for (const row of after) {
    const old = previous.get(row.id);
    previous.delete(row.id);
    if (!old) added.push(row);
    else if (['ref', 'x', 'y', 'rotation', 'layer', 'locked'].some(key => old[key] !== row[key])) {
      changed.push({ before: old, after: row });
    }
  }
  return { added, removed: [...previous.values()], changed };
}

// A whole net is not necessarily a route. Only order an unambiguous single-layer
// chain of straight segments, with exact endpoint matches. Never infer connectivity.
export function referenceChain(rows) {
  if (!rows.length || rows.some(p => p.type !== 'Line' || p.layer !== rows[0].layer || p.net !== rows[0].net)) return null;
  const edges = new Map();
  for (const { start, end } of rows) {
    if (![...start, ...end].every(Number.isFinite)) return null;
    for (const [a, b] of [[start, end], [end, start]]) {
      const key = a.join(',');
      if (!edges.has(key)) edges.set(key, []);
      edges.get(key).push(b);
    }
  }
  const ends = [...edges].filter(([, adjacent]) => adjacent.length === 1);
  if (ends.length !== 2 || [...edges.values()].some(list => list.length > 2)) return null;
  const path = [ends[0][0].split(',').map(Number)];
  while (path.length <= rows.length) {
    const next = edges.get(path.at(-1).join(',')).find(p => p.join(',') !== path.at(-2)?.join(','));
    if (!next) return null;
    path.push(next);
  }
  return path;
}
