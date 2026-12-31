// Extracted from schNeuralAdvisor.ts
import type { NeuralModelRegistry } from '../../ml/modelRegistry.js';
import { dirVectorFromRotation, normalizeRotation90, transformLocalBBox, transformLocalPoint, type BBox, type PlacedObstacle, type Point2D, type SheetSafeArea, type SymbolGeometry } from '../edaGeometry.js';
import { type AttachSide, classifySchNet, isLocalSeriesRailNet } from './schema.js';
import type { DraftBuiltTensors, DraftCompiledBlueprint, DraftComponentInput, DraftLayoutPrior, DraftMicroBlockPlan, DraftNetInput, DraftPlannedSlot, DraftWiringGuide } from './draftContracts.js';
import { buildDraftTensors } from './draftTensors.js';
import { getLocalPinCoords2Pin, runDraftAdvisor } from './draftWeaveAndOrder.js';
import { type OrthogonalSlotPlannerOptions, bboxForPlacedSymbol, planOrthogonalSlotsFromDraft } from './slotPlanner.js';
import { type DraftJudgeComponentInput, type DraftJudgeFlagPortInput, type DraftJudgePageInput, type DraftJudgePinInput, type DraftJudgeReport, runDraftJudgeAdvisor, translateDraftJudgeAlerts } from './criticGnn.js';

// Pre-Write Virtual Draft-Judge Scoring, Micro-Block Builder & Live Alerts
// ---------------------------------------------------------------------------

export function buildDraftWiringGuide(
  prior: DraftLayoutPrior,
  built: DraftBuiltTensors,
  slots: readonly DraftPlannedSlot[],
): DraftWiringGuide {
  const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
  const netPriorByName = new Map(prior.nets.map((n) => [n.net, n]));

  const powerFlags: DraftWiringGuide['power_flags'] = [];
  const directWires: DraftWiringGuide['direct_wires'] = [];
  const netPorts: DraftWiringGuide['net_ports'] = [];

  for (const net of built.nets) {
    const pinStrings = net.pinRefs.map(({ ci, pinNum }) => `${built.comps[ci].ref}.${pinNum}`);
    if (pinStrings.length === 0) continue;

    if (net.isPower || net.isGnd || net.isNegRail) {
      const ptsPwr = net.compIndices
        .map((ci) => slotByRef.get(built.comps[ci].ref.toUpperCase()))
        .filter((s): s is DraftPlannedSlot => Boolean(s));
      const pwrBlockSpan = new Set(ptsPwr.map((p) => p.block_id)).size;

      // Local series/filter midpoint node (e.g. FB1.2 -> L2.1 `AVDD_5V_MID`, or 2-pin local intermediate power node):
      // connect directly with a physical wire instead of splitting into isolated power flags!
      if (!net.isGnd && isLocalSeriesRailNet(net.name) && net.compIndices.length <= 3 && pwrBlockSpan <= 1) {
        directWires.push({ net: net.name, pins: pinStrings, confidence: 0.95 });
        continue;
      }

      // Single-block local power/filter chain (e.g. L2 -> C9..C11 -> TP4 or U1.5 / R2.2 / C1.1):
      // advise continuous rail wire with a single power symbol at the outer end instead of scattering flags!
      if (!net.isGnd && net.compIndices.length >= 2 && net.compIndices.length <= 6 && pwrBlockSpan <= 1) {
        powerFlags.push({
          net: net.name,
          pins: pinStrings,
          chain_wire: true,
          hint: '同子块功率/滤波链优先连成一根连续干线（合并传进 flags.pins 或物理直连），仅在干线外端挂 1 个电源符号',
        });
        continue;
      }

      powerFlags.push({ net: net.name, pins: pinStrings });
      continue;
    }

    const np = netPriorByName.get(net.name);
    const conf = np?.confidence ?? 0.7;

    // Single-pin external net on this page MUST be a NetPort (cross-page signal).
    // NOTE: Check `pinStrings.length <= 1` (NOT `net.compIndices.length <= 1`), so a 2-pin self-loop
    // on the same IC (e.g. `DIV2_FB = U2.2, U2.6`) is not misclassified as a 1-pin external port!
    if (pinStrings.length <= 1) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: 1,
        reason: '跨页/单端外部信号',
      });
      continue;
    }

    // Same-IC multi-pin net: direct wire if all pins share the SAME side (short U-loop like DIV2_FB),
    // NetPort if pins jump across opposite sides of the IC (avoids routing around the whole IC body).
    if (net.compIndices.length === 1 && pinStrings.length >= 2) {
      const comp = built.comps[net.compIndices[0]];
      const sides = new Set(
        net.pinRefs
          .map(({ pinNum }) => comp.pins.find((p) => p.number === pinNum)?.libSide)
          .filter((s): s is AttachSide => Boolean(s)),
      );
      if (sides.size >= 2) {
        netPorts.push({
          net: net.name,
          pins: pinStrings,
          confidence: 0.95,
          reason: '同 IC 跨两侧互连，用 NetPort 避免绕芯片外框长线',
        });
      } else {
        directWires.push({ net: net.name, pins: pinStrings, confidence: 0.95 });
      }
      continue;
    }

    // Check physical Manhattan distance between planned slots on this net
    const pts = net.compIndices
      .map((ci) => slotByRef.get(built.comps[ci].ref.toUpperCase()))
      .filter((s): s is DraftPlannedSlot => Boolean(s));
    let maxSpan = 0;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        maxSpan = Math.max(maxSpan, Math.abs(pts[i].x - pts[j].x) + Math.abs(pts[i].y - pts[j].y));
      }
    }
    const blockSpan = new Set(pts.map((p) => p.block_id)).size;

    // Inter-block signals ALWAYS use NetPorts (prevents long cross-block spaghetti wires, avoids bare
    // wire net labels overlapping nearby parts, and keeps every logical block independently reflowable!).
    // Within the SAME logical block:
    // - 2..4 component subcircuit nets ALWAYS use clean direct wires.
    // - Local passive/tuning/filter/LED-array parallel clusters attached to at most 1 multi-pin IC
    //   (e.g. U4.4/5 + C24/C25/C26/C28 + C27/R13 on NFC_AC0/NFC_AC1, up to 10 components and span < 650)
    //   ALSO use clean direct wires instead of shattering into 12 vertical NetPorts!
    // - True multi-IC high-fanout buses (>= 2 multi-pin ICs and >= 5 components) or extreme fanout (>= 11)
    //   use NetPorts.
    const multiPinCompsOnNet = net.compIndices.filter((ci) => built.comps[ci].pins.length >= 3).length;
    const isLocalPassiveParallelBus =
      blockSpan <= 1 &&
      multiPinCompsOnNet <= 1 &&
      net.compIndices.length <= 10 &&
      maxSpan < 650;
    const preferPort =
      blockSpan > 1 ||
      (!isLocalPassiveParallelBus && net.compIndices.length >= 5) ||
      (np?.policy === 'net_label' && maxSpan >= 650);

    if (preferPort) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: conf,
        reason:
          blockSpan > 1
            ? '跨逻辑块信号统一用 NetPort 端口互联（防长线压字且保持各块独立可重排）'
            : '高扇出总线信号',
      });
    } else {
      directWires.push({ net: net.name, pins: pinStrings, confidence: conf });
    }
  }

  return {
    power_flags: powerFlags,
    direct_wires: directWires,
    net_ports: netPorts,
  };
}

function buildVirtualJudgePageInput(
  slots: readonly DraftPlannedSlot[],
  built: DraftBuiltTensors,
  geomByRef: ReadonlyMap<string, SymbolGeometry> | undefined,
  wiringGuide: DraftWiringGuide,
): DraftJudgePageInput {
  const compByRef = new Map(built.comps.map((c) => [c.ref.toUpperCase(), c]));
  const pinWorldByKey = new Map<string, { x: number; y: number; rotation: number }>();

  const components: DraftJudgeComponentInput[] = [];
  for (const s of slots) {
    const ic = compByRef.get(s.ref.toUpperCase());
    const geom = geomByRef?.get(s.ref);
    const bodyBox = geom
      ? transformLocalBBox(geom.bodyBBox, s.x, s.y, s.rotation, false)
      : bboxForPlacedSymbol(s.x, s.y, s.rotation, undefined, 40, 30);
    const fullBox = bboxForPlacedSymbol(s.x, s.y, s.rotation, geom);

    const pins: DraftJudgePinInput[] = [];
    if (geom && geom.pins.length > 0) {
      for (const gp of geom.pins) {
        const pt = transformLocalPoint(gp.x, gp.y, s.x, s.y, s.rotation, false);
        const wRot = normalizeRotation90(gp.rotation + s.rotation);
        const matched = ic?.pins.find((p) => p.number.toUpperCase() === gp.pinNumber.toUpperCase());
        pins.push({
          designator: s.ref,
          pinNumber: gp.pinNumber,
          pinName: gp.pinName,
          x: pt.x,
          y: pt.y,
          rotation: wRot,
          ...(matched?.netName ? { netName: matched.netName } : {}),
          ...(matched?.elecType ? { elecType: matched.elecType } : {}),
        });
        pinWorldByKey.set(`${s.ref.toUpperCase()}.${gp.pinNumber.toUpperCase()}`, {
          x: pt.x,
          y: pt.y,
          rotation: wRot,
        });
      }
    } else if (ic) {
      const coords = getLocalPinCoords2Pin(ic);
      for (let pi = 0; pi < ic.pins.length; pi++) {
        const sp = ic.pins[pi];
        const lx = coords ? coords[pi].x : sp.libSide === 'L' ? -20 : sp.libSide === 'R' ? 20 : 0;
        const ly = coords ? coords[pi].y : sp.libSide === 'T' ? 20 : sp.libSide === 'B' ? -20 : 0;
        const pt = transformLocalPoint(lx, ly, s.x, s.y, s.rotation, false);
        const baseRot = sp.libSide === 'L' ? 180 : sp.libSide === 'R' ? 0 : sp.libSide === 'T' ? 90 : 270;
        const wRot = normalizeRotation90(baseRot + s.rotation);
        pins.push({
          designator: s.ref,
          pinNumber: sp.number,
          x: pt.x,
          y: pt.y,
          rotation: wRot,
          ...(sp.netName ? { netName: sp.netName } : {}),
          elecType: sp.elecType,
        });
        pinWorldByKey.set(`${s.ref.toUpperCase()}.${sp.number.toUpperCase()}`, {
          x: pt.x,
          y: pt.y,
          rotation: wRot,
        });
      }
    }

    components.push({
      ref: s.ref,
      value: ic?.value,
      libId: ic?.libId,
      x: s.x,
      y: s.y,
      bodyBBox: bodyBox,
      fullBBox: fullBox,
      pins,
    });
  }

  const wires: Array<{ net?: string; segments: Array<[Point2D, Point2D]> }> = [];
  const flagsAndPorts: DraftJudgeFlagPortInput[] = [];
  const netPins = new Map<string, Array<{ designator: string; pin: string }>>();

  for (const net of built.nets) {
    netPins.set(
      net.name,
      net.pinRefs.map(({ ci, pinNum }) => ({ designator: built.comps[ci].ref, pin: pinNum })),
    );
  }

  // Virtual Manhattan L-wires for direct_wire nets
  for (const dw of wiringGuide.direct_wires) {
    const pts = dw.pins
      .map((ps) => pinWorldByKey.get(ps.toUpperCase()))
      .filter((p): p is { x: number; y: number; rotation: number } => Boolean(p));
    if (pts.length < 2) continue;
    const segs: Array<[Point2D, Point2D]> = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5) {
        segs.push([{ x: a.x, y: a.y }, { x: b.x, y: b.y }]);
      } else {
        const mid: Point2D = { x: b.x, y: a.y };
        segs.push([{ x: a.x, y: a.y }, mid], [mid, { x: b.x, y: b.y }]);
      }
    }
    if (segs.length > 0) wires.push({ net: dw.net, segments: segs });
  }

  // Virtual upright Power flags (rot=0 -> UP) and downward GND flags (rot=0 -> DOWN)
  for (const pf of wiringGuide.power_flags) {
    const cls = classifySchNet(pf.net);
    const isGnd = cls.isGnd || cls.isNegRail;
    for (const ps of pf.pins) {
      const pt = pinWorldByKey.get(ps.toUpperCase());
      if (!pt) continue;
      const v = dirVectorFromRotation(pt.rotation);
      const stubX = pt.x + v.dx * 20;
      const stubY = pt.y + v.dy * 20;
      const fx = stubX;
      const fy = Math.abs(v.dy) > 0.5 ? stubY : stubY + (isGnd ? -20 : 20);
      wires.push({
        net: pf.net,
        segments:
          fx === stubX && fy === stubY
            ? [[{ x: pt.x, y: pt.y }, { x: fx, y: fy }]]
            : [
                [{ x: pt.x, y: pt.y }, { x: stubX, y: stubY }],
                [{ x: stubX, y: stubY }, { x: fx, y: fy }],
              ],
      });
      flagsAndPorts.push({
        kind: 'netflag',
        net: pf.net,
        x: fx,
        y: fy,
        rotation: 0,
        componentName: isGnd ? 'GND' : 'VCC',
      });
    }
  }

  // Virtual NetPorts for cross-block / external nets
  for (const np of wiringGuide.net_ports) {
    for (const ps of np.pins) {
      const pt = pinWorldByKey.get(ps.toUpperCase());
      if (!pt) continue;
      const v = dirVectorFromRotation(pt.rotation);
      const px = pt.x + v.dx * 30;
      const py = pt.y + v.dy * 30;
      wires.push({ net: np.net, segments: [[{ x: pt.x, y: pt.y }, { x: px, y: py }]] });
      flagsAndPorts.push({
        kind: 'netport',
        net: np.net,
        x: px,
        y: py,
        rotation: pt.rotation,
      });
    }
  }

  return { components, wires, flagsAndPorts, netPins };
}

function splitIntoMicroBlocks(
  prior: DraftLayoutPrior,
  slots: readonly DraftPlannedSlot[],
  maxMicroBlockSize = 8,
  nets?: readonly DraftNetInput[],
): DraftMicroBlockPlan[] {
  const cap = Math.max(2, Math.min(12, maxMicroBlockSize));
  const CHANNEL_ATOMIC_CAP = 14;
  const slotByRef = new Map(slots.map((s) => [s.ref, s]));
  const compByRef = new Map(prior.components.map((c) => [c.ref, c]));
  const microBlocks: DraftMicroBlockPlan[] = [];
  let mbSeq = 1;

  // Build ref -> connected non-power/gnd neighbor refs map so parallel channel passives
  // (e.g. 7 segment current-limiting resistors R11..R17 bridging U13 <-> DS1) stay atomic!
  const sigNeighborsByRef = new Map<string, Set<string>>();
  if (nets && nets.length > 0) {
    for (const n of nets) {
      const cls = classifySchNet(n.name);
      if (cls.isPower || cls.isGnd) continue;
      const netRefs = Array.from(
        new Set(
          (n.pins ?? [])
            .map((p) => String(p).split('.')[0]?.trim().toUpperCase())
            .filter(Boolean),
        ),
      );
      if (netRefs.length < 2 || netRefs.length > 8) continue;
      for (const r of netRefs) {
        let set = sigNeighborsByRef.get(r);
        if (!set) {
          set = new Set();
          sigNeighborsByRef.set(r, set);
        }
        for (const o of netRefs) {
          if (o !== r) set.add(o);
        }
      }
    }
  }

  for (const blk of prior.blocks) {
    const blkSlots = blk.refs.map((r) => slotByRef.get(r)).filter((s): s is DraftPlannedSlot => Boolean(s));
    if (blkSlots.length === 0) continue;

    const anchorSlot =
      blkSlots.find((s) => s.role === 'anchor') ??
      blkSlots.find((s) => s.role === 'series_rail_top') ??
      blkSlots[0];
    const anchorRef = anchorSlot.ref;

    // Cohesive functional channel rule: keep an entire logical channel (e.g. CD4511 + 7-seg display +
    // 7 segment resistors + 1 decoupling cap = 10 parts, up to 14 parts) in ONE micro-block so a
    // single signal/display channel is NEVER split in half with deferred_nets!
    const anchorCount = blkSlots.filter((s) => s.role === 'anchor' || s.role === 'downstream_ic').length;
    const isCohesiveChannel =
      blkSlots.length <= cap ||
      (blkSlots.length <= CHANNEL_ATOMIC_CAP && anchorCount <= 3);
    if (isCohesiveChannel) {
      const mbId = mbSeq++;
      for (const s of blkSlots) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label:
          blkSlots.length === 1
            ? `${anchorRef}`
            : `${anchorRef} 完整功能通道 (${blkSlots.length}颗)`,
        anchor: anchorRef,
        refs: blkSlots.map((s) => s.ref),
        placements: blkSlots,
      });
      continue;
    }

    // Large logical block (e.g. MCU + 18 passives): separate anchor+core, sub-anchors (e.g. XTAL+load caps),
    // atomic parallel channel bridges (e.g. R11..R17 connecting U13 <-> DS1), remaining signal clusters,
    // and decoupling bank so related parts never split across micro-blocks!
    const primaryAnchors = blkSlots.filter((s) => s.role === 'anchor');
    const subAnchors = blkSlots.filter((s) => s.role === 'downstream_ic');
    const decouples = blkSlots.filter((s) => s.role === 'shunt_decouple');
    const subAnchorRefSet = new Set(subAnchors.map((s) => s.ref));
    const blkRefUpSet = new Set(blkSlots.map((s) => s.ref.toUpperCase()));
    const anchorUpSet = new Set([...primaryAnchors, ...subAnchors].map((s) => s.ref.toUpperCase()));

    // Cohesive sub-anchor groups (e.g. Y1 crystal + C16 + C17 load caps, OR DS1 + R11..R17 segment bank!)
    const subAnchorGroups: DraftPlannedSlot[][] = [];
    const consumedBySub = new Set<DraftPlannedSlot>();
    for (const sa of subAnchors) {
      const saUp = sa.ref.toUpperCase();
      const children = blkSlots.filter((s) => {
        if (s === sa || decouples.includes(s) || primaryAnchors.includes(s) || subAnchors.includes(s)) return false;
        if (s.anchor_ref === sa.ref) return true;
        // Also pull in 2-pin passives bridging between primaryAnchor and this sub-anchor (e.g. R11..R17 between U13 & DS1)
        const neigh = sigNeighborsByRef.get(s.ref.toUpperCase());
        return Boolean(neigh && neigh.has(saUp) && Array.from(neigh).some((n) => n !== saUp && blkRefUpSet.has(n)));
      });
      if (children.length > 0) {
        const grp = [sa, ...children];
        subAnchorGroups.push(grp);
        for (const item of grp) consumedBySub.add(item);
      }
    }

    // Detect parallel bridge buses among remaining non-decouple satellites (2+ passives sharing the same anchor-pair)
    const remainingPool = blkSlots.filter(
      (s) =>
        !primaryAnchors.includes(s) &&
        !decouples.includes(s) &&
        !consumedBySub.has(s) &&
        (!s.anchor_ref || !subAnchorRefSet.has(s.anchor_ref)),
    );
    const parallelSignatureGroups = new Map<string, DraftPlannedSlot[]>();
    const ungroupedCoreSats: DraftPlannedSlot[] = [];
    for (const s of remainingPool) {
      const neigh = sigNeighborsByRef.get(s.ref.toUpperCase());
      const anchorHits = neigh ? Array.from(neigh).filter((n) => anchorUpSet.has(n)).sort() : [];
      if (anchorHits.length >= 2) {
        const sig = anchorHits.join('::');
        const arr = parallelSignatureGroups.get(sig) ?? [];
        arr.push(s);
        parallelSignatureGroups.set(sig, arr);
      } else {
        ungroupedCoreSats.push(s);
      }
    }
    const atomicParallelGroups: DraftPlannedSlot[][] = [];
    for (const grp of parallelSignatureGroups.values()) {
      if (grp.length >= 2) {
        atomicParallelGroups.push(grp);
      } else {
        ungroupedCoreSats.push(...grp);
      }
    }

    // Group ungrouped satellites into connected local chains (e.g. R15+D4, R11+C8+C9, R9+R10+C6)
    // via non-anchor signal edges so paired passives/RC networks are NEVER chopped in half across batches!
    const satByRefUp = new Map(ungroupedCoreSats.map((s) => [s.ref.toUpperCase(), s]));
    const satVisited = new Set<string>();
    const satClusters: Array<{ items: DraftPlannedSlot[]; touchesAnchor: boolean; minX: number; maxY: number }> = [];
    for (const s of ungroupedCoreSats) {
      const startKey = s.ref.toUpperCase();
      if (satVisited.has(startKey)) continue;
      const queue = [startKey];
      satVisited.add(startKey);
      const items: DraftPlannedSlot[] = [];
      let touchesAnchor = false;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const slot = satByRefUp.get(cur);
        if (slot) items.push(slot);
        const neigh = sigNeighborsByRef.get(cur);
        if (neigh) {
          for (const nb of neigh) {
            if (anchorUpSet.has(nb)) {
              touchesAnchor = true;
              continue;
            }
            if (satByRefUp.has(nb) && !satVisited.has(nb)) {
              satVisited.add(nb);
              queue.push(nb);
            }
          }
        }
      }
      items.sort((a, b) => a.x - b.x || b.y - a.y || a.ref.localeCompare(b.ref));
      satClusters.push({
        items,
        touchesAnchor,
        minX: Math.min(...items.map((it) => it.x)),
        maxY: Math.max(...items.map((it) => it.y)),
      });
    }
    satClusters.sort(
      (a, b) =>
        Number(b.touchesAnchor) - Number(a.touchesAnchor) ||
        a.items.length - b.items.length ||
        a.minX - b.minX ||
        b.maxY - a.maxY,
    );

    // Sub-block 1: Primary anchor + direct core satellite clusters packed atomically (never splitting a chain!)
    const firstChunk: DraftPlannedSlot[] = [...primaryAnchors];
    const remainingClusters: DraftPlannedSlot[][] = [];
    for (const grp of atomicParallelGroups) {
      if (firstChunk.length + grp.length <= CHANNEL_ATOMIC_CAP) {
        firstChunk.push(...grp);
      } else {
        subAnchorGroups.push(grp);
      }
    }
    for (const cl of satClusters) {
      if (firstChunk.length + cl.items.length <= cap || (firstChunk.length === primaryAnchors.length && firstChunk.length + cl.items.length <= CHANNEL_ATOMIC_CAP)) {
        firstChunk.push(...cl.items);
      } else {
        remainingClusters.push(cl.items);
      }
    }
    if (firstChunk.length > 0) {
      const mbId = mbSeq++;
      for (const s of firstChunk) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} 核心与主外围 (${firstChunk.length}颗)`,
        anchor: anchorRef,
        refs: firstChunk.map((s) => s.ref),
        placements: firstChunk,
      });
    }

    // Cohesive sub-anchor / parallel-channel micro-blocks (keep atomic up to CHANNEL_ATOMIC_CAP!)
    for (const grp of subAnchorGroups) {
      const step = grp.length <= CHANNEL_ATOMIC_CAP ? grp.length : cap;
      for (let i = 0; i < grp.length; i += step) {
        const chunk = grp.slice(i, i + step);
        const mbId = mbSeq++;
        for (const s of chunk) s.micro_block_id = mbId;
        const saRef = grp[0].ref;
        const isXtal = compByRef.get(saRef)?.category === 'XTAL';
        microBlocks.push({
          micro_block_id: mbId,
          logical_block_id: blk.block_id,
          label: `${anchorRef} ${isXtal ? `${saRef} 晶振支路` : `${saRef} 功能通道`} (${chunk.length}颗)`,
          anchor: saRef,
          refs: chunk.map((s) => s.ref),
          placements: chunk,
        });
      }
    }

    // Remaining signal satellite sub-blocks packed by whole connected clusters (never chopping R+D or RC pairs!)
    let remChunk: DraftPlannedSlot[] = [];
    let remIdx = 1;
    const flushRemChunk = () => {
      if (remChunk.length === 0) return;
      const mbId = mbSeq++;
      for (const s of remChunk) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} 外围支路 ${remIdx++} (${remChunk.length}颗)`,
        anchor: anchorRef,
        refs: remChunk.map((s) => s.ref),
        placements: remChunk,
      });
      remChunk = [];
    };
    for (const cl of remainingClusters) {
      if (remChunk.length > 0 && remChunk.length + cl.length > cap) {
        flushRemChunk();
      }
      if (cl.length > CHANNEL_ATOMIC_CAP) {
        for (let i = 0; i < cl.length; i += cap) {
          remChunk = cl.slice(i, i + cap);
          flushRemChunk();
        }
      } else {
        remChunk.push(...cl);
      }
    }
    flushRemChunk();

    // Decoupling bank sub-blocks (ordered row-by-row top->bottom, then left->right!)
    decouples.sort((a, b) => b.y - a.y || a.x - b.x || a.ref.localeCompare(b.ref));
    for (let i = 0; i < decouples.length; i += cap) {
      const chunk = decouples.slice(i, i + cap);
      const mbId = mbSeq++;
      for (const s of chunk) s.micro_block_id = mbId;
      const catHint = compByRef.get(chunk[0].ref)?.category === 'C' ? '退耦电容阵列' : '电源旁路阵列';
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} ${catHint}${decouples.length > cap ? ` ${Math.floor(i / cap) + 1}` : ''} (${chunk.length}颗)`,
        anchor: anchorRef,
        refs: chunk.map((s) => s.ref),
        placements: chunk,
      });
    }
  }

  return microBlocks;
}

/**
 * Full pre-write SCH compiler: runs `Draft` (`SchLayoutGPS v3`) to get functional blocks,
 * Weave patterns, G5 polarity-verified poses, and wiring policies; generates 2-3 corridor
 * layout candidates; evaluates & locally refines them in memory with virtual `Draft-Judge`
 * (`SchCriticGNN v3`, ~2ms/eval) BEFORE touching the EasyEDA canvas!
 */
export async function compileDraftBlueprintWithJudge(params: {
  components: readonly DraftComponentInput[];
  nets?: readonly DraftNetInput[];
  safeArea: SheetSafeArea;
  existingObstacles: readonly PlacedObstacle[];
  startHint?: { x?: number; y?: number };
  geomByRef?: ReadonlyMap<string, SymbolGeometry>;
  registry?: NeuralModelRegistry;
  maxMicroBlockSize?: number;
  enableVirtualJudge?: boolean;
}): Promise<DraftCompiledBlueprint | null> {
  const t0 = Date.now();
  const prior = await runDraftAdvisor(params.components, params.nets, { registry: params.registry });
  if (!prior) return null;

  const built = buildDraftTensors(params.components, params.nets);
  const hasDecoupleCaps = prior.components.some((c) => c.weave_role === 'shunt_decouple');

  const variants: Array<{ name: string; opts: OrthogonalSlotPlannerOptions }> = [
    {
      name: 'standard_beside',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.0,
        decouplePlacement: 'beside_pin',
      },
    },
    {
      name: 'wide_corridor',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.25,
        decouplePlacement: hasDecoupleCaps ? 'beside_pin' : 'below_bank',
      },
    },
  ];
  if (hasDecoupleCaps) {
    variants.push({
      name: 'decouple_below_bank',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.05,
        decouplePlacement: 'below_bank',
      },
    });
  }

  let bestSlots = planOrthogonalSlotsFromDraft(
    prior,
    params.safeArea,
    params.existingObstacles,
    params.startHint,
    params.geomByRef,
    variants[0].opts,
  );
  let bestVariant = variants[0].name;
  let bestGuide = buildDraftWiringGuide(prior, built, bestSlots);
  let bestJudge: DraftJudgeReport | null = null;
  let candidatesEvaluated = 0;
  let refinementsAccepted = 0;

  const wantJudge = params.enableVirtualJudge !== false && built.nComps >= 2 && built.nNets >= 1;
  if (wantJudge) {
    for (let vi = 0; vi < variants.length; vi++) {
      const v = variants[vi];
      const candSlots =
        vi === 0
          ? bestSlots
          : planOrthogonalSlotsFromDraft(
              prior,
              params.safeArea,
              params.existingObstacles,
              params.startHint,
              params.geomByRef,
              v.opts,
            );
      const candGuide = vi === 0 ? bestGuide : buildDraftWiringGuide(prior, built, candSlots);
      const vPage = buildVirtualJudgePageInput(candSlots, built, params.geomByRef, candGuide);
      const judge = await runDraftJudgeAdvisor(vPage, { topK: 5, registry: params.registry });
      if (!judge) break; // ORT / Draft-Judge unavailable -> cleanly skip virtual scoring
      candidatesEvaluated++;
      if (!bestJudge || judge.readability_score > bestJudge.readability_score + 0.01) {
        bestJudge = judge;
        bestSlots = candSlots;
        bestGuide = candGuide;
        bestVariant = v.name;
      }
    }

    // Bounded in-memory local refinement (max 6 moves, inspired by sch_compiler.py Slot 6)
    if (bestJudge && bestSlots.length >= 3) {
      const area = params.safeArea.recommended_main_area ?? params.safeArea.drawable_bbox ?? {
        minX: 40,
        minY: 215,
        maxX: 1130,
        maxY: 785,
      };
      const titleBlock = params.safeArea.show_title_block === false ? undefined : params.safeArea.title_block_bbox;
      const existingBoxes = params.existingObstacles.map((o) => o.fullBBox);
      const boxesOverlap = (a: BBox, b: BBox, pad: number) =>
        a.minX - pad < b.maxX && a.maxX + pad > b.minX && a.minY - pad < b.maxY && a.maxY + pad > b.minY;

      const isCollisionFree = (candSlots: readonly DraftPlannedSlot[], moveIdx: number): boolean => {
        const s = candSlots[moveIdx];
        const box = bboxForPlacedSymbol(s.x, s.y, s.rotation, params.geomByRef?.get(s.ref));
        if (
          box.minX < area.minX + 10 ||
          box.maxX > area.maxX - 10 ||
          box.minY < area.minY + 10 ||
          box.maxY > area.maxY - 10
        ) {
          return false;
        }
        if (titleBlock && boxesOverlap(box, titleBlock, 20)) return false;
        if (existingBoxes.some((eb) => boxesOverlap(box, eb, 25))) return false;
        for (let j = 0; j < candSlots.length; j++) {
          if (j === moveIdx) continue;
          const o = candSlots[j];
          const ob = bboxForPlacedSymbol(o.x, o.y, o.rotation, params.geomByRef?.get(o.ref));
          if (boxesOverlap(box, ob, 25)) return false;
        }
        return true;
      };

      const maxMoves = 6;
      for (let step = 0; step < maxMoves; step++) {
        const worst = bestJudge.top_k_worst.find((w) => w.defect_score >= 0.45);
        if (!worst) break;
        const moveIdx = bestSlots.findIndex((s) => s.ref.toUpperCase() === worst.ref.toUpperCase());
        if (moveIdx < 0) break;

        const orig = bestSlots[moveIdx];
        const nudges: Array<{ dx: number; dy: number }> =
          worst.primary_defect === 'signal_backflow'
            ? [
                { dx: 60, dy: 0 },
                { dx: -60, dy: 0 },
              ]
            : [
                { dx: 0, dy: -40 },
                { dx: 0, dy: 40 },
                { dx: 40, dy: 0 },
                { dx: -40, dy: 0 },
              ];

        let improved = false;
        for (const { dx, dy } of nudges) {
          const candSlots = bestSlots.map((s, idx) =>
            idx === moveIdx ? { ...s, x: Math.round((orig.x + dx) / 10) * 10, y: Math.round((orig.y + dy) / 10) * 10 } : s,
          );
          if (!isCollisionFree(candSlots, moveIdx)) continue;
          const vPage = buildVirtualJudgePageInput(candSlots, built, params.geomByRef, bestGuide);
          const candJudge = await runDraftJudgeAdvisor(vPage, { topK: 5, registry: params.registry });
          if (candJudge && candJudge.readability_score > bestJudge.readability_score + 0.02) {
            bestJudge = candJudge;
            bestSlots = candSlots;
            refinementsAccepted++;
            improved = true;
            break;
          }
        }
        if (!improved) break;
      }
    }
  }

  const microBlocks = splitIntoMicroBlocks(prior, bestSlots, params.maxMicroBlockSize ?? 8, params.nets);
  const residualAlerts = bestJudge ? translateDraftJudgeAlerts(bestJudge, undefined, 0.62) : [];

  return {
    model: bestJudge ? 'Draft+Draft-Judge' : 'Draft',
    version: prior.version,
    provider: prior.provider,
    latency_ms: Math.max(prior.latency_ms, Date.now() - t0),
    micro_blocks: microBlocks,
    suggested_slots: bestSlots,
    wiring_guide: bestGuide,
    ...(bestJudge
      ? {
          virtual_judge: {
            readability_score: bestJudge.readability_score,
            readability_index: bestJudge.readability_index,
            candidates_evaluated: candidatesEvaluated,
            selected_variant: bestVariant,
            refinements_accepted: refinementsAccepted,
            residual_alerts: residualAlerts,
          },
        }
      : {}),
    prior,
  };
}

// ---------------------------------------------------------------------------
