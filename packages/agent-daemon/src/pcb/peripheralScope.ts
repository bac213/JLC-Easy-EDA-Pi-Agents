import { clear, contains, GAP, requireState, type Body, type Pin, type Scene } from './scene.js';

export const common = /(?:^|[_+\-/])(?:[ADP]?GND\w*|V(?:CC|DD|SS|BAT|BUS|IN|OUT|REF)\w*|[ADP]?\d+(?:\.\d+)?V\d*)(?:$|[_+\-/])/i;
const ground = /(?:^|[_+\-/])[ADP]?GND\w*(?:$|[_+\-/])/i;
const passive = (c: Body) => /^[RC]\d+$/i.test(c.ref) && c.pins.length === 2;
export type Link = {
  name?: string; endpoints: { ref: string; pin: string; name?: string; net: string }[];
  ref: string; net: string; target: string; other: string; peers: string[]; ask: boolean; active: boolean;
};
export type Scope = { single: boolean; outline: boolean; overLimit: boolean; links: Link[] };
type Match = { body: Body; pin: Pin; target: Pin; link?: Link };

// Only the external workbench explicitly opts into network discovery. Never
// mutate the editor selection or substitute a synthetic one for the transaction.
export function peripheralScope(scene: Scene, toggled?: string[]) {
  const discover = toggled !== undefined;
  const ids = new Set(scene.selected);
  requireState(ids.size === scene.selected.length, '选区重复');
  const outline = discover && ids.delete(scene.outlineId);
  const selected = scene.parts.filter(c => ids.has(c.id));
  requireState(selected.length === ids.size, '选区含线段、焊盘或文本，请只选器件（可含已识别的板框）');
  const inside = selected.filter(c => contains(scene.board,c.bounds));
  const isIc = (c:Body) => /^U\d/i.test(c.ref);
  const anchors = discover ? (inside.length === 1 ? inside : inside.filter(c => !passive(c))) : selected.filter(isIc);
  requireState(anchors.length === 1 && (discover || selected.length >= 2), discover ?
    '请单选一颗已放入板框的主件，或连同板外 R/C 一起框选' : '请选择一颗已摆好的 U 位号主件及其板外电阻、电容');
  const anchor = anchors[0];
  requireState(contains(scene.board,anchor.bounds), '请先将主件完整放入板框');
  if (discover) requireState(anchor.ref && anchor.pins.length, '主件缺少位号或焊盘');

  const byNet = new Map<string, {body: Body; pin: Pin}[]>();
  const refs = new Map<string,number>();
  for (const body of scene.parts) {
    const key = body.ref.toUpperCase();
    refs.set(key,(refs.get(key) ?? 0)+1);
    for (const pin of body.pins) if (pin.net) {
      const entries = byNet.get(pin.net) ?? [];
      entries.push({body,pin}); byNet.set(pin.net,entries);
    }
  }
  if (discover) requireState(refs.get(anchor.ref.toUpperCase()) === 1, '主件位号重复');
  const single = discover && selected.length === 1;
  const direct = new Set<Body>();
  // One hop only. Never collect the whole board via a ground return. Shared
  // supply pairs are diagnostics, not permission to place decouplers.
  if (single) for (const net of new Set(anchor.pins.map(p=>p.net))) {
    if (!net || ground.test(net)) continue;
    for (const {body} of byNet.get(net) ?? []) {
      if (passive(body) && (!common.test(net) || body.pins.every(p=>common.test(p.net)))) direct.add(body);
    }
  }
  const skipped: {ref:string; reason:string}[] = [];
  const matches: Match[] = [];
  function candidate(c: Body) {
    if (!passive(c)) return '仅支持两脚 R/C';
    if (refs.get(c.ref.toUpperCase()) !== 1) return '位号重复';
    if (c.fixed) return '已锁定、编组或含受保护图元';
    if (![1,2].includes(c.layer) || c.layer !== anchor.layer || c.pins.some(p=>p.layer !== c.layer)) return '非同面贴片';
    if (!clear(c.bounds,scene.board,GAP)) return '保留板内或压边器件';
    if (scene.obstacles.some(o=>!clear(c.bounds,o.bounds,GAP))) return '与现有走线或独立图元邻接';
    const pairs = c.pins.flatMap(pin=>!pin.net || common.test(pin.net) ? [] :
      anchor.pins.filter(t=>t.net === pin.net).map(target=>({pin,target})));
    if (!pairs.length && c.pins.every(p=>common.test(p.net))) return `${c.pins.map(p=>p.net).join(' / ')} · 仅电源地，需确认供电归属`;
    if (pairs.length !== 1) return pairs.length ? '对应多个主件焊盘，需指定目标脚' : '没有与主件直接相连的信号脚';
    const {pin,target} = pairs[0];
    const neighbours = new Set(byNet.get(pin.net)!.map(p=>p.body));
    if (neighbours.size > 8) return `${pin.net} · 高扇出网络`;
    if (!discover && [...neighbours].some(p=>p !== anchor && isIc(p))) return '多主件或高扇出网络';
    if (scene.obstacles.some(o=>o.net === pin.net)) return '目标信号已有走线或独立图元';
    if (!discover) { matches.push({body:c,pin,target}); return; }
    const other = c.pins.find(p=>p !== pin)!.net;
    // Parallel parts or multiple signal branches can mean separate local
    // networks even if the selected device is the only direct IC endpoint.
    // Consult the whole net, not just the box selection. Do not traverse a
    // series component to claim another net as a placement target.
    const branches = new Set<Body>(), parallel = new Set<Body>();
    for (const body of neighbours) {
      if (body === anchor || !passive(body)) continue;
      const far = body.pins.find(p=>p.net !== pin.net)?.net;
      if (far && !common.test(far)) branches.add(body);
      if (far === other && body.ref[0].toUpperCase() === c.ref[0].toUpperCase()) parallel.add(body);
    }
    const endpoints: Link['endpoints'] = [];
    sides: for (const net of new Set([pin.net,other])) {
      if (!net || common.test(net)) continue;
      for (const {body,pin:end} of byNet.get(net) ?? []) {
        if (body === anchor || body === c) continue;
        if (passive(body) && !(net === pin.net && (parallel.has(body) || (branches.size > 1 && branches.has(body))))) continue;
        endpoints.push({ref:body.ref || '?',pin:end.number,name:body.name,net});
        if (endpoints.length >= 8) break sides;
      }
    }
    // Keep the original string labels for existing workbench versions.
    const peers = endpoints.map(e=>`${e.ref}.${e.pin} (${e.net})`);
    const ask = endpoints.length > 0 || !common.test(other);
    const link = {ref:c.ref,name:c.name,endpoints,net:pin.net,target:target.number,other,peers,ask,active:!ask};
    matches.push({body:c,pin,target,link});
  }
  for (const c of single ? direct : selected) {
    if (c === anchor) continue;
    const reason = candidate(c);
    if (reason) skipped.push({ref:c.ref,reason});
  }
  let scope: Scope | undefined;
  if (discover) {
    const links = matches.map(m=>m.link!);
    const overLimit = links.filter(l=>l.active).length > 24;
    const changed = new Set(toggled);
    requireState(changed.size === toggled.length && [...changed].every(ref=>links.some(l=>l.ref===ref)), '归属变更不在本次候选内');
    for (const link of links) link.active = (!overLimit && link.active) !== changed.has(link.ref);
    scope = {single,outline,overLimit,links};
  }
  const active = matches.filter(m=>m.link?.active !== false);
  requireState(active.length <= 24,'单次最多整理 24 件，请减小选区');
  return {anchor,skipped,active,scope};
}
