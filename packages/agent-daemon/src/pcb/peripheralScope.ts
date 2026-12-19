import { bomLabel, clear, contains, GAP, requireState, type Body, type Pin, type Scene, type VerifiedDecoupling } from './scene.js';
import type { BoundsNm } from './padBounds.js';
import { isValidRegionBox, normalizeRef, type ModuleWorkOrder } from './macroWorkOrder.js';
import { common, ground, signalPaths, type SignalPath, type SignalIndex } from './signalPaths.js';
import type { SignalRole, PairGroup } from './signalGroups.js';
export { common };

export function workOrderRegionBoundsNm(workOrder: ModuleWorkOrder): BoundsNm {
  requireState(isValidRegionBox(workOrder.regionBox), `工单 ${workOrder.moduleId} 的 regionBox 无效`);
  return {
    minXNm: Math.round(workOrder.regionBox.minXMm * 1e6),
    minYNm: Math.round(workOrder.regionBox.minYMm * 1e6),
    maxXNm: Math.round(workOrder.regionBox.maxXMm * 1e6),
    maxYNm: Math.round(workOrder.regionBox.maxYMm * 1e6),
  };
}

export interface PassiveArrayScopeResult {
  workOrder: ModuleWorkOrder;
  regionBoundsNm: BoundsNm;
  activeParts: Body[];
  movableParts: Body[];
  fixedParts: Body[];
  dnpParts: Body[];
  externalObstacleParts: Body[];
  partById: Map<string, Body>;
  activeRefSet: Set<string>;
  dnpRefSet: Set<string>;
  fixedRefSet: Set<string>;
}

/**
 * Dedicated 2B passive_array / hybrid_bank work-order scope resolver (P1-08).
 * Allows empty editor selection, multi-IC switch spines (e.g. U9/U10), inductors/toroids,
 * and passives strictly within `workOrder.refs`, keeping all out-of-order and fixed parts as obstacles.
 */
export function passiveArrayScope(
  scene: Scene,
  workOrder: ModuleWorkOrder,
  extraFixedRefs?: ReadonlyArray<string>,
): PassiveArrayScopeResult {
  requireState(
    workOrder && (workOrder.archetype === 'passive_array' || workOrder.archetype === 'hybrid_bank'),
    '阵列作用域仅适用于 passive_array / hybrid_bank 工单',
  );
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(
    contains(scene.board, regionBoundsNm),
    `阵列工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`,
  );

  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const activeRefSet = new Set<string>();
  for (const r of workOrder.refs ?? []) {
    const nr = normalizeRef(r);
    if (!nr) continue;
    requireState(!activeRefSet.has(nr), `阵列工单 ${workOrder.moduleId} 存在重复位号 ${r}`);
    requireState(!dnpRefSet.has(nr), `阵列工单 ${workOrder.moduleId} 位号 ${r} 同时出现在 refs 与 dnpRefs`);
    activeRefSet.add(nr);
  }
  requireState(activeRefSet.size > 0, `阵列工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const extraFixedSet = new Set((extraFixedRefs ?? []).map(normalizeRef).filter(Boolean));
  const refCounts = new Map<string, number>();
  for (const part of scene.parts) {
    const nr = normalizeRef(part.ref);
    refCounts.set(nr, (refCounts.get(nr) ?? 0) + 1);
  }
  for (const nr of activeRefSet) {
    requireState((refCounts.get(nr) ?? 0) <= 1, `画布中阵列工单位号 ${nr} 重复，拒绝执行`);
  }

  const activeParts: Body[] = [];
  const movableParts: Body[] = [];
  const fixedParts: Body[] = [];
  const dnpParts: Body[] = [];
  const externalObstacleParts: Body[] = [];
  const partById = new Map<string, Body>();
  const fixedRefSet = new Set<string>();
  const foundActive = new Set<string>();

  for (const part of scene.parts) {
    partById.set(part.id, part);
    const nr = normalizeRef(part.ref);
    if (dnpRefSet.has(nr) || (activeRefSet.has(nr) && part.addIntoBom === false)) {
      if (activeRefSet.has(nr) && part.addIntoBom === false) {
        throw new Error(`阵列工单 ${workOrder.moduleId} 的活动位号 ${part.ref} 在画布中为 DNP (addIntoBom=false)`);
      }
      dnpParts.push(part);
      continue;
    }
    if (activeRefSet.has(nr)) {
      foundActive.add(nr);
      activeParts.push(part);
      if (part.fixed || extraFixedSet.has(nr)) {
        fixedParts.push(part);
        fixedRefSet.add(nr);
      } else {
        movableParts.push(part);
      }
    } else {
      externalObstacleParts.push(part);
    }
  }

  const missing = [...activeRefSet].filter((nr) => !foundActive.has(nr));
  requireState(
    missing.length === 0,
    `阵列工单 ${workOrder.moduleId} 缺少画布器件: ${missing.join(', ')}`,
  );

  return {
    workOrder,
    regionBoundsNm,
    activeParts,
    movableParts,
    fixedParts,
    dnpParts,
    externalObstacleParts,
    partById,
    activeRefSet,
    dnpRefSet,
    fixedRefSet,
  };
}

/**
 * Scope a Scene's selection strictly to an `ic_star` / `power_loop` work order's active refs
 * while keeping EVERY out-of-order part in `scene.parts` as a solid obstacle (P1-06).
 */
export function scopeSceneToWorkOrder(scene: Scene, workOrder: ModuleWorkOrder): {
  scopedScene: Scene;
  regionBoundsNm: BoundsNm;
  activeRefSet: Set<string>;
  dnpRefSet: Set<string>;
} {
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(
    contains(scene.board, regionBoundsNm),
    `工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`,
  );
  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const activeRefSet = new Set<string>();
  for (const r of workOrder.refs ?? []) {
    const nr = normalizeRef(r);
    if (!nr) continue;
    requireState(!dnpRefSet.has(nr), `工单 ${workOrder.moduleId} 位号 ${r} 同时出现在 refs 与 dnpRefs`);
    activeRefSet.add(nr);
  }
  requireState(activeRefSet.size > 0, `工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const activeBodies = scene.parts.filter(
    (p) => activeRefSet.has(normalizeRef(p.ref)) && !dnpRefSet.has(normalizeRef(p.ref)) && p.addIntoBom !== false,
  );
  requireState(activeBodies.length > 0, `工单 ${workOrder.moduleId} 在画布中未找到任何活动器件`);

  // Restrict selection strictly to active parts belonging to this work order (never allowing out-of-order refs!)
  const activeIdSet = new Set(activeBodies.map((b) => b.id));
  const filteredSelected = scene.selected.filter((id) => activeIdSet.has(id));
  const selected = filteredSelected.length >= 2 || (filteredSelected.length === 1 && activeBodies.length === 1)
    ? filteredSelected
    : activeBodies.map((b) => b.id).sort();

  return {
    scopedScene: {
      ...scene,
      selected,
    },
    regionBoundsNm,
    activeRefSet,
    dnpRefSet,
  };
}
const passive = (c: Body) => /^[RC]\d+$/i.test(c.ref) && c.pins.length === 2;
export type Link = {
  role?: SignalRole;
  paths?: SignalPath[]; incomplete?: boolean; verifiedBrief?: true;
  name?: string; dnp?: boolean; endpoints: { ref: string; pin: string; name?: string; net: string; dnp?: boolean }[];
  ref: string; net: string; target: string; other: string; peers: string[]; ask: boolean; active: boolean;
};
export type Scope = { single: boolean; outline: boolean; overLimit: boolean; links: Link[];
  groups: ({kind?:'shunt';net:string; refs:string[]}|PairGroup)[] };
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

  const byNet: SignalIndex = new Map();
  const pathsByNet = new Map<string,ReturnType<typeof signalPaths>>();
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
  const verifiedDecouplingMap = new Map<string, VerifiedDecoupling>();
  for (const item of scene.decoupling ?? []) {
    if (item.targetIc.toUpperCase() === anchor.ref.toUpperCase()) {
      verifiedDecouplingMap.set(item.ref.toUpperCase(), item);
    }
  }
  const usedDecoupling = new Map<string, VerifiedDecoupling>();
  function candidate(c: Body) {
    if (!passive(c)) return '仅支持两脚 R/C';
    if (refs.get(c.ref.toUpperCase()) !== 1) return '位号重复';
    if (c.fixed) return '已锁定、编组或含受保护图元';
    if (!discover && c.addIntoBom === false) return '请在外围整理的归属页手动纳入';
    if (![1,2].includes(c.layer) || c.layer !== anchor.layer || c.pins.some(p=>p.layer !== c.layer)) return '非同面贴片';
    if (!clear(c.bounds,scene.board,GAP)) return '保留板内或压边器件';
    if (scene.obstacles.some(o=>!clear(c.bounds,o.bounds,GAP))) return '与现有走线或独立图元邻接';
    const pairs = c.pins.flatMap(pin=>!pin.net || common.test(pin.net) ? [] :
      anchor.pins.filter(t=>t.net === pin.net).map(target=>({pin,target})));
    let verifiedDecoupling: VerifiedDecoupling | undefined;
    if (!pairs.length && c.pins.every(p=>common.test(p.net))) {
      const binding = verifiedDecouplingMap.get(c.ref.toUpperCase());
      if (binding) {
        const powerPin = c.pins.find(p => p.net === binding.net && !ground.test(p.net));
        const targetPin = powerPin
          ? anchor.pins.find(t => t.number === binding.targetPin && t.net === binding.net)
          : undefined;
        if (powerPin && targetPin) {
          pairs.push({ pin: powerPin, target: targetPin });
          verifiedDecoupling = {
            ref: c.ref,
            targetIc: anchor.ref,
            targetPin: targetPin.number,
            net: powerPin.net,
          };
        }
      }
      if (!verifiedDecoupling) {
        return `${c.pins.map(p=>p.net).join(' / ')} · 仅电源地，需确认供电归属`;
      }
    }
    if (discover && pairs.length===2 && pairs[0].pin.net!==pairs[1].pin.net &&
        anchor.addIntoBom===true && c.addIntoBom===true) {
      const [a,b]=pairs;
      const opposite=/^R/i.test(c.ref)?/^C\d+$/i:/^R\d+$/i;
      const parallel=(byNet.get(a.pin.net)??[]).filter(({body})=>body!==anchor && opposite.test(body.ref) &&
        body.pins.length===2 && body.addIntoBom===true && refs.get(body.ref.toUpperCase())===1 &&
        body.pins.some(p=>p.net===b.pin.net));
      const pins=pairs.map(p=>anchor.ref+'.'+p.target.number).join(' / ');
      return parallel.length===1 ? `与 ${parallel[0].body.ref} 并联 RC · 跨接 ${pins}，保留原位` :
        `跨接 ${pins}，需指定目标脚`;
    }
    if (pairs.length !== 1) return pairs.length ? '对应多个主件焊盘，需指定目标脚' : '没有与主件直接相连的信号脚';
    const {pin,target} = pairs[0];
    const neighbours = new Set(byNet.get(pin.net)!.map(p=>p.body));
    if (!verifiedDecoupling && neighbours.size > 8) return `${pin.net} · 高扇出网络`;
    if (!verifiedDecoupling && !discover && [...neighbours].some(p=>p !== anchor && isIc(p))) return '多主件或高扇出网络';
    if (verifiedDecoupling
      ? scene.obstacles.some(o=>o.net === pin.net && !clear(target.bounds, o.bounds, GAP))
      : scene.obstacles.some(o=>o.net === pin.net)) return '目标信号已有走线或独立图元';
    if (verifiedDecoupling) usedDecoupling.set(c.ref.toUpperCase(), verifiedDecoupling);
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
        endpoints.push({ref:body.ref || '?',pin:end.number,name:body.name,net,...bomLabel(body)});
        if (endpoints.length >= 8) break sides;
      }
    }
    // Keep the original string labels for existing workbench versions.
    const peers = endpoints.map(e=>`${e.ref}.${e.pin} (${e.net})`);
    // The additional evidence can only narrow automatic placement. Ownership,
    // target pads and the candidate set are still strictly one hop.
    let signal=pathsByNet.get(pin.net);
    if (!signal) {
      signal=signalPaths(byNet,refs,anchor,pin.net);
      pathsByNet.set(pin.net,signal);
    }
    const paths=signal.paths.filter(p=>p.via[0].ref!==c.ref || p.via.length>1);
    const ask = c.addIntoBom === false || endpoints.length > 0 || !common.test(other) || paths.length>0 || signal.uncertain;
    const link:Link = {ref:c.ref,name:c.name,...bomLabel(c),endpoints,net:pin.net,target:target.number,other,peers,ask,active:!ask,...(verifiedDecoupling ? {verifiedBrief:true} : {})};
    if (paths.length) link.paths=paths;
    if (signal.uncertain) link.incomplete=true;
    matches.push({body:c,pin,target,link});
  }
  for (const c of single ? direct : selected) {
    if (c === anchor) continue;
    const reason = candidate(c);
    if (reason) skipped.push({ref:c.ref,reason:c.addIntoBom === false ? `DNP（不加入 BOM） · ${reason}` : reason});
  }
  let scope: Scope | undefined;
  if (discover) {
    const links = matches.map(m=>m.link!);
    const overLimit = links.filter(l=>l.active).length > 24;
    const changed = new Set(toggled);
    requireState(changed.size === toggled.length && [...changed].every(ref=>links.some(l=>l.ref===ref)), '归属变更不在本次候选内');
    for (const link of links) link.active = (!overLimit && link.active) !== changed.has(link.ref);
    // Each candidate has exactly one anchor pin on its net. Only offer bulk
    // selection for confirmed populated shunts, never a series or spare part.
    const groupsByNet=new Map<string,string[]>();
    for (const {body,link} of matches) {
      if (!link?.ask || link.incomplete || body.addIntoBom!==true || !common.test(link.other)) continue;
      const group=groupsByNet.get(link.net)??[];
      group.push(link.ref); groupsByNet.set(link.net,group);
    }
    const groups=[...groupsByNet].filter(([,refs])=>refs.length>1).map(([net,refs])=>({net,refs:refs.sort()}));
    scope = {single,outline,overLimit,links,groups};
  }
  const active = matches.filter(m=>m.link?.active !== false);
  requireState(active.length <= 24,'单次最多整理 24 件，请减小选区');
  const decoupling = [...usedDecoupling.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref, 'en', { numeric: true }),
  );
  return {anchor,skipped,active,scope,decoupling};
}
