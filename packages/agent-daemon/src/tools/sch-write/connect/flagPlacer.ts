import {
  dirVectorFromRotation,
  normalizeRotation90,
  type Point2D,
  roundHalf,
  type RouteEndpoint,
  SCHEMATIC_GRID,
} from '../../edaGeometry.js';
import { classifySchNetCanonical } from '../../schNetClassifier.js';
import { analyzeHorizontalPinCrowding, snapGrid } from '../geometryAndDevices.js';
import { estimateFlagBBox, flagRotationAlongWire, segIntersectsBox } from '../wireNormalize.js';
import {
  arePointsConnectedByDrawnWires,
  checkSymbolNet,
  collectConnectedWireIndices,
  type ConnectCtx,
  deduplicateExistingPinFlags,
  isPointInsideSheet,
} from './context.js';
import {
  findOwnInlineWireHit,
  hasFlagCollision,
  hasHardAnchorShort,
  inferOpenWireTipDirection,
  segmentClearForStub,
  segmentCrossesForeignWire,
  segmentCutsUsedFlagOrPort,
  tryTBranchFlagOffWire,
} from './geometryGuards.js';
import { createFlagAt, createWireSeg, resolveAlignedFlagRot } from './primitives.js';
import { localGroups, trySharedBus } from './sharedBus.js';

// Helper: place single-pin flag strictly aligned ALONG final wire direction, with explicit/auto L-bend, sheet bounds, and short-proof avoidance
export async function placeSinglePinFlag(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  net: string,
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
  stubOpt?: number,
  rotOpt?: number,
  sourceLabel?: string,
  bendYOpt?: number,
  lockOrientation = false,
  forcedDir?: 0 | 90 | 180 | 270,
  onWireAxis?: 'H' | 'V',
): Promise<void> {
  const effectiveDir = !ep.hasPinDirection && forcedDir !== undefined ? forcedDir : ep.rotation;
  const vec = dirVectorFromRotation(effectiveDir);
  let stubLen =
    typeof stubOpt === 'number' && Number.isFinite(stubOpt)
      ? stubOpt <= 0
        ? 0
        : Math.max(5, snapGrid(stubOpt, 5))
      : kind === 'NET'
        ? 50
        : !ep.hasPinDirection
          ? 0
          : 20;

  // Explicit coordinate anchor (`at: "x,y"` / `on_wire`) with optional forced orientation:
  // place cleanly at the requested coordinate (or short stub along `forcedDir`) without flying away!
  // Guardrail for `on_wire` on a VERTICAL wire with an upright/downward flag (`anchorDir=90|270`) and no explicit `stub=0`:
  // route a crisp side L-branch (`±20` horizontal + `±20` vertical) so the vertical wire NEVER pierces straight through the flag T-bar!
  if (!ep.hasPinDirection && kind !== 'NET') {
    const anchorDir =
      forcedDir !== undefined
        ? forcedDir
        : stubLen === 0
          ? (inferOpenWireTipDirection(ctx, ep, net) ?? (kind === 'VCC' ? 90 : 270))
          : effectiveDir;
    const anchorRot =
      lockOrientation && forcedDir !== undefined
        ? flagRotationAlongWire(kind, forcedDir)
        : resolveAlignedFlagRot(ctx, kind, anchorDir, rotOpt, true, sourceLabel, net, lockOrientation);

    if (onWireAxis === 'V' && (anchorDir === 90 || anchorDir === 270) && stubOpt === undefined) {
      const vSign = anchorDir === 90 ? 1 : -1;
      for (const hStep of [30, -30, 40, -40, 20, -20, 50, -50]) {
        const corner: Point2D = { x: roundHalf(ep.x + hStep), y: ep.y };
        for (const vStep of [20, 30, 40]) {
          const tip: Point2D = { x: corner.x, y: roundHalf(ep.y + vSign * vStep) };
          if (!isPointInsideSheet(ctx, corner.x, corner.y) || !isPointInsideSheet(ctx, tip.x, tip.y)) continue;
          if (
            segmentClearForStub(ctx, [ep], ep, corner, net) &&
            segmentClearForStub(ctx, [ep, corner], corner, tip, net) &&
            !hasFlagCollision(ctx, [ep, corner], kind, tip.x, tip.y, anchorRot, net)
          ) {
            await createWireSeg(
              ctx,
              [
                [ep.x, ep.y, corner.x, corner.y],
                [corner.x, corner.y, tip.x, tip.y],
              ],
              undefined,
              net,
            );
            await createFlagAt(ctx, kind, net, tip.x, tip.y, anchorRot, sourceLabel, anchorDir === 90);
            return;
          }
        }
      }
    }

    const anchorVec = dirVectorFromRotation(anchorDir);
    const tx = roundHalf(ep.x + anchorVec.dx * stubLen);
    const ty = roundHalf(ep.y + anchorVec.dy * stubLen);
    if (stubLen > 0) {
      if (!segmentClearForStub(ctx, ep, ep, { x: tx, y: ty }, net) || hasHardAnchorShort(ctx, [ep], tx, ty, net)) {
        throw Error(`坐标锚点 (${ep.x},${ep.y}) 沿方向 ${anchorDir}° 引出 stub=${stubLen} 受阻，已拒绝落线。`);
      }
      await createWireSeg(ctx, [ep.x, ep.y, tx, ty], undefined, net);
    }
    await createFlagAt(ctx, kind, net, tx, ty, anchorRot, sourceLabel, anchorDir === 90);
    return;
  }

  // Explicit `orientation: "up" | "down"` on a horizontal pin without explicit `bend_y`:
  // synthesize a clean vertical L-bend in that requested direction so VCC points strictly UP / GND points strictly DOWN!
  if (
    lockOrientation &&
    forcedDir !== undefined &&
    (forcedDir === 90 || forcedDir === 270) &&
    vec.dx !== 0 &&
    bendYOpt === undefined &&
    kind !== 'NET'
  ) {
    bendYOpt = forcedDir === 90 ? 30 : -30;
  }

  if (kind === 'NET') {
    // Collision-safe stub length for NET-label fallback so a 50-unit vertical wire NEVER
    // punches straight into a neighboring component pin below/above (preventing T3 DAC_AGND-style shorts)!
    const netStubCandidates = Array.from(
      new Set([stubLen, 30, 20, 10].filter((s) => s > 0 && s <= stubLen)),
    );
    let safeStub: number | undefined;
    for (const cand of netStubCandidates) {
      const cx = roundHalf(ep.x + vec.dx * cand);
      const cy = roundHalf(ep.y + vec.dy * cand);
      if (segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net)) {
        safeStub = cand;
        break;
      }
    }
    if (safeStub === undefined) throw Error('网络标签无安全引出通道，已拒绝落线。');
    const sx = roundHalf(ep.x + vec.dx * safeStub);
    const sy = roundHalf(ep.y + vec.dy * safeStub);
    await createWireSeg(ctx, [ep.x, ep.y, sx, sy], net, net);
    return;
  }

  // Replace any pre-existing duplicate same-net flag sitting along this pin's outward ray (prevents double GND / double VBUS!)
  await deduplicateExistingPinFlags(ctx, ep, net, sourceLabel);

  // Helper: try clean vertical L-bend avoidance for squeezed horizontal pins or near-border pins.
  // Keeps Power strictly upright (UP, rot=0°), middle/bottom Ground upright (DOWN, rot=0°) outside adjacent ports,
  // and lets top-boundary GND (e.g. U302.8 STB, J402.1, USB-C top GND) escape cleanly upward (rot=180°) with zero crossings!
  const tryAutoLBend = async (
    customBendCandidates?: number[],
    preferredCornerStubs?: number[],
    allowTopGndEscape = false,
    allowLooseFallback = true,
  ): Promise<boolean> => {
    if (vec.dx === 0 || !ep.hasPinDirection) return false;
    const wantUp = lockOrientation && forcedDir !== undefined ? forcedDir === 90 : kind === 'VCC';
    const baseBends =
      customBendCandidates && customBendCandidates.length > 0
        ? customBendCandidates.filter((d) => Math.abs(d) <= 80)
        : wantUp
          ? [20, 30, 40, 50, 70, 80]
          : [-20, -30, -40, -50, -70, -80];
    const uprightBends = wantUp
      ? baseBends.filter((d) => d > 0)
      : baseBends.filter((d) => d < 0);
    const effectiveUpright =
      uprightBends.length > 0
        ? uprightBends
        : wantUp
          ? [20, 30, 40, 50, 70, 80]
          : [-20, -30, -40, -50, -70, -80];
    const baseStubs =
      preferredCornerStubs && preferredCornerStubs.length > 0
        ? preferredCornerStubs.filter((s) => s <= 80)
        : [20, 30, 40, 50, 10];
    // Prefer cornerStubs <= 80 units so crowded pins stay compact; keep extended stubs
    // [100..200] solely as a zero-box-cut pass before Pass 4 relaxes forbidBoxCut.
    const cornerStubs = Array.from(
      new Set([...baseStubs, 20, 30, 40, 50, 10, 60, 70, 80]),
    );
    const extendedCornerStubs = [100, 120, 140, 160, 180, 200];

    const pinMetaLocal = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
    const sideKeyLocal = pinMetaLocal ? `${pinMetaLocal.primitiveId}:${normalizeRotation90(ep.rotation)}` : '';
    const sidePinsLocal = sideKeyLocal ? (ctx.pinsByCompSide.get(sideKeyLocal) ?? []) : [];
    const isDenseMultiPinSide = sidePinsLocal.length >= 10;

    const attempt = async (
      bends: number[],
      forbidForeignCross: boolean,
      forbidBoxCut: boolean,
      checkCompText = true,
      stubs: number[] = cornerStubs,
    ): Promise<boolean> => {
      for (const cornerStub of stubs) {
        const cornerX = roundHalf(ep.x + vec.dx * cornerStub);
        if (!isPointInsideSheet(ctx, cornerX, ep.y)) continue;
        const cornerPt: Point2D = { x: cornerX, y: ep.y };
        if (!segmentClearForStub(ctx, ep, ep, cornerPt, net)) continue;
        if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, ep, cornerPt)) continue;
        if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], ep, cornerPt, net)) continue;
        for (const dy of bends) {
          const tipY = roundHalf(ep.y + dy);
          const tipPt: Point2D = { x: cornerX, y: tipY };
          if (!isPointInsideSheet(ctx, cornerX, tipY)) continue;
          const vOk = segmentClearForStub(ctx, ep, cornerPt, tipPt, net);
          if (!vOk) continue;
          if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, cornerPt, tipPt)) continue;
          if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], cornerPt, tipPt, net)) continue;

          const bendRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
          if (!hasFlagCollision(ctx, ep, kind, cornerX, tipY, bendRot, net, undefined, checkCompText)) {
            await createWireSeg(
              ctx,
              [
                [ep.x, ep.y, cornerX, ep.y],
                [cornerX, ep.y, cornerX, tipY],
              ],
              undefined,
              net,
            );
            await createFlagAt(ctx, kind, net, cornerX, tipY, bendRot, sourceLabel, (allowTopGndEscape || vec.dx !== 0) && dy > 0);
            return true;
          }
        }
      }
      return false;
    };

    const upBends = allowTopGndEscape && kind !== 'VCC' ? baseBends.filter((d) => d > 0) : [];

    // Pass 1 (top-boundary GND, e.g. U302.8 / J402.1 / USB-C top GND): clean short upward 180° escape into open sky!
    if (upBends.length > 0 && (await attempt(upBends, true, true, true))) return true;

    // Pass 2: Strictly upright (VCC UP / middle-or-bottom GND DOWN), zero foreign-wire crossings, zero label/port cuts!
    if (await attempt(effectiveUpright, true, true, true)) return true;

    // Pass 2b (top-boundary GND): prefer upward escape with a clean X-crossing over drilling DOWN across 4+ lower pins!
    if (upBends.length > 0 && (await attempt(upBends, false, true, true))) return true;

    // Pass 3: Strictly upright, allow clean X-crossing over foreign wire while keeping zero label/port/text cuts
    if (await attempt(effectiveUpright, false, true, true)) return true;

    // Pass 3b (crowded multi-pin sides only): step cleanly outside adjacent NetPort/flag label arrays
    // (e.g. 2x10 header BP_J1_* ports) before relaxing forbidBoxCut in Pass 4 so wires never slice
    // silently through sibling port labels. Uncrowded pins (e.g. 2-pin R1) keep straight-outward fallback.
    if (allowLooseFallback) {
      if (await attempt(effectiveUpright, true, true, true, extendedCornerStubs)) return true;
      if (await attempt(effectiveUpright, false, true, true, extendedCornerStubs)) return true;
    }

    // Pass 3c (dense multi-pin IC sides, e.g. 69-pin PMIC with 10 distinct LDO power pins on one edge):
    // build a clean outer upright staircase (first trying wider mid-side lanes 220..400 with short/medium risers,
    // then full sky/floor-clearing risers above/below the IC edge) with ZERO flag/port/text box cuts,
    // eliminating ugly 90° sideways power flags on crowded IC sides!
    if (isDenseMultiPinSide) {
      const ownerObsLocal = pinMetaLocal
        ? ctx.obstacles.find((o) => o.primitiveId === pinMetaLocal.primitiveId)
        : undefined;
      const sideMaxY = Math.max(
        ownerObsLocal?.bodyBBox.maxY ?? ep.y,
        ...sidePinsLocal.map((p) => p.y),
      );
      const sideMinY = Math.min(
        ownerObsLocal?.bodyBBox.minY ?? ep.y,
        ...sidePinsLocal.map((p) => p.y),
      );
      const sign = wantUp ? 1 : -1;
      const midBends = [100, 120, 140, 160, 180, 200].map((v) => sign * v);
      const wideOuterStubs = [220, 240, 260, 280, 300, 320, 340, 360, 380, 400, 420, 440, 460, 480, 500, 520, 540, 560];
      // 3c-1: Keep compact bends in outer lanes (e.g. lower-side pins like U8.33 VCC_3V0_TOUCH stay tidy!)
      if (await attempt([...effectiveUpright, ...midBends], false, true, true, wideOuterStubs)) return true;
      if (await attempt(midBends, false, true, true, extendedCornerStubs)) return true;

      // 3c-2: Full sky (VCC) / floor (GND) staircase clearing the IC top/bottom edge
      const clearDist = wantUp
        ? Math.max(20, Math.ceil((sideMaxY + 20 - ep.y) / 10) * 10)
        : Math.max(20, Math.ceil((ep.y - (sideMinY - 20)) / 10) * 10);
      const skyBends = Array.from(
        new Set(
          [0, 20, 40, 60, 80, 100, 130, 160, 190, 220, 260, 300]
            .map((off) => sign * (clearDist + off))
            .filter((d) => Math.abs(d) >= 20),
        ),
      );
      const stairStubs = [
        40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 240, 260, 280, 300, 320, 340, 360, 380, 400,
        420, 440, 460, 480, 500, 520, 540, 560,
        30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250, 270, 290, 310, 330, 350, 370, 390,
        410, 430, 450, 470, 490, 510, 530, 550,
      ];
      if (await attempt(skyBends, false, true, true, stairStubs)) return true;
      // 3c-3: Last-resort upright staircase relaxing only component text check (still zero flag/port cuts & upright!)
      if (await attempt([...effectiveUpright, ...midBends, ...skyBends], false, true, false, stairStubs)) {
        return true;
      }
    }

    // Pass 4: Last resort upright (zero hard electrical collisions)
    if (allowLooseFallback && (await attempt(effectiveUpright, false, false, false))) return true;
    if (
      allowLooseFallback &&
      isDenseMultiPinSide &&
      (await attempt(effectiveUpright, false, false, false, extendedCornerStubs))
    ) {
      return true;
    }

    return false;
  };

  // Case 1: Explicit vertical L-bend requested (e.g. bend_y: -50 for U2.2 GND, bend_y: 40 for U2.5 VBUS)
  // Always verify wire clearance & flag collision! If the requested bend crosses a foreign wire or collides
  // with an existing flag/corridor (e.g. top-edge GND bending down across VBUS into R1), auto-flip to the
  // open opposite side (+bend_y) or fallback to tryAutoLBend instead of stacking/shorting!
  if (typeof bendYOpt === 'number' && Number.isFinite(bendYOpt) && Math.abs(bendYOpt) >= 5 && vec.dx !== 0) {
    const snappedBendY = snapGrid(bendYOpt, SCHEMATIC_GRID) || (bendYOpt > 0 ? SCHEMATIC_GRID : -SCHEMATIC_GRID);
    const cornerX = roundHalf(ep.x + vec.dx * Math.max(10, stubLen));
    const cornerPt: Point2D = { x: cornerX, y: ep.y };
    const myNetUpForBend = net.trim().toUpperCase();
    // Detect if [ep -> cornerPt] ALREADY runs along an existing same-net/unlabeled rail wire touching `ep`:
    // if so, we T-branch cleanly off `cornerPt` vertically without duplicating the horizontal rail or misclassifying it as a foreign wire!
    let horizAlreadyOnOwnRail = false;
    if (arePointsConnectedByDrawnWires(ctx, ep, cornerPt)) {
      const compIndices = collectConnectedWireIndices(ctx, ep);
      let hasForeignLabel = false;
      for (const ci of compIndices) {
        const wNet = ctx.drawnWires[ci].net;
        if (wNet && myNetUpForBend && wNet !== myNetUpForBend) {
          hasForeignLabel = true;
          break;
        }
      }
      if (!hasForeignLabel) {
        horizAlreadyOnOwnRail = true;
      }
    }
    const tryExplicitBend = async (dy: number, forbidCrossings: boolean): Promise<boolean> => {
      const tipY = roundHalf(ep.y + dy);
      const bendWireDir = dy > 0 ? 90 : 270;
      const bendRot = resolveAlignedFlagRot(ctx, kind, bendWireDir, rotOpt, true, sourceLabel, net, lockOrientation);
      if (!isPointInsideSheet(ctx, cornerX, ep.y) || !isPointInsideSheet(ctx, cornerX, tipY)) return false;
      const bendEps: Point2D[] = horizAlreadyOnOwnRail ? [ep, cornerPt] : [ep];
      const hOk = horizAlreadyOnOwnRail || segmentClearForStub(ctx, ep, ep, cornerPt, net);
      const vOk = segmentClearForStub(ctx, bendEps, cornerPt, { x: cornerX, y: tipY }, net);
      const fOk = !hasFlagCollision(ctx, bendEps, kind, cornerX, tipY, bendRot, net);
      if (!hOk || !vOk || !fOk) return false;
      if (
        forbidCrossings &&
        ((!horizAlreadyOnOwnRail && segmentCrossesForeignWire(ctx, [ep], ep, cornerPt, net)) ||
          segmentCrossesForeignWire(ctx, bendEps, cornerPt, { x: cornerX, y: tipY }, net))
      ) {
        return false;
      }
      if (horizAlreadyOnOwnRail) {
        await createWireSeg(ctx, [cornerX, ep.y, cornerX, tipY], undefined, net);
      } else {
        await createWireSeg(
          ctx,
          [
            [ep.x, ep.y, cornerX, ep.y],
            [cornerX, ep.y, cornerX, tipY],
          ],
          undefined,
          net,
        );
      }
      // Multi-pin horizontal pins escaping cleanly upward into open space are intentional, not upside-down passives
      const isMultiPinTopEscape = dy > 0 && Boolean(ctx.pinByCoordKey.get(`${ep.x},${ep.y}`));
      await createFlagAt(ctx, kind, net, cornerX, tipY, bendRot, sourceLabel, isMultiPinTopEscape);
      return true;
    };

    // Pass 1: requested bend_y with zero collisions & zero foreign-wire crossings
    if (await tryExplicitBend(snappedBendY, true)) {
      return;
    }
    // Pass 2: flip to opposite vertical side if it achieves zero collisions & zero crossings
    // (skip flipping when caller explicitly locked orientation, e.g. orientation="up"/"down"!)
    if (!lockOrientation && (await tryExplicitBend(-snappedBendY, true))) {
      ctx.styleCorrections.push(
        `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 指定的 bend_y=${snappedBendY} 会穿越邻近导线或与已有旗标碰撞，已自动翻转至空旷侧 bend_y=${-snappedBendY}（零交叉）。`,
      );
      return;
    }
    // Pass 3: if neither side is zero-crossing, still honor requested bend_y if it has zero hard collisions
    if (await tryExplicitBend(snappedBendY, false)) {
      return;
    }
    // Try auto L-bend rescue with safe stubs
    const pinMetaForBend = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
    const sidePinsForBend = pinMetaForBend
      ? (ctx.pinsByCompSide.get(`${pinMetaForBend.primitiveId}:${normalizeRotation90(ep.rotation)}`) ?? [])
      : [];
    const crowdingForBend =
      sidePinsForBend.length > 1
        ? analyzeHorizontalPinCrowding(ep.y, sidePinsForBend.map((p) => p.y), kind)
        : null;
    const staggeredBendStubs = Array.from(
      new Set([
        Math.max(10, stubLen),
        stubLen + 20,
        stubLen + 40,
        stubLen + 60,
        stubLen + 80,
        stubLen + 100,
        20,
        30,
        40,
        50,
        60,
        80,
        100,
        120,
        10,
      ]),
    );
    if (
      await tryAutoLBend(
        crowdingForBend?.bendCandidates ?? [snappedBendY, -snappedBendY, 30, -30, 50, -50, 70, -70],
        staggeredBendStubs,
        Boolean(crowdingForBend?.isTopBoundaryPin),
      )
    ) {
      ctx.styleCorrections.push(
        `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen}, bend_y=${snappedBendY} 发生碰撞，已自动阶梯错列调整至无冲突空旷位置。`,
      );
      return;
    }

    // Safe fallback 1: try pure straight-outward staggered stub (no vertical leg that could merge into another net's vertical bus!)
    const straightRot = resolveAlignedFlagRot(ctx, kind, ep.rotation, rotOpt, true, sourceLabel, net);
    for (const sCand of [20, 30, 40, 50, 60, 80, 100, 120]) {
      const sx = roundHalf(ep.x + vec.dx * sCand);
      const sy = roundHalf(ep.y + vec.dy * sCand);
      if (
        segmentClearForStub(ctx, ep, ep, { x: sx, y: sy }, net) &&
        !hasHardAnchorShort(ctx, [ep], sx, sy, net) &&
        !hasFlagCollision(ctx, ep, kind, sx, sy, straightRot, net)
      ) {
        await createWireSeg(ctx, [ep.x, ep.y, sx, sy], undefined, net);
        await createFlagAt(ctx, kind, net, sx, sy, straightRot, sourceLabel);
        ctx.styleCorrections.push(
          `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 的 bend_y=${snappedBendY} 竖向通道已被异网占用，已改为水平错列直出 stub=${sCand} 防短路。`,
        );
        return;
      }
    }

    // Last resort: ONLY place at requested (cornerX, tipY) if the wire itself is electrically short-free!
    const tipY = roundHalf(ep.y + snappedBendY);
    const bendWireDir = snappedBendY > 0 ? 90 : 270;
    const bendRot = resolveAlignedFlagRot(ctx, kind, bendWireDir, rotOpt, true, sourceLabel, net);
    const reqBendEps: Point2D[] = horizAlreadyOnOwnRail ? [ep, cornerPt] : [ep];
    const reqBendElecSafe =
      (horizAlreadyOnOwnRail || segmentClearForStub(ctx, ep, ep, cornerPt, net)) &&
      segmentClearForStub(ctx, reqBendEps, cornerPt, { x: cornerX, y: tipY }, net) &&
      !hasHardAnchorShort(ctx, reqBendEps, cornerX, tipY, net);
    if (!reqBendElecSafe) {
      ctx.errors.push(
        `短路拦截: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen}, bend_y=${snappedBendY} 会与已有异网竖线/引脚在 x=${cornerX} 共线短路，已拒绝落线；请删掉旧残线或传不同 stub 错开列宽。`,
      );
      return;
    }
    await createWireSeg(
      ctx,
      [
        [ep.x, ep.y, cornerX, ep.y],
        [cornerX, ep.y, cornerX, tipY],
      ],
      undefined,
      net,
    );
    await createFlagAt(
      ctx,
      kind,
      net,
      cornerX,
      tipY,
      bendRot,
      sourceLabel,
      snappedBendY > 0 && Boolean(pinMetaForBend),
    );
    ctx.styleWarnings.push(
      `旗标碰撞警告: ${sourceLabel ?? '引脚'}(${net}) 在 (${cornerX},${tipY}) 放置的符号可能与已有旗标/导线重叠，请删除重复旗标或合并为 pins:[...]。`,
    );
    return;
  }

  // Free open stub-tip cap (e.g. coordinate "610,550" with stub:0 at the top end of an existing vertical tap wire):
  // cap cleanly along the stub's outward direction (e.g. VCC pointing UP at 90°) instead of mis-triggering horizontal T-branching!
  if (!ep.hasPinDirection && stubLen === 0) {
    const openTipDir = inferOpenWireTipDirection(ctx, ep, net);
    if (openTipDir !== null) {
      const tipRot = resolveAlignedFlagRot(ctx, kind, openTipDir, rotOpt, true, sourceLabel, net);
      if (!hasFlagCollision(ctx, ep, kind, ep.x, ep.y, tipRot, net, ep)) {
        await createFlagAt(ctx, kind, net, ep.x, ep.y, tipRot, sourceLabel, openTipDir === 90);
        return;
      }
    }
  }

  // Straight-outward flag rotation strictly follows the pin/stub wire exit direction (0/90/180/270)
  // unless caller explicitly locked `orientation`!
  const hasWireDir = ep.hasPinDirection || stubLen > 0;
  const flagRot = resolveAlignedFlagRot(ctx, kind, ep.rotation, rotOpt, hasWireDir, sourceLabel, net, lockOrientation);

  // Guardrail: NEVER place a Power/GND symbol directly INLINE on top of an existing same-net/pin wire
  // (e.g. C10.1 -> U2.4 horizontal wire with VDD_3V3 stub=10) -> T-branch cleanly perpendicular off the wire!
  const initX = roundHalf(ep.x + vec.dx * stubLen);
  const initY = roundHalf(ep.y + vec.dy * stubLen);
  const inlineHit = findOwnInlineWireHit(
    ctx,
    ep,
    initX,
    initY,
    estimateFlagBBox(kind, initX, initY, flagRot, net),
    net,
  );
  if (inlineHit && (await tryTBranchFlagOffWire(ctx, ep, inlineHit, net, kind, sourceLabel))) {
    return;
  }

  // Case 2: Explicit stub requested — honor it if electrically safe & inside sheet, otherwise auto-correct to prevent shorts/out-of-sheet!
  // Guardrail: if caller explicitly locked the OPPOSITE vertical orientation on a vertical pin (e.g. `orientation: "up"`
  // on a downward `270°` pin like R8.1, or `orientation: "down"` on an upward `90°` pin), NEVER place a straight stub
  // whose upright symbol pokes backwards into the component body — fall through to Case 3's safe side-hook!
  const epRotNormPre = normalizeRotation90(ep.rotation);
  const isOpposingVerticalLock =
    ep.hasPinDirection &&
    lockOrientation &&
    forcedDir !== undefined &&
    ((epRotNormPre === 270 && forcedDir === 90) || (epRotNormPre === 90 && forcedDir === 270));
  if (stubOpt !== undefined && !isOpposingVerticalLock) {
    const reqX = roundHalf(ep.x + vec.dx * stubLen);
    const reqY = roundHalf(ep.y + vec.dy * stubLen);
    const reqSegOk = stubLen === 0 || segmentClearForStub(ctx, ep, ep, { x: reqX, y: reqY }, net);
    const reqAnchorOk =
      !hasHardAnchorShort(ctx, [ep], reqX, reqY, net) &&
      !segmentCutsUsedFlagOrPort(ctx, ep, ep, { x: reqX, y: reqY });
    if (reqSegOk && reqAnchorOk) {
      if (stubLen > 0) await createWireSeg(ctx, [ep.x, ep.y, reqX, reqY], undefined, net);
      await createFlagAt(ctx, kind, net, reqX, reqY, flagRot, sourceLabel);
      return;
    }

    // Requested explicit stub would collide with a foreign wire, unrelated pin, component body, or leave the sheet!
    const altStubs = [10, 20, 30, 50, 60, 80].filter((s) => s !== stubLen);
    let rescuedStub: number | null = null;
    for (const cand of altStubs) {
      const cx = roundHalf(ep.x + vec.dx * cand);
      const cy = roundHalf(ep.y + vec.dy * cand);
      if (
        segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net) &&
        !hasFlagCollision(ctx, ep, kind, cx, cy, flagRot, net)
      ) {
        rescuedStub = cand;
        break;
      }
    }
    if (rescuedStub === null) {
      if (await tryAutoLBend()) {
        ctx.styleCorrections.push(
          `短路防护: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen} 会与其它网络导线/引脚碰撞或越出图框，已自动改为 L 形避让走线。`,
        );
        return;
      }
      for (const cand of altStubs) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        if (segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net) && !hasHardAnchorShort(ctx, [ep], cx, cy, net)) {
          rescuedStub = cand;
          break;
        }
      }
    }
    if (rescuedStub !== null) {
      ctx.styleCorrections.push(
        `短路防护: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen} 会与其它网络导线/引脚碰撞或越出图框，已自动调整为 stub=${rescuedStub}。`,
      );
      stubLen = rescuedStub;
    } else {
      ctx.styleWarnings.push(
        `短路风险: ${sourceLabel ?? '引脚'}(${net}) 周围已被其它导线围死或紧贴图框边，stub=${stubLen} 可能短路或越界，请拉大器件间距或使用 bend_y 拐弯。`,
      );
    }
  } else {
    // Case 3: Auto-avoidance when stub is not locked
    // 3a. Horizontal pins (0° / 180°): prefer a clean vertical L-bend yielding UPRIGHT flags
    //     (VCC UP rot=0°, GND/AGND/PGND DOWN rot=0°; top-boundary GND may escape UP rot=180°),
    //     trying multiple safe horizontal stubs (20, 30, 40, 50, ...) before falling back to sideways!
    //     Skip for uncrowded pins when caller explicitly supplied `rotation` or locked a horizontal `orientation`.
    const horizontalPinEligible =
      vec.dx !== 0 &&
      ep.hasPinDirection &&
      !(lockOrientation && (forcedDir === 0 || forcedDir === 180));
    if (horizontalPinEligible) {
      const pinMeta = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
      const sideKey = pinMeta ? `${pinMeta.primitiveId}:${normalizeRotation90(ep.rotation)}` : '';
      const sidePins = sideKey ? (ctx.pinsByCompSide.get(sideKey) ?? []) : [];
      const crowding =
        sidePins.length > 1
          ? analyzeHorizontalPinCrowding(
              ep.y,
              sidePins.map((p) => p.y),
              kind,
            )
          : null;
      const preferVerticalLBend = Boolean(crowding?.isCrowded) || rotOpt === undefined;
      if (preferVerticalLBend) {
        const defaultBends =
          lockOrientation && forcedDir === 90
            ? [20, 30, 40, 50, 70, 80]
            : lockOrientation && forcedDir === 270
              ? [-20, -30, -40, -50, -70, -80]
              : kind === 'VCC'
                ? [20, 30, 40, 50, 70, 80]
                : [-20, -30, -40, -50, -70, -80];
        const bendCandidates = crowding ? crowding.bendCandidates : defaultBends;
        const cornerStubs = [20, 30, 40, 50, 60, 80, 10];
        const allowTopGnd =
          Boolean(crowding?.isTopBoundaryPin) &&
          !(lockOrientation && forcedDir === 270);
        if (
          await tryAutoLBend(
            bendCandidates,
            cornerStubs,
            allowTopGnd,
            Boolean(crowding?.isCrowded),
          )
        ) {
          return;
        }
      }
    }

    // 3b. Downward (270°) pins carrying a positive VCC rail (e.g. P-MOSFET Q2.S or IC bottom VDD):
    //     before falling back to an inverted 180° downward power symbol, try a clean orthogonal
    //     side-hook (short drop 10~30 -> horizontal jog clearing owner body -> vertical riser UP
    //     with upright rot=0° VCC). Never disturb negative rails (-5V/VEE), explicit `rotation`,
    //     locked non-up `orientation` (e.g. orientation="down"), or upside-down vertical 2-pin
    //     passives (which should be rotated 180° rather than wrapped in a U-turn).
    const epRotNorm = normalizeRotation90(ep.rotation);
    const userLockedUp = lockOrientation && forcedDir === 90;
    const userLockedNonUp = lockOrientation && forcedDir !== 90;
    const userExplicitRot = !lockOrientation && rotOpt !== undefined;
    const isNegRail = classifySchNetCanonical(net).isNegRail;
    const pinMetaDown =
      epRotNorm === 270 && kind === 'VCC' ? ctx.pinByCoordKey.get(`${ep.x},${ep.y}`) : undefined;
    const ownerObsDown = pinMetaDown
      ? ctx.obstacles.find((o) => o.primitiveId === pinMetaDown.primitiveId)
      : undefined;
    const isVertical2PinPassive = Boolean(
      ownerObsDown &&
        ownerObsDown.pinCount === 2 &&
        ownerObsDown.fullBBox.maxY - ownerObsDown.fullBBox.minY >
          ownerObsDown.fullBBox.maxX - ownerObsDown.fullBBox.minX,
    );
    const downwardVccEligible =
      ep.hasPinDirection &&
      epRotNorm === 270 &&
      kind === 'VCC' &&
      !userExplicitRot &&
      !userLockedNonUp &&
      (!isNegRail || userLockedUp) &&
      (!isVertical2PinPassive || userLockedUp);
    if (downwardVccEligible) {
      const tryDownwardVccUprightHook = async (): Promise<boolean> => {
        const flagHalfW = Math.max(12, Math.ceil(net.trim().length * 3.2) + 4);
        const bodyMinX = ownerObsDown ? ownerObsDown.bodyBBox.minX : ep.x - 15;
        const bodyMaxX = ownerObsDown ? ownerObsDown.bodyBBox.maxX : ep.x + 15;
        const bodyMaxY = ownerObsDown ? ownerObsDown.bodyBBox.maxY : ep.y + 30;
        const rightClear = Math.max(0, bodyMaxX - ep.x);
        const leftClear = Math.max(0, ep.x - bodyMinX);
        const sideDirs: Array<1 | -1> = rightClear <= leftClear ? [1, -1] : [-1, 1];
        const dropLens = [10, 20, 30];
        const upRot = flagRotationAlongWire(kind, 90); // 0° upright VCC

        const attemptHook = async (
          forbidForeignCross: boolean,
          forbidBoxCut: boolean,
          checkCompText: boolean,
        ): Promise<boolean> => {
          for (const dropLen of dropLens) {
            const dropY = roundHalf(ep.y - dropLen);
            const dropPt: Point2D = { x: ep.x, y: dropY };
            if (!isPointInsideSheet(ctx, dropPt.x, dropPt.y)) continue;
            if (!segmentClearForStub(ctx, ep, ep, dropPt, net)) continue;
            if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, ep, dropPt)) continue;
            if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], ep, dropPt, net)) continue;

            const aboveBodyRise = Math.max(20, Math.ceil((bodyMaxY + 10 - dropY) / 10) * 10);
            const rises = Array.from(
              new Set(
                [20, 30, 10, 40, 50, 60, aboveBodyRise, aboveBodyRise + 10].filter(
                  (r) => r >= 10 && r <= 140,
                ),
              ),
            );

            for (const dirX of sideDirs) {
              const edgeClear = dirX > 0 ? rightClear : leftClear;
              const minClearSide = Math.ceil((edgeClear + flagHalfW + 10) / 10) * 10;
              const sideDists = Array.from(
                new Set(
                  [30, 40, 50, 60, 70, 80, minClearSide, minClearSide + 10, minClearSide + 20].filter(
                    (d) => d >= 20 && d <= 120,
                  ),
                ),
              ).sort((a, b) => a - b);

              for (const sideDist of sideDists) {
                const sideX = roundHalf(ep.x + dirX * sideDist);
                const cornerPt: Point2D = { x: sideX, y: dropY };
                if (!isPointInsideSheet(ctx, cornerPt.x, cornerPt.y)) continue;
                if (!segmentClearForStub(ctx, ep, dropPt, cornerPt, net)) continue;
                if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, dropPt, cornerPt)) continue;
                if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], dropPt, cornerPt, net)) continue;

                for (const rise of rises) {
                  const tipY = roundHalf(dropY + rise);
                  const tipPt: Point2D = { x: sideX, y: tipY };
                  if (!isPointInsideSheet(ctx, tipPt.x, tipPt.y)) continue;
                  if (!segmentClearForStub(ctx, ep, cornerPt, tipPt, net)) continue;
                  if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, cornerPt, tipPt)) continue;
                  if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], cornerPt, tipPt, net)) continue;

                  const fbox = estimateFlagBBox(kind, sideX, tipY, upRot, net);
                  if (segIntersectsBox(ep, dropPt, fbox) || segIntersectsBox(dropPt, cornerPt, fbox)) continue;
                  if (!hasFlagCollision(ctx, ep, kind, sideX, tipY, upRot, net, undefined, checkCompText)) {
                    await createWireSeg(
                      ctx,
                      [
                        [ep.x, ep.y, dropPt.x, dropPt.y],
                        [dropPt.x, dropPt.y, cornerPt.x, cornerPt.y],
                        [cornerPt.x, cornerPt.y, tipPt.x, tipPt.y],
                      ],
                      undefined,
                      net,
                    );
                    await createFlagAt(ctx, kind, net, sideX, tipY, upRot, sourceLabel, false);
                    return true;
                  }
                }
              }
            }
          }
          return false;
        };

        if (await attemptHook(true, true, true)) return true;
        if (await attemptHook(false, true, true)) return true;
        if (await attemptHook(false, true, false)) return true;
        return false;
      };

      if (await tryDownwardVccUprightHook()) {
        return;
      }
    }

    // 3c. Upward (90°) pins carrying GND/AGND/PGND (e.g. connector top mounting shield pin J2.3):
    //     route a clean orthogonal side-hook (short rise 10~20 -> horizontal jog clearing owner body/text
    //     -> vertical drop DOWN with upright rot=0° GND) instead of leaving an upside-down sky-pointing GND!
    const isGndKind = kind === 'GND' || kind === 'AGND' || kind === 'PGND';
    const userLockedDown = lockOrientation && forcedDir === 270;
    const userLockedNonDown = lockOrientation && forcedDir !== 270;
    const pinMetaUp =
      epRotNorm === 90 && isGndKind ? ctx.pinByCoordKey.get(`${ep.x},${ep.y}`) : undefined;
    const ownerObsUp = pinMetaUp
      ? ctx.obstacles.find((o) => o.primitiveId === pinMetaUp.primitiveId)
      : undefined;
    const isVertical2PinPassiveUp = Boolean(
      ownerObsUp &&
        ownerObsUp.pinCount === 2 &&
        ownerObsUp.fullBBox.maxY - ownerObsUp.fullBBox.minY >
          ownerObsUp.fullBBox.maxX - ownerObsUp.fullBBox.minX,
    );
    const upwardGndEligible =
      ep.hasPinDirection &&
      epRotNorm === 90 &&
      isGndKind &&
      !userExplicitRot &&
      !userLockedNonDown &&
      (!isVertical2PinPassiveUp || userLockedDown);
    if (upwardGndEligible) {
      const tryUpwardGndDownwardHook = async (): Promise<boolean> => {
        const bodyMinX = ownerObsUp ? ownerObsUp.bodyBBox.minX : ep.x - 15;
        const bodyMaxX = ownerObsUp ? ownerObsUp.bodyBBox.maxX : ep.x + 15;
        const bodyMinY = ownerObsUp ? ownerObsUp.bodyBBox.minY : ep.y - 30;
        const rightClear = Math.max(0, bodyMaxX - ep.x);
        const leftClear = Math.max(0, ep.x - bodyMinX);
        const sideDirs: Array<1 | -1> = rightClear <= leftClear ? [1, -1] : [-1, 1];
        // Try rise=20/30 with drop=10/20 first so upright downward GND clears right-side component labels
        // (e.g. J2 "WAFER-PH2.0-2PWB") cleanly above the text without falling back to text overlap!
        const riseLens = [20, 30, 10];
        const downRot = flagRotationAlongWire(kind, 270); // 0° upright downward GND

        const attemptHook = async (
          forbidForeignCross: boolean,
          forbidBoxCut: boolean,
          checkCompText: boolean,
        ): Promise<boolean> => {
          for (const riseLen of riseLens) {
            const riseY = roundHalf(ep.y + riseLen);
            const risePt: Point2D = { x: ep.x, y: riseY };
            if (!isPointInsideSheet(ctx, risePt.x, risePt.y)) continue;
            if (!segmentClearForStub(ctx, ep, ep, risePt, net)) continue;
            if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, ep, risePt)) continue;
            if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], ep, risePt, net)) continue;

            const belowBodyDrop = Math.max(20, Math.ceil((riseY - (bodyMinY - 10)) / 10) * 10);
            const drops = Array.from(
              new Set(
                [10, 20, 30, 40, 50, belowBodyDrop, belowBodyDrop + 10].filter(
                  (d) => d >= 10 && d <= 140,
                ),
              ),
            );

            for (const dirX of sideDirs) {
              const edgeClear = dirX > 0 ? rightClear : leftClear;
              const minClearSide = Math.ceil((edgeClear + 20) / 10) * 10;
              const sideDists = Array.from(
                new Set(
                  [20, 30, 40, 50, 60, 70, 80, minClearSide, minClearSide + 10, minClearSide + 20].filter(
                    (d) => d >= 20 && d <= 120,
                  ),
                ),
              ).sort((a, b) => a - b);

              for (const sideDist of sideDists) {
                const sideX = roundHalf(ep.x + dirX * sideDist);
                const cornerPt: Point2D = { x: sideX, y: riseY };
                if (!isPointInsideSheet(ctx, cornerPt.x, cornerPt.y)) continue;
                if (!segmentClearForStub(ctx, ep, risePt, cornerPt, net)) continue;
                if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, risePt, cornerPt)) continue;
                if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], risePt, cornerPt, net)) continue;

                for (const drop of drops) {
                  const tipY = roundHalf(riseY - drop);
                  const tipPt: Point2D = { x: sideX, y: tipY };
                  if (!isPointInsideSheet(ctx, tipPt.x, tipPt.y)) continue;
                  if (!segmentClearForStub(ctx, ep, cornerPt, tipPt, net)) continue;
                  if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, cornerPt, tipPt)) continue;
                  if (forbidForeignCross && segmentCrossesForeignWire(ctx, [ep], cornerPt, tipPt, net)) continue;

                  const fbox = estimateFlagBBox(kind, sideX, tipY, downRot, net);
                  if (segIntersectsBox(ep, risePt, fbox) || segIntersectsBox(risePt, cornerPt, fbox)) continue;
                  if (!hasFlagCollision(ctx, ep, kind, sideX, tipY, downRot, net, undefined, checkCompText)) {
                    await createWireSeg(
                      ctx,
                      [
                        [ep.x, ep.y, risePt.x, risePt.y],
                        [risePt.x, risePt.y, cornerPt.x, cornerPt.y],
                        [cornerPt.x, cornerPt.y, tipPt.x, tipPt.y],
                      ],
                      undefined,
                      net,
                    );
                    await createFlagAt(ctx, kind, net, sideX, tipY, downRot, sourceLabel, false);
                    return true;
                  }
                }
              }
            }
          }
          return false;
        };

        if (await attemptHook(true, true, true)) return true;
        if (await attemptHook(false, true, true)) return true;
        if (await attemptHook(false, true, false)) return true;
        return false;
      };

      if (await tryUpwardGndDownwardHook()) {
        return;
      }
    }

    const baseX = roundHalf(ep.x + vec.dx * stubLen);
    const baseY = roundHalf(ep.y + vec.dy * stubLen);
    if (
      (stubLen === 0 ||
        (segmentClearForStub(ctx, ep, ep, { x: baseX, y: baseY }, net) &&
          !segmentCutsUsedFlagOrPort(ctx, ep, ep, { x: baseX, y: baseY }))) &&
      !hasFlagCollision(ctx, ep, kind, baseX, baseY, flagRot, net)
    ) {
      if (stubLen > 0) await createWireSeg(ctx, [ep.x, ep.y, baseX, baseY], undefined, net);
      await createFlagAt(ctx, kind, net, baseX, baseY, flagRot, sourceLabel);
      return;
    }

    // Try clean L-bend UP (VCC) / DOWN (GND) first for horizontal pins squeezed between adjacent signal lines or near sheet edge
    if (await tryAutoLBend()) {
      return;
    }

    // Honest straight-outward search (10 -> 30 -> 40 -> 60 -> 80).
    // Vertical pins are NEVER silently contorted into ugly sideways Z-cranks: if straight placement
    // cannot clear nearby wires/ports/text, keep straight geometry and report an objective crowding warning
    // so the agent widens component spacing instead of hiding crowding behind a crank handle.
    let chosen = stubLen;
    let clear = false;
    for (const candidate of [10, 30, 40, 60, 80]) {
      const cx = roundHalf(ep.x + vec.dx * candidate);
      const cy = roundHalf(ep.y + vec.dy * candidate);
      if (
        segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net) &&
        !segmentCutsUsedFlagOrPort(ctx, ep, ep, { x: cx, y: cy }) &&
        !hasFlagCollision(ctx, ep, kind, cx, cy, flagRot, net)
      ) {
        chosen = candidate;
        clear = true;
        break;
      }
    }
    if (!clear) {
      for (const candidate of [10, 30, 40, 60, 80]) {
        const cx = roundHalf(ep.x + vec.dx * candidate);
        const cy = roundHalf(ep.y + vec.dy * candidate);
        if (
          segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net) &&
          !hasFlagCollision(ctx, ep, kind, cx, cy, flagRot, net)
        ) {
          chosen = candidate;
          clear = true;
          if (segmentCutsUsedFlagOrPort(ctx, ep, ep, { x: cx, y: cy }) && sourceLabel) {
            ctx.styleWarnings.push(
              `导线穿字提示: ${sourceLabel}(${net}) 引线穿过已有网络端口/旗标文字区，建议微调器件位置避免遮挡文字。`,
            );
          }
          break;
        }
      }
    }
    if (!clear) {
      // Second pass: at least guarantee zero hard electrical shorts & inside sheet border even if flag text is snug
      for (const candidate of [10, 20, 30, 40, 60, 80]) {
        const cx = roundHalf(ep.x + vec.dx * candidate);
        const cy = roundHalf(ep.y + vec.dy * candidate);
        if (segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net) && !hasHardAnchorShort(ctx, [ep], cx, cy, net)) {
          chosen = candidate;
          break;
        }
      }
    }
    stubLen = chosen;
    if (!clear && sourceLabel) {
      ctx.styleWarnings.push(
        `空间拥挤告警: ${sourceLabel}(${net}) 正前方空间拥挤，符号可能贴近相邻导线/端口/文字，建议将邻近器件拉开 40~60 格（勿靠拗线迁就）。`,
      );
    }
  }

  const sx = roundHalf(ep.x + vec.dx * stubLen);
  const sy = roundHalf(ep.y + vec.dy * stubLen);
  if (
    (stubLen > 0 && !segmentClearForStub(ctx, ep, ep, { x: sx, y: sy }, net)) ||
    hasHardAnchorShort(ctx, [ep], sx, sy, net)
  ) {
    throw Error('旗标无安全引出通道，已拒绝落线。');
  }
  if (stubLen > 0) {
    await createWireSeg(ctx, [ep.x, ep.y, sx, sy], undefined, net);
  }
  await createFlagAt(ctx, kind, net, sx, sy, flagRot, sourceLabel);
}

// Helper: place flag(s) across resolved pin list (supports mixed horizontal-feeder + vertical-cap-row shared rail!)
export async function placeFlagEndpoints(
  ctx: ConnectCtx,
  resolved: RouteEndpoint[],
  rawRefs: string[],
  net: string,
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
  stubOpt?: number,
  rotOpt?: number,
  bendYOpt?: number,
  lockOrientation = false,
  forcedDir?: 0 | 90 | 180 | 270,
  onWireAxis?: 'H' | 'V',
): Promise<void> {
  const label = rawRefs.join(',');
  for (const ep of resolved) checkSymbolNet(ctx, ep, net);
  if (resolved.length === 1) {
    await placeSinglePinFlag(ctx, resolved[0], net, kind, stubOpt, rotOpt, label, bendYOpt, lockOrientation, forcedDir, onWireAxis);
    return;
  }

  const byRot = new Map<number, RouteEndpoint[]>();
  for (const ep of resolved) {
    const r = normalizeRotation90(ep.rotation);
    const arr = byRot.get(r) ?? [];
    arr.push(ep);
    byRot.set(r, arr);
  }

  // Shared horizontal rail fast-path (e.g. L2.2(0° right) + C9.1/C10.1/C11.1/TP4.1(90° up) -> ONE continuous rail + 1 flag!):
  // Eliminates shattering a local filter/power chain into 3 isolated power flags.
  if (kind === 'VCC' && byRot.size === 2 && byRot.has(90) && (byRot.has(0) || byRot.has(180))) {
    const vertUp = byRot.get(90)!;
    const horizDir: 0 | 180 = byRot.has(0) ? 0 : 180;
    const horizGroup = byRot.get(horizDir)!;
    if (horizGroup.length === 1 && vertUp.length >= 1) {
      const feeder = horizGroup[0];
      const minVx = Math.min(...vertUp.map((g) => g.x));
      const maxVx = Math.max(...vertUp.map((g) => g.x));
      const maxVy = Math.max(...vertUp.map((g) => g.y));
      const minVy = Math.min(...vertUp.map((g) => g.y));
      const feederOnCorrectSide =
        (horizDir === 0 && feeder.x < minVx - 0.5) || (horizDir === 180 && feeder.x > maxVx + 0.5);
      const yCloseEnough = feeder.y >= minVy - 20 && feeder.y <= maxVy + 80;
      const row = [feeder.x, ...vertUp.map((p) => p.x)].sort((a, b) => a - b);
      const compactRow = row.at(-1)! - row[0] <= 640 && row.every((x, i) => !i || x - row[i - 1] <= 100);
      if (feederOnCorrectSide && yCloseEnough && compactRow && maxVy - minVy <= 20) {
        const trunkY = roundHalf(feeder.y >= maxVy ? feeder.y : maxVy + 20);
        const railMinX = Math.min(feeder.x, minVx);
        const railMaxX = Math.max(feeder.x, maxVx);
        const outerX = horizDir === 0 ? maxVx : minVx;
        const feederCornerX = roundHalf(feeder.x + (horizDir === 0 ? 10 : -10));
        const feederNeedsStep = Math.abs(feeder.y - trunkY) > 0.5;
        const trunkStartX = feederNeedsStep ? feederCornerX : feeder.x;
        const railStartX = Math.min(trunkStartX, minVx);
        const railEndX = Math.max(trunkStartX, maxVx);

        const feederOk = !feederNeedsStep
          ? true
          : segmentClearForStub(ctx, resolved, feeder, { x: feederCornerX, y: feeder.y }, net) &&
            segmentClearForStub(ctx, resolved, { x: feederCornerX, y: feeder.y }, { x: feederCornerX, y: trunkY }, net);
        const trunkOk = segmentClearForStub(
          ctx,
          resolved,
          { x: railStartX, y: trunkY },
          { x: railEndX, y: trunkY },
          net,
        );
        const dropsOk = vertUp.every(
          (ep) =>
            Math.abs(ep.y - trunkY) <= 0.5 ||
            segmentClearForStub(ctx, resolved, ep, { x: ep.x, y: trunkY }, net),
        );
        const flagTipY = roundHalf(trunkY + 20);
        const flagRot = resolveAlignedFlagRot(ctx, kind, 90, rotOpt, true, label, net);
        const flagOk =
          segmentClearForStub(ctx, resolved, { x: outerX, y: trunkY }, { x: outerX, y: flagTipY }, net) &&
          !hasFlagCollision(ctx, resolved, kind, outerX, flagTipY, flagRot, net);

        if (
          feederOk &&
          trunkOk &&
          dropsOk &&
          flagOk &&
          isPointInsideSheet(ctx, railMinX, trunkY) &&
          isPointInsideSheet(ctx, railMaxX, flagTipY)
        ) {
          if (feederNeedsStep) {
            await createWireSeg(
              ctx,
              [
                [feeder.x, feeder.y, feederCornerX, feeder.y],
                [feederCornerX, feeder.y, feederCornerX, trunkY],
              ],
              undefined,
              net,
            );
          }
          if (railEndX - railStartX > 0.01) {
            await createWireSeg(ctx, [railStartX, trunkY, railEndX, trunkY], undefined, net);
          }
          for (const ep of vertUp) {
            if (Math.abs(ep.y - trunkY) > 0.5) {
              await createWireSeg(ctx, [ep.x, ep.y, ep.x, trunkY], undefined, net);
            }
          }
          await createWireSeg(ctx, [outerX, trunkY, outerX, flagTipY], undefined, net);
          await createFlagAt(ctx, kind, net, outerX, flagTipY, flagRot, label);
          return;
        }
      }
    }
  }

  for (const [rot, side] of byRot) {
    const groups = localGroups(ctx, side, rot, true, kind !== 'NET');
    // For horizontal-exit multi-pin sides, order unmerged individual pins along their escape direction
    // so inner lanes never create nested crossings (VCC high-Y first; GND low-Y first).
    if (rot === 0 || rot === 180) {
      groups.sort((ga, gb) => {
        const ya = ga.reduce((s, p) => s + p.y, 0) / ga.length;
        const yb = gb.reduce((s, p) => s + p.y, 0) / gb.length;
        return kind === 'VCC' ? yb - ya : ya - yb;
      });
    }
    for (const grp of groups) {
      const source = grp.map((ep) => rawRefs[resolved.indexOf(ep)]).join(',');
      if (grp.length > 1 && (await trySharedBus(ctx, grp, rot, net, { flag: kind, source }, stubOpt, rotOpt, lockOrientation, forcedDir))) {
        continue;
      }
      const orderedEps =
        rot === 0 || rot === 180
          ? [...grp].sort((a, b) => (kind === 'VCC' ? b.y - a.y : a.y - b.y))
          : grp;
      for (const ep of orderedEps) {
        await placeSinglePinFlag(ctx, ep, net, kind, stubOpt, rotOpt, rawRefs[resolved.indexOf(ep)], bendYOpt, lockOrientation, forcedDir);
      }
    }
  }
}
