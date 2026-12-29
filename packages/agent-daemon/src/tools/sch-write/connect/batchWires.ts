import {
  type BBox,
  dirVectorFromRotation,
  expandBBox,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  roundHalf,
  routeOrthogonalWire,
  segmentIntersectsRect,
  segmentsFormUnintendedJunction,
} from '../../edaGeometry.js';
import { classifyPowerOrGroundNet } from '../../schNetClassifier.js';
import { extractRawWireSegments, parseCoordEndpoint } from '../geometryAndDevices.js';
import { buildBatchWireNetGroups, normalizeManualWireChains } from '../wireNormalize.js';
import {
  arePointsConnectedByDrawnWires,
  collectConnectedWireIndices,
  type ConnectCtx,
  resolveEndpoint,
  resolveFlagEndpoints,
} from './context.js';
import { createWireSeg } from './primitives.js';

const INTERMEDIATE_LOCAL_RAIL_SUFFIX_RE =
  /(?:_IN|_RAW|_PRE|_FILT|_PROT|_UNREG|_SW|_LX|_BOOT|_BST|_MID|_STAGE\d*|_FUSED|_UNFUSED)$/i;

// Sync same-batch bare `flags.at` coordinates whenever `normalizeManualWireChains` snapped
// a matching bare wire endpoint or bus axis to the 10-grid (eliminates 5-grid wire/flag disconnects!).
export function remapBatchBareFlagCoord(
  ctx: ConnectCtx,
  rawPt: Point2D,
  net?: string,
): { x: number; y: number; changed: boolean } {
  const chainNorm = ctx.chainNorm;
  if (!chainNorm) {
    return { x: roundHalf(rawPt.x), y: roundHalf(rawPt.y), changed: false };
  }
  const key = `${roundHalf(rawPt.x)},${roundHalf(rawPt.y)}`;
  const direct = chainNorm.remappedCoords.get(key);
  if (direct) {
    return { x: direct.x, y: direct.y, changed: true };
  }
  let x = roundHalf(rawPt.x);
  let y = roundHalf(rawPt.y);
  let changed = false;
  const netUp = net?.trim().toUpperCase() ?? '';
  for (const seg of chainNorm.snappedSegments) {
    if (seg.net && netUp && seg.net.trim().toUpperCase() !== netUp) continue;
    if (seg.axis === 'x') {
      if (Math.abs(x - seg.oldVal) <= 0.5 && y >= seg.spanMin - 0.5 && y <= seg.spanMax + 0.5) {
        x = seg.newVal;
        changed = true;
      }
    } else {
      if (Math.abs(y - seg.oldVal) <= 0.5 && x >= seg.spanMin - 0.5 && x <= seg.spanMax + 0.5) {
        y = seg.newVal;
        changed = true;
      }
    }
  }
  return { x, y, changed };
}

export async function runBatchWiresStage(ctx: ConnectCtx): Promise<void> {
  const { wires, flags, ports, obstacles, allPinPoints, pinLegs, pinLegEntries, pinByCoordKey, drawnWires } = ctx;

  // Pre-normalize hand-split `"x,y"` coordinate wire chains (10-grid snap + hairpin corner pullback)
  const anchoredFlagPortCoords: Point2D[] = [];
  for (const fl of flags) {
    for (const ps of [fl.pin, ...(fl.pins ?? [])]) {
      if (!ps) continue;
      const cp = parseCoordEndpoint(ps);
      if (cp) anchoredFlagPortCoords.push({ x: cp.x, y: cp.y });
    }
  }
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const cp = parseCoordEndpoint(ps);
      if (cp) anchoredFlagPortCoords.push({ x: cp.x, y: cp.y });
    }
  }
  const chainNorm = normalizeManualWireChains(wires, {
    resolveEndpoint: (spec) => resolveEndpoint(ctx, spec),
    anchoredPoints: anchoredFlagPortCoords,
    bodyObstacles: obstacles.map((o) => o.bodyBBox),
    forbiddenPins: allPinPoints,
    existingWires: drawnWires,
  });
  ctx.chainNorm = chainNorm;
  if (chainNorm.corrections.length > 0) {
    ctx.styleCorrections.push(...chainNorm.corrections);
  }

  // Order-independent Batch Union-Find across existing canvas wires + all incoming wires + flag/port anchors
  const batchAnchors: Array<{ pt: Point2D; net?: string }> = [];
  for (const fl of flags) {
    if (fl.at?.trim()) {
      const cp = parseCoordEndpoint(fl.at.trim());
      if (cp) {
        const synced = remapBatchBareFlagCoord(ctx, cp, fl.net);
        batchAnchors.push({ pt: { x: synced.x, y: synced.y }, net: fl.net });
      }
    }
    for (const ps of [fl.pin, ...(fl.pins ?? [])]) {
      if (!ps) continue;
      for (const ep of resolveFlagEndpoints(ctx, ps)) {
        batchAnchors.push({ pt: { x: ep.x, y: ep.y }, net: fl.net });
      }
    }
  }
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const ep = resolveEndpoint(ctx, ps);
      if (ep) batchAnchors.push({ pt: { x: ep.x, y: ep.y }, net: po.net });
    }
  }
  const resolvedBatchForUf = chainNorm.wires.map((w) => ({
    fromEp: resolveEndpoint(ctx, w.from),
    toEp: resolveEndpoint(ctx, w.to),
    fromIsBareCoord: Boolean(parseCoordEndpoint(w.from)),
    toIsBareCoord: Boolean(parseCoordEndpoint(w.to)),
    net: w.net,
  }));
  const batchNetGroups = buildBatchWireNetGroups(drawnWires, resolvedBatchForUf, batchAnchors);
  for (let wi = 0; wi < resolvedBatchForUf.length; wi++) {
    const item = resolvedBatchForUf[wi];
    if (item.fromEp && item.toEp && Math.abs(item.fromEp.y - item.toEp.y) <= 0.5 && Math.abs(item.fromEp.x - item.toEp.x) > 0.5) {
      ctx.batchGroupHasHoriz.add(batchNetGroups.batchGroup[wi]);
    }
  }
  for (let i = 0; i < batchNetGroups.existingGroup.length; i++) {
    drawnWires[i].groupId = batchNetGroups.existingGroup[i];
    if (!drawnWires[i].net) {
      const gn = batchNetGroups.groupNet.get(batchNetGroups.existingGroup[i]);
      if (gn) drawnWires[i].net = gn;
    }
  }

  // Track which batch physical islands already receive a matching NetPort in this call (or on canvas)
  // so we don't paint a duplicate wire text label right next to an identical NetPort (e.g. STG11_OUT)!
  const portedBatchGroupNets = new Set<string>();
  const portEndpointsByNet = new Map<string, Point2D[]>();
  const addPortPt = (netRaw: string | undefined, pt: Point2D) => {
    const nu = netRaw?.trim().toUpperCase();
    if (!nu || classifyPowerOrGroundNet(nu)) return;
    const arr = portEndpointsByNet.get(nu) ?? [];
    arr.push(pt);
    portEndpointsByNet.set(nu, arr);
  };
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const ep = resolveEndpoint(ctx, ps);
      if (ep) addPortPt(po.net, ep);
    }
  }
  for (const fb of ctx.usedFlagBoxes) {
    if (!fb.anchor) continue;
    const pv = ctx.allPortVisuals.find((p) => p.id && p.id === fb.id);
    if (pv?.net) addPortPt(pv.net, fb.anchor);
  }
  if (portEndpointsByNet.size > 0) {
    for (let wi = 0; wi < resolvedBatchForUf.length; wi++) {
      const gid = batchNetGroups.batchGroup[wi];
      const item = resolvedBatchForUf[wi];
      const candNets = [item.net?.trim().toUpperCase(), batchNetGroups.groupNet.get(gid)].filter(
        (n): n is string => Boolean(n),
      );
      for (const nu of candNets) {
        const pts = portEndpointsByNet.get(nu);
        if (!pts) continue;
        if (
          pts.some(
            (pt) =>
              (item.fromEp && Math.abs(pt.x - item.fromEp.x) <= 0.5 && Math.abs(pt.y - item.fromEp.y) <= 0.5) ||
              (item.toEp && Math.abs(pt.x - item.toEp.x) <= 0.5 && Math.abs(pt.y - item.toEp.y) <= 0.5),
          )
        ) {
          portedBatchGroupNets.add(`${gid}:${nu}`);
        }
      }
    }
  }

  for (let wi = 0; wi < chainNorm.wires.length; wi++) {
    const w = chainNorm.wires[wi];
    const p1 = resolveEndpoint(ctx, w.from);
    const p2 = resolveEndpoint(ctx, w.to);
    if (!p1) {
      ctx.errors.push(`wire ${w.from} -> ${w.to}: 未找到起点 "${w.from}"`);
      continue;
    }
    if (!p2) {
      ctx.errors.push(`wire ${w.from} -> ${w.to}: 未找到终点 "${w.to}"`);
      continue;
    }
    const myGroupId = batchNetGroups.batchGroup[wi];
    const ufNetUp = batchNetGroups.groupNet.get(myGroupId);

    // Standard guardrail: do NOT attach blue NET text labels onto global power/GND wires (clutters pins; use Power/GND flags!)
    // Exception: preserve explicit wire labels on local intermediate power nodes (e.g. VBUS_IN before a fuse,
    // VIN_RAW before filtering) when no matching VCC flag exists for that net on the page.
    // Also omit redundant wire text labels when an identical NetPort is already attached to this exact physical island!
    const rawWireNet = w.net?.trim() || undefined;
    let wireNetLabel = rawWireNet;
    if (wireNetLabel) {
      const netUp = wireNetLabel.toUpperCase();
      const railKind = classifyPowerOrGroundNet(wireNetLabel);
      if (railKind) {
        const isLocalIntermediatePower =
          railKind === 'VCC' &&
          INTERMEDIATE_LOCAL_RAIL_SUFFIX_RE.test(netUp) &&
          !ctx.flaggedPowerNetsUpper.has(netUp);
        if (!isLocalIntermediatePower) {
          ctx.styleCorrections.push(
            `规范纠偏: 导线 (${w.from}->${w.to}) 上的电源/地网络 '${wireNetLabel}' 已省略普通导线网络标签（避免压字）；电源与地请统一用 flags 挂标准 ${railKind} 符号。`,
          );
          wireNetLabel = undefined;
        }
      } else if (portedBatchGroupNets.has(`${myGroupId}:${netUp}`)) {
        ctx.styleCorrections.push(
          `去重优化: 网络 '${wireNetLabel}' 已在本物理连通组挂接同名网络端口 (NetPort)，已省略导线重复网名标签避免叠字。`,
        );
        wireNetLabel = undefined;
      }
    }

    // Anti-redundant U-loop guard: ONLY skip when BOTH endpoints are real component pins already
    // physically connected by existing wires (never skip explicit coordinate corridor segments!).
    if (
      !wireNetLabel &&
      w.style !== 'direct' &&
      p1.hasPinDirection &&
      p2.hasPinDirection &&
      arePointsConnectedByDrawnWires(ctx, p1, p2)
    ) {
      ctx.styleCorrections.push(
        `防自环跳过: ${w.from} 与 ${w.to} 已存在物理连通导线，已跳过重复拉线以避免产生冗余 U 形并联环。`,
      );
      continue;
    }

    // Pad unrelated component body obstacles (+9, just under 1 grid cell) AND include placed netflag/netport bboxes
    // so new wires never graze an unrelated component's red outline or slice through Power/GND flags / NetPorts!
    const bodyObstacles: BBox[] = obstacles.map((obs) => {
      const padded = expandBBox(obs.bodyBBox, 9);
      const containsEp =
        (p1.x >= padded.minX && p1.x <= padded.maxX && p1.y >= padded.minY && p1.y <= padded.maxY) ||
        (p2.x >= padded.minX && p2.x <= padded.maxX && p2.y >= padded.minY && p2.y <= padded.maxY);
      return containsEp ? obs.bodyBBox : padded;
    });
    for (const fb of ctx.usedFlagBoxes) {
      const box = fb.box;
      const touchesEp =
        (p1.x >= box.minX - 1 && p1.x <= box.maxX + 1 && p1.y >= box.minY - 1 && p1.y <= box.maxY + 1) ||
        (p2.x >= box.minX - 1 && p2.x <= box.maxX + 1 && p2.y >= box.minY - 1 && p2.y <= box.maxY + 1);
      if (!touchesEp) {
        bodyObstacles.push(box);
      }
    }

    // Order-independent same-net set: combines live endpoint connectivity + Batch Union-Find group!
    // Never treats same-batch T-junctioned stubs (e.g. J1.1..4 drawn before vertical bus) as foreign obstacles!
    bodyObstacles.push(...pinLegs);
    const wireNetUp = rawWireNet?.toUpperCase() || ufNetUp;
    const p1SameNet = collectConnectedWireIndices(ctx, p1);
    const p2SameNet = collectConnectedWireIndices(ctx, p2);
    const sameNetAll = new Set<number>([...p1SameNet, ...p2SameNet]);
    const endpointNets = new Set(
      [wireNetUp, ...Array.from(sameNetAll, (i) => drawnWires[i].net)].filter(
        (n): n is string => !!n && !n.startsWith('$'),
      ),
    );
    if (endpointNets.size > 1) {
      ctx.errors.push(`wire ${w.from} -> ${w.to}: 端点已属于不同网络 ${[...endpointNets].join(' / ')}，拒绝短接。`);
      continue;
    }
    for (let i = 0; i < drawnWires.length; i++) {
      if (drawnWires[i].groupId === myGroupId || (wireNetUp && drawnWires[i].net === wireNetUp)) sameNetAll.add(i);
    }

    const avoidWires: Array<[Point2D, Point2D]> = [];
    for (let i = 0; i < drawnWires.length; i++) {
      if (sameNetAll.has(i)) continue;
      avoidWires.push([drawnWires[i].a, drawnWires[i].b]);
    }

    // Honest geometry boundary:
    // 1. Explicit pure-coordinate orthogonal segments (`x1,y1 -> x2,y2`) are ALWAYS drawn as exact direct
    //    segments (never silently detoured 10 mil sideways by A* to break intentional T-junctions!).
    // 2. Parallel same-direction pins aligned perpendicular to their axis (e.g. vertical shunt caps C8.1 -> C9.1
    //    both pointing up 90° on the same horizontal rail y=705) automatically use `style: 'direct'` when
    //    body/pin/wire-clear — BOTH for explicit `direct` and default `nets` (`style === undefined`) —
    //    so parallel decoupling caps NEVER get mangled into upward U-arch detours!
    // 3. Diagonal or body-backtracking `direct` wires off a pin still downgrade safely to orthogonal routing.
    let effectiveStyle: 'L_HV' | 'L_VH' | 'direct' | undefined = w.style;
    const isFromBareCoord = Boolean(parseCoordEndpoint(w.from));
    const isToBareCoord = Boolean(parseCoordEndpoint(w.to));
    const rawSpan = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const rawCollinear = Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01;
    const p2OnlyTrunks = Array.from(p2SameNet).filter((i) => !p1SameNet.has(i));
    const p1OnlyTrunks = Array.from(p1SameNet).filter((i) => !p2SameNet.has(i));
    const hasNonCollinearExistingTrunk =
      rawCollinear &&
      (p1OnlyTrunks.length > 0 || p2OnlyTrunks.length > 0) &&
      (() => {
        const railIsHoriz = Math.abs(p1.y - p2.y) < 0.01;
        return [...p1OnlyTrunks, ...p2OnlyTrunks].some((i) => {
          const dw = drawnWires[i];
          return railIsHoriz
            ? Math.abs(dw.a.y - p1.y) > 0.5 || Math.abs(dw.b.y - p1.y) > 0.5
            : Math.abs(dw.a.x - p1.x) > 0.5 || Math.abs(dw.b.x - p1.x) > 0.5;
        });
      })();
    const isParallelAlignedPinRail = (() => {
      if (!(rawSpan > 0.01 && rawCollinear && p1.hasPinDirection && p2.hasPinDirection)) return false;
      const p1Rot = normalizeRotation90(p1.rotation);
      const p2Rot = normalizeRotation90(p2.rotation);
      if (p1Rot !== p2Rot) return false;
      // Only exempt horizontal rails between parallel vertical pins (e.g. shunt caps 90°/270°);
      // stacked same-side horizontal pins (0°/180°) must still lead outward via 顺向出线保护.
      const horizBetweenVertPins = Math.abs(p1.y - p2.y) < 0.01 && (p1Rot === 90 || p1Rot === 270);
      if (!horizBetweenVertPins) return false;
      if (
        obstacles.some((o) => {
          const ownsEnd =
            pinByCoordKey.get(`${p1.x},${p1.y}`)?.primitiveId === o.primitiveId ||
            pinByCoordKey.get(`${p2.x},${p2.y}`)?.primitiveId === o.primitiveId;
          return !ownsEnd && segmentIntersectsRect(p1, p2, o.bodyBBox);
        })
      ) {
        return false;
      }
      if (
        allPinPoints.some(
          (fp) =>
            (Math.abs(fp.x - p1.x) > 0.5 || Math.abs(fp.y - p1.y) > 0.5) &&
            (Math.abs(fp.x - p2.x) > 0.5 || Math.abs(fp.y - p2.y) > 0.5) &&
            pointOnSegment(fp, p1, p2, 0.5),
        )
      ) {
        return false;
      }
      if (avoidWires.some(([wa, wb]) => segmentsFormUnintendedJunction(p1, p2, wa, wb, 0.5))) {
        return false;
      }
      if (
        pinLegEntries.some((entry) => {
          const isEndTip =
            (Math.abs(entry.tip.x - p1.x) <= 0.5 && Math.abs(entry.tip.y - p1.y) <= 0.5) ||
            (Math.abs(entry.tip.x - p2.x) <= 0.5 && Math.abs(entry.tip.y - p2.y) <= 0.5);
          return !isEndTip && segmentIntersectsRect(p1, p2, entry.box);
        })
      ) {
        return false;
      }
      return true;
    })();
    if (isFromBareCoord && isToBareCoord && rawCollinear && rawSpan > 0.01) {
      effectiveStyle = 'direct';
    } else if (
      isParallelAlignedPinRail &&
      (effectiveStyle === 'direct' || (effectiveStyle === undefined && !hasNonCollinearExistingTrunk))
    ) {
      effectiveStyle = 'direct';
    } else if (effectiveStyle === 'direct' && rawSpan > 0.01 && (p1.hasPinDirection || p2.hasPinDirection)) {
      const d1Raw = p1.hasPinDirection
        ? (p2.x - p1.x) * dirVectorFromRotation(p1.rotation).dx +
          (p2.y - p1.y) * dirVectorFromRotation(p1.rotation).dy
        : 1;
      const d2Raw = p2.hasPinDirection
        ? (p1.x - p2.x) * dirVectorFromRotation(p2.rotation).dx +
          (p1.y - p2.y) * dirVectorFromRotation(p2.rotation).dy
        : 1;
      if (!rawCollinear || d1Raw < -0.01 || d2Raw < -0.01 || (d1Raw <= 0.01 && d2Raw <= 0.01)) {
        effectiveStyle = undefined;
        ctx.styleCorrections.push(
          `顺向出线保护: ${w.from} -> ${w.to} 的 style='direct' 会向器件本体回折或斜连，已自动改为正交路由（日常请留空 style 由引擎自动避障）。`,
        );
      }
    }

    // Choose routing direction to tap existing trunk cleanly:
    // - If p2 already sits on a trunk (e.g. J1.B4A9 -> D1.1 where J1.A4B9 -> D1.1 is already drawn), route p1 -> p2's trunk!
    // - Else if p1 already sits on a trunk and p2 is a fresh leaf (e.g. R1.1 -> D2.1 after J1.A5 -> R1.1), route p2 -> p1's trunk!
    let routeStart = p1;
    let routeEnd = p2;
    let targetTrunkSegments: Array<[Point2D, Point2D]> = [];
    let bareTrunkTipEnd: Point2D | null = null;
    if (effectiveStyle !== 'direct' && effectiveStyle !== 'L_HV' && effectiveStyle !== 'L_VH') {
      if (p2OnlyTrunks.length > 0) {
        targetTrunkSegments = p2OnlyTrunks.map((i) => [drawnWires[i].a, drawnWires[i].b]);
        if (isToBareCoord) bareTrunkTipEnd = { x: p2.x, y: p2.y };
      } else if (p1OnlyTrunks.length > 0) {
        routeStart = p2;
        routeEnd = p1;
        targetTrunkSegments = p1OnlyTrunks.map((i) => [drawnWires[i].a, drawnWires[i].b]);
        if (isFromBareCoord) bareTrunkTipEnd = { x: p1.x, y: p1.y };
      }
    }

    try {
      const labelWidthHint =
        w.show_label === true && wireNetLabel
          ? Math.max(40, Math.min(90, wireNetLabel.length * 5.5))
          : 0;
      const pinExitGuards = ctx.allPinExitGates
        .filter(
          (g) =>
            (Math.abs(g.pinX - p1.x) > 0.5 || Math.abs(g.pinY - p1.y) > 0.5) &&
            (Math.abs(g.pinX - p2.x) > 0.5 || Math.abs(g.pinY - p2.y) > 0.5),
        )
        .map((g) => ({ x: g.x, y: g.y, axis: g.axis }));

      const line = routeOrthogonalWire(routeStart, routeEnd, {
        style: effectiveStyle,
        bodyObstacles,
        forbiddenPins: allPinPoints,
        forbiddenPinExits: pinExitGuards,
        avoidWireSegments: avoidWires,
        targetTrunkSegments,
        softPenaltyBoxes: ctx.textSoftBoxes,
        preferHorizontalForLabelWidth: labelWidthHint,
      });

      // Instant 0ms local physical short check (catches Pass-2 fallback OR manual `style:'direct'` collinear/T-junction shorts immediately!)
      const newSegs = extractRawWireSegments(line);
      let detectedShortHint: string | null = null;
      for (const [sa, sb] of newSegs) {
        for (const [wa, wb] of avoidWires) {
          if (segmentsFormUnintendedJunction(sa, sb, wa, wb, 0.5)) {
            detectedShortHint = `与异网既有导线 (${wa.x},${wa.y})-(${wb.x},${wb.y}) 共线重叠或误 T 接`;
            break;
          }
        }
        if (detectedShortHint) break;
        for (const fp of allPinPoints) {
          if (
            (Math.abs(fp.x - p1.x) <= 0.5 && Math.abs(fp.y - p1.y) <= 0.5) ||
            (Math.abs(fp.x - p2.x) <= 0.5 && Math.abs(fp.y - p2.y) <= 0.5)
          ) {
            continue;
          }
          if (pointOnSegment(fp, sa, sb, 0.5)) {
            detectedShortHint = `擦碰无关引脚 (${fp.x},${fp.y})`;
            break;
          }
        }
        if (detectedShortHint) break;
      }

      if (detectedShortHint) throw Error(`短路拦截: ${detectedShortHint}，已拒绝落线。`);
      if (
        newSegs.some(
          ([a, b]) =>
            pinLegs.some((box) => segmentIntersectsRect(a, b, box)) ||
            obstacles.some((o) => segmentIntersectsRect(a, b, o.bodyBBox)),
        )
      ) {
        throw Error('无安全通道，路径穿过引脚腿或器件本体，已拒绝落线。');
      }
      const first = newSegs[0]?.[0];
      const last = newSegs.at(-1)?.[1];
      if (
        !first ||
        Math.hypot(first.x - routeStart.x, first.y - routeStart.y) > 0.5 ||
        !last ||
        !(
          Math.hypot(last.x - routeEnd.x, last.y - routeEnd.y) <= 0.5 ||
          targetTrunkSegments.some(([a, b]) => pointOnSegment(last, a, b))
        )
      ) {
        throw Error('路径未到达终点或其物理干线，已拒绝落线。');
      }

      // Track if `targetTrunkSegments` tapped early before a bare-coord trunk tip (e.g. U2.2 tapping at x=1130 instead of x=1150)
      if (bareTrunkTipEnd && newSegs.length > 0) {
        const lastPt = newSegs[newSegs.length - 1][1];
        const touchesOrigTip = newSegs.some(
          ([sa, sb]) =>
            (Math.abs(sa.x - bareTrunkTipEnd!.x) <= 0.5 && Math.abs(sa.y - bareTrunkTipEnd!.y) <= 0.5) ||
            (Math.abs(sb.x - bareTrunkTipEnd!.x) <= 0.5 && Math.abs(sb.y - bareTrunkTipEnd!.y) <= 0.5),
        );
        if (!touchesOrigTip) {
          ctx.earlyTruncatedTrunkTips.push({ origTip: bareTrunkTipEnd, tapPt: lastPt });
        }
      }

      const wireOwnerComps = new Set<string>();
      const c1 = pinByCoordKey.get(`${p1.x},${p1.y}`)?.primitiveId;
      const c2 = pinByCoordKey.get(`${p2.x},${p2.y}`)?.primitiveId;
      if (c1) wireOwnerComps.add(c1);
      if (c2) wireOwnerComps.add(c2);

      await createWireSeg(ctx, line, wireNetLabel, rawWireNet || ufNetUp, myGroupId, wireOwnerComps, w.show_label);
    } catch (err) {
      ctx.errors.push(`wire ${w.from} -> ${w.to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
