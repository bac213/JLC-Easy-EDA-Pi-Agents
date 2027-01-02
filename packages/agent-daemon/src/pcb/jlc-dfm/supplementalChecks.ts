// Extracted from jlcOrderDfmCore.ts
import { assemblyZone } from '../assembly.js';
import { pointInOrOnPolygonNm } from '../boardGeometry.js';
import type { PointNm } from '../peripheralTypes.js';
import { computeTwoPinSmdBodyGapNm } from '../rustCoreBridge.js';
import type { Scene, ScenePour } from '../scene.js';
import { type CheckResult, type DfmSeverity, type ViolationCoord, attachDescription } from './standards.js';
import { type LineSegment, NM_PER_MM, type Point, boxToBoxGapMm, buildLoopEdgesMm, minBoxToEdgesDistanceMm, minPointToEdgesDistanceMm, minSegmentToEdgesDistanceMm, nmToMm, pointToBoxDistanceMm, pointToLineSegmentDistance, rectToPolygonNm, round3 } from './geometry.js';
import { type JlcDfmRuleCalibration, ipc2152MinTraceWidthMm } from './ruleCalibration.js';
import { type JlcOrderDfmOptions, type PadEntry, type TrackEntry, type ViaEntry, padCoversCopperLayer } from './sceneExtract.js';

// 4 Calibrated Supplemental Checks from Local JLC-DFM Rule Config
// ----------------------------------------------------------------------------

export function runSupplementalJlcDfmChecks(
  scene: Scene,
  layerCount: number,
  outerCopperOz: number,
  innerCopperOz: number,
  pads: PadEntry[],
  vias: ViaEntry[],
  tracks: TrackEntry[],
  pours: ScenePour[],
  calibration: JlcDfmRuleCalibration,
  opts: JlcOrderDfmOptions,
): CheckResult[] {
  const results: CheckResult[] = [];
  const allowVip = opts.allow_via_in_pad === true;
  const freeVippo6L = layerCount >= 6;

  // S1: jlc_via_in_pad (hole_on_pad + calibrated via2pad)
  {
    const violations: ViolationCoord[] = [];
    const via2padDanger = calibration.via2pad.dangerMm;
    const via2padWarn = calibration.via2pad.warnMm;
    let vipCount = 0;
    let via2padCount = 0;

    for (const v of vias) {
      const vr = v.diameterMm / 2;
      const hr = v.holeMm / 2;
      for (const p of pads) {
        if (p.partDnp || p.isDrilled) continue; // Only SMD pads
        if (p.layer !== 1 && p.layer !== 2) continue;
        const pMinX = nmToMm(p.bounds.minXNm);
        const pMinY = nmToMm(p.bounds.minYNm);
        const pMaxX = nmToMm(p.bounds.maxXNm);
        const pMaxY = nmToMm(p.bounds.maxYNm);
        const distToPad = pointToBoxDistanceMm(v.xMm, v.yMm, pMinX, pMinY, pMaxX, pMaxY);

        // Via-in-pad: drill hole overlaps or center sits inside SMD pad
        if (distToPad < hr + 0.01) {
          vipCount++;
          const isThermalEpFootprintVia =
            Boolean(v.fromFootprintRef) &&
            v.fromFootprintRef === p.ref &&
            p.widthMm >= 1.8 &&
            p.heightMm >= 1.8;
          const severity: DfmSeverity = freeVippo6L
            ? 'info'
            : allowVip
              ? 'info'
              : isThermalEpFootprintVia
                ? 'warn'
                : 'blocker';
          const suffix = freeVippo6L
            ? '（6层及以上嘉立创免费树脂塞孔 VIPPO，自动降级 info）'
            : allowVip
              ? '（已显式允许盘中孔，2L/4L 需额外树脂塞孔费用）'
              : isThermalEpFootprintVia
                ? '（封装散热焊盘内过孔，2L/4L 建议塞孔或盖油防漏锡）'
                : '（2L/4L 默认阻断：焊锡易沿过孔流走造成虚焊，请移出焊盘或升 6 层免费盘中孔）';
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            ref: p.ref,
            net: v.net || p.net || undefined,
            reason: `盘中孔：过孔 ${v.id}(Ø${v.holeMm.toFixed(2)}/${v.diameterMm.toFixed(2)}mm) 落在 ${p.ref}.${p.pinNumber} 贴片焊盘上${suffix}`,
            type: 'via',
            locateType: 'Via',
            severity,
            ruleCode: 'jlc_via_in_pad',
          });
          continue;
        }

        // Different-net via-to-pad clearance
        if (v.net && p.net && v.net === p.net) continue;
        const edgeGap = distToPad - vr;
        if (edgeGap < via2padWarn - 1e-4) {
          via2padCount++;
          const sev: DfmSeverity = edgeGap < via2padDanger - 1e-4 ? 'blocker' : 'warn';
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            ref: p.ref,
            net: v.net || p.net || undefined,
            reason: `异网过孔 ${v.id} 距焊盘 ${p.ref}.${p.pinNumber} 间距 ${Math.max(0, edgeGap).toFixed(3)}mm < ${(sev === 'blocker' ? via2padDanger : via2padWarn).toFixed(3)}mm`,
            type: 'via',
            locateType: 'Via',
            severity: sev,
            ruleCode: 'jlc_via_to_pad_clearance',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 101,
        code: 'jlc_via_in_pad',
        item: '盘中孔与过孔焊盘间距',
        actualValue:
          vipCount === 0 && via2padCount === 0
            ? '无盘中孔及过孔焊盘间距风险'
            : `盘中孔 ${vipCount} 处${via2padCount > 0 ? `, 过孔距焊盘过近 ${via2padCount} 处` : ''}`,
        standardValue: freeVippo6L
          ? `6L+ 免费 VIPPO 盘中孔(info)；异网过孔距焊盘≥${via2padWarn.toFixed(2)}mm`
          : `禁止非塞孔盘中孔；异网过孔距焊盘≥${via2padWarn.toFixed(2)}mm`,
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S2: jlc_acute_angle_and_stub (acute_line + line_stub)
  {
    const violations: ViolationCoord[] = [];
    let acuteBlockerCount = 0;
    let acuteWarnCount = 0;
    let stubCount = 0;

    // Group tracks by (layer, net) and bucket endpoints on 0.025mm grid
    const byLayerNet = new Map<string, TrackEntry[]>();
    for (const t of tracks) {
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
      if (len < 1e-4) continue;
      const key = `${t.layer}::${t.net}`;
      const list = byLayerNet.get(key);
      if (list) list.push(t);
      else byLayerNet.set(key, [t]);
    }

    const snapKey = (x: number, y: number): string => `${Math.round(x * 40)},${Math.round(y * 40)}`; // 0.025mm

    const isEndpointAnchored = (pt: Point, layer: number, net: string, trackWidthMm: number, selfId: string, peers: TrackEntry[]): boolean => {
      const tol = trackWidthMm / 2 + 0.06;
      // 1. Anchored to a same-net pad (or any pad if net is empty)
      for (const p of pads) {
        if (!padCoversCopperLayer(p.layer, layer)) continue;
        if (net && p.net && p.net !== net) continue;
        const d = pointToBoxDistanceMm(
          pt.x,
          pt.y,
          nmToMm(p.bounds.minXNm),
          nmToMm(p.bounds.minYNm),
          nmToMm(p.bounds.maxXNm),
          nmToMm(p.bounds.maxYNm),
        );
        if (d <= tol) return true;
      }
      // 2. Anchored to a same-net via
      for (const v of vias) {
        if (net && v.net && v.net !== net) continue;
        if (Math.hypot(pt.x - v.xMm, pt.y - v.yMm) <= v.diameterMm / 2 + tol) return true;
      }
      // 3. Anchored to a same-net copper pour on this layer
      for (const pour of pours) {
        if (pour.layer !== layer) continue;
        if (net && pour.net && pour.net !== net) continue;
        const d = pointToBoxDistanceMm(
          pt.x,
          pt.y,
          nmToMm(pour.bounds.minXNm),
          nmToMm(pour.bounds.minYNm),
          nmToMm(pour.bounds.maxXNm),
          nmToMm(pour.bounds.maxYNm),
        );
        if (d <= tol) return true;
      }
      // 4. T-junction onto interior of another same-net track segment
      for (const other of peers) {
        if (other.id === selfId) continue;
        const d = pointToLineSegmentDistance(pt, { x1: other.x1, y1: other.y1, x2: other.x2, y2: other.y2 });
        if (d <= (trackWidthMm + other.widthMm) / 2 + 0.03) return true;
      }
      return false;
    };

    for (const peers of byLayerNet.values()) {
      interface AdjEdge {
        track: TrackEntry;
        vx: number;
        vy: number;
        x: number;
        y: number;
      }
      const vertexMap = new Map<string, AdjEdge[]>();
      const addNode = (x: number, y: number, ox: number, oy: number, track: TrackEntry) => {
        const dx = ox - x;
        const dy = oy - y;
        const len = Math.hypot(dx, dy);
        if (len < 1e-5) return;
        const k = snapKey(x, y);
        const arr = vertexMap.get(k);
        const edge: AdjEdge = { track, vx: dx / len, vy: dy / len, x, y };
        if (arr) arr.push(edge);
        else vertexMap.set(k, [edge]);
      };

      for (const t of peers) {
        const segLen = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
        if (segLen < 0.025) continue; // Sub-25um grid-snap micro-stubs inside a pad/via cannot form an acid trap
        addNode(t.x1, t.y1, t.x2, t.y2, t);
        addNode(t.x2, t.y2, t.x1, t.y1, t);
      }

      // Acute angle detection at every shared junction
      for (const edges of vertexMap.values()) {
        if (edges.length < 2) continue;
        for (let i = 0; i < edges.length; i++) {
          for (let j = i + 1; j < edges.length; j++) {
            const a = edges[i];
            const b = edges[j];
            if (a.track.id === b.track.id) continue;
            if (Math.hypot(a.x - b.x, a.y - b.y) > 0.015) continue;
            const dot = Math.max(-1, Math.min(1, a.vx * b.vx + a.vy * b.vy));
            const angleDeg = (Math.acos(dot) * 180) / Math.PI;
            if (angleDeg < 85 && angleDeg > 1) {
              const isSevere = angleDeg < 45;
              if (isSevere) acuteBlockerCount++;
              else acuteWarnCount++;
              violations.push({
                x: round3(a.x),
                y: round3(a.y),
                id: a.track.id,
                net: a.track.net || undefined,
                reason: `锐角拐线 ${angleDeg.toFixed(1)}°${isSevere ? ' (<45° 酸陷阱阻断)' : ' (<85° 建议改 135°/钝角)'}，网络 ${a.track.net || '未命名'}`,
                type: 'line',
                locateType: 'Line',
                severity: isSevere ? 'blocker' : 'warn',
                ruleCode: 'jlc_acute_angle',
              });
            }
          }
        }
      }

      // Dangling track stub detection
      for (const t of peers) {
        const k1 = snapKey(t.x1, t.y1);
        const k2 = snapKey(t.x2, t.y2);
        const deg1 = (vertexMap.get(k1)?.length ?? 0);
        const deg2 = (vertexMap.get(k2)?.length ?? 0);
        const open1 = deg1 <= 1 && !isEndpointAnchored({ x: t.x1, y: t.y1 }, t.layer, t.net, t.widthMm, t.id, peers);
        const open2 = deg2 <= 1 && !isEndpointAnchored({ x: t.x2, y: t.y2 }, t.layer, t.net, t.widthMm, t.id, peers);
        if (open1 || open2) {
          stubCount++;
          const bothFloating = open1 && open2;
          const pt = open1 ? { x: t.x1, y: t.y1 } : { x: t.x2, y: t.y2 };
          const segLen = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
          violations.push({
            x: round3(pt.x),
            y: round3(pt.y),
            id: t.id,
            net: t.net || undefined,
            reason: bothFloating
              ? `悬空孤立走线段(两端未连接，长 ${segLen.toFixed(2)}mm)，网络 ${t.net || '未命名'}`
              : `裸线头/悬空分支(长 ${segLen.toFixed(2)}mm)，网络 ${t.net || '未命名'}`,
            type: 'line',
            locateType: 'Line',
            severity: bothFloating ? 'blocker' : 'warn',
            ruleCode: 'jlc_track_stub',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 102,
        code: 'jlc_acute_angle_and_stub',
        item: '锐角拐线与裸线头',
        actualValue:
          acuteBlockerCount + acuteWarnCount + stubCount === 0
            ? '无锐角拐线与裸线头'
            : `锐角(<45°:${acuteBlockerCount}, <85°:${acuteWarnCount}) / 裸线头:${stubCount}`,
        standardValue: '拐角≥85°(严禁<45°酸陷阱)，无悬空裸线头',
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S3: jlc_copper_to_edge (tracks/vias/pads vs board outline polygon & board holes/slots; respects edge connector body overhang)
  {
    const outerPoly =
      scene.boardPolygon && scene.boardPolygon.length >= 3 ? scene.boardPolygon : rectToPolygonNm(scene.board);
    const holePolys: PointNm[][] = [...(scene.boardHoles ?? [])];
    // Include mechanical NPTH cutouts from parts
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind === 'cutout' || h.kind === 'npth' || (h.kind === 'slot' && !h.net)) {
          holePolys.push(rectToPolygonNm(h.bounds));
        }
      }
    }
    const outerEdges = buildLoopEdgesMm(outerPoly);
    const holeEdgeSets = holePolys.map((poly) => ({ poly, edges: buildLoopEdgesMm(poly) }));

    const lineDanger = Math.max(0.15, calibration.line2edge.dangerMm);
    const lineWarn = Math.max(0.2, calibration.line2edge.warnMm);
    const padDanger = Math.max(0.2, calibration.pad2edge.dangerMm); // Copper pad clearance >= 0.20mm
    const padWarn = Math.max(0.3, calibration.pad2edge.warnMm);
    const viaDanger = 0.25;
    const viaWarn = 0.35;

    const violations: ViolationCoord[] = [];
    let minCopperEdge = Infinity;

    // Tracks vs outer outline & board holes
    for (const t of tracks) {
      const seg: LineSegment = { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 };
      const outA = !pointInOrOnPolygonNm({ xNm: Math.round(t.x1 * NM_PER_MM), yNm: Math.round(t.y1 * NM_PER_MM) }, outerPoly);
      const outB = !pointInOrOnPolygonNm({ xNm: Math.round(t.x2 * NM_PER_MM), yNm: Math.round(t.y2 * NM_PER_MM) }, outerPoly);
      let minD = outA || outB ? 0 : minSegmentToEdgesDistanceMm(seg, outerEdges) - t.widthMm / 2;
      for (const h of holeEdgeSets) {
        const dHole = minSegmentToEdgesDistanceMm(seg, h.edges) - t.widthMm / 2;
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < lineWarn - 1e-4) {
        const sev: DfmSeverity = minD < lineDanger - 1e-4 ? 'blocker' : 'warn';
        violations.push({
          x: round3((t.x1 + t.x2) / 2),
          y: round3((t.y1 + t.y2) / 2),
          id: t.id,
          net: t.net || undefined,
          reason: `走线(${t.net || t.id}) 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(sev === 'blocker' ? lineDanger : lineWarn).toFixed(2)}mm`,
          type: 'line',
          locateType: 'Line',
          severity: sev,
          ruleCode: 'jlc_line_to_edge',
        });
      }
    }

    // Vias vs outer outline & board holes
    for (const v of vias) {
      const pt: Point = { x: v.xMm, y: v.yMm };
      const insideOuter = pointInOrOnPolygonNm(
        { xNm: Math.round(v.xMm * NM_PER_MM), yNm: Math.round(v.yMm * NM_PER_MM) },
        outerPoly,
      );
      let minD = insideOuter ? minPointToEdgesDistanceMm(pt, outerEdges) - v.diameterMm / 2 : -1;
      for (const h of holeEdgeSets) {
        const dHole = minPointToEdgesDistanceMm(pt, h.edges) - v.diameterMm / 2;
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < viaWarn - 1e-4) {
        const sev: DfmSeverity = minD < viaDanger - 1e-4 ? 'blocker' : 'warn';
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔(${v.net || v.id}) 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(sev === 'blocker' ? viaDanger : viaWarn).toFixed(2)}mm`,
          type: 'via',
          locateType: 'Via',
          severity: sev,
          ruleCode: 'jlc_via_to_edge',
        });
      }
    }

    // Pads vs outer outline & board holes (board-edge connector body overhang is allowed,
    // while copper pad edge clearance is still strictly checked >= 0.20mm!)
    for (const p of pads) {
      if (p.partDnp) continue;
      // Ignore pure non-metallized mechanical mounting peg holes
      if (p.isDrilled && !p.metallized && !p.net) continue;
      const corners: PointNm[] = [
        { xNm: p.bounds.minXNm, yNm: p.bounds.minYNm },
        { xNm: p.bounds.maxXNm, yNm: p.bounds.minYNm },
        { xNm: p.bounds.maxXNm, yNm: p.bounds.maxYNm },
        { xNm: p.bounds.minXNm, yNm: p.bounds.maxYNm },
      ];
      const allInside = corners.every((c) => pointInOrOnPolygonNm(c, outerPoly));
      let minD = allInside ? minBoxToEdgesDistanceMm(p.bounds, outerEdges) : -0.01;
      for (const h of holeEdgeSets) {
        // Don't flag a component's own internal NPTH peg against its own pads unless overlapping
        const dHole = minBoxToEdgesDistanceMm(p.bounds, h.edges);
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < padWarn - 1e-4) {
        const isBlocker = minD < padDanger - 1e-4;
        // Board-edge connector copper pad is checked strictly at >= 0.20mm (no spurious warn between 0.20 and 0.30mm)
        if (!isBlocker && p.partIsEdgeConnector) continue;
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber}${p.partIsEdgeConnector ? '(板边连接器铜焊盘)' : ''} 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(isBlocker ? padDanger : padWarn).toFixed(2)}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: isBlocker ? 'blocker' : 'warn',
          ruleCode: 'jlc_pad_to_edge',
        });
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 103,
        code: 'jlc_copper_to_edge',
        item: '铜皮距板边与槽孔',
        actualValue:
          minCopperEdge === Infinity
            ? '无板内铜皮'
            : `最小铜皮距板边 ${Math.max(0, minCopperEdge).toFixed(3)}mm`,
        standardValue: `走线≥${lineDanger.toFixed(2)}mm, 焊盘≥${padDanger.toFixed(2)}mm, 过孔≥${viaDanger.toFixed(2)}mm (允许板边连接器外壳探出)`,
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S4: jlc_assembly_and_ipc2152 (same-side body collision, assembly_clearances, assembly_sides, IPC-2152 power-rail neck width)
  {
    const violations: ViolationCoord[] = [];
    const activeParts = scene.parts.filter((p) => p.addIntoBom !== false);
    const bodyCollisionDangerMm = 0.15;
    const bodyCollisionWarnMm = Math.max(0.2, calibration.comp2comp.dangerMm);
    const c2cDangerRatio = calibration.c2c_size_ratio.danger;

    // 4a. Same-side component body collision (<0.15mm blocker, <0.20mm / c2c_size ratio warn)
    for (let i = 0; i < activeParts.length; i++) {
      const a = activeParts[i];
      const aw = nmToMm(a.bounds.maxXNm - a.bounds.minXNm);
      const ah = nmToMm(a.bounds.maxYNm - a.bounds.minYNm);
      for (let j = i + 1; j < activeParts.length; j++) {
        const b = activeParts[j];
        if (a.layer !== b.layer) continue;
        const gap = boxToBoxGapMm(a.bounds, b.bounds);
        const bw = nmToMm(b.bounds.maxXNm - b.bounds.minXNm);
        const bh = nmToMm(b.bounds.maxYNm - b.bounds.minYNm);
        const maxRefSpan = Math.max(aw, ah, bw, bh, 1);
        const inflationRatio = gap / maxRefSpan;
        if (gap < bodyCollisionDangerMm - 1e-4) {
          violations.push({
            x: round3(nmToMm((a.xNm + b.xNm) / 2)),
            y: round3(nmToMm((a.yNm + b.yNm) / 2)),
            id: `${a.id}:${b.id}`,
            ref: a.ref,
            reason: `同面器件体碰撞：${a.ref} ↔ ${b.ref} 间距 ${gap.toFixed(3)}mm < ${bodyCollisionDangerMm}mm${gap < 0 ? '(重叠)' : ''}`,
            type: 'component',
            locateType: 'Component',
            severity: 'blocker',
            ruleCode: 'jlc_body_collision',
          });
        } else if (gap < bodyCollisionWarnMm - 1e-4 && inflationRatio < c2cDangerRatio) {
          violations.push({
            x: round3(nmToMm((a.xNm + b.xNm) / 2)),
            y: round3(nmToMm((a.yNm + b.yNm) / 2)),
            id: `${a.id}:${b.id}`,
            ref: a.ref,
            reason: `器件间距偏小(c2c_size)：${a.ref} ↔ ${b.ref} 间距 ${gap.toFixed(3)}mm < ${bodyCollisionWarnMm.toFixed(2)}mm`,
            type: 'component',
            locateType: 'Component',
            severity: 'warn',
            ruleCode: 'jlc_body_collision',
          });
        }
      }
    }

    // 4b. pcb-constraints.yaml `assembly_clearances`
    const mergedAssembly: Array<{ ref: string; edges: number[] }> = [
      ...(scene.assembly ?? []),
      ...(opts.constraints?.assembly_clearances ?? []).map((a) => ({ ref: a.ref, edges: [...a.edges_mm] })),
    ];
    if (mergedAssembly.length > 0) {
      const asmHolder = { assembly: mergedAssembly };
      for (const part of activeParts) {
        const zone = assemblyZone(asmHolder, part);
        if (!zone) continue;
        for (const other of activeParts) {
          if (other === part || other.layer !== part.layer) continue;
          const gap = boxToBoxGapMm(zone.bounds, other.bounds);
          if (gap < -1e-4) {
            violations.push({
              x: round3(nmToMm(other.xNm)),
              y: round3(nmToMm(other.yNm)),
              id: other.id,
              ref: other.ref,
              reason: `器件 ${other.ref} 侵入 ${part.ref} 已登记的装配留空区(侵入 ${Math.abs(gap).toFixed(2)}mm)`,
              type: 'component',
              locateType: 'Component',
              severity: 'blocker',
              ruleCode: 'jlc_assembly_clearance',
            });
          }
        }
      }
    }

    // 4c. pcb-constraints.yaml `assembly_sides === 'single_top'`
    if (opts.constraints?.assembly_sides === 'single_top') {
      for (const part of activeParts) {
        if (part.layer === 2) {
          violations.push({
            x: round3(nmToMm(part.xNm)),
            y: round3(nmToMm(part.yNm)),
            id: part.id,
            ref: part.ref,
            reason: `器件 ${part.ref} 位于背面(Bottom)，违反 pcb-constraints.yaml assembly_sides="single_top" 单面贴片约束`,
            type: 'component',
            locateType: 'Component',
            severity: 'blocker',
            ruleCode: 'jlc_assembly_single_top',
          });
        }
      }
    }

    // 4d. IPC-2152 power-rail neck-width check from pcb-brief.yaml & pcb-constraints.yaml
    //     - `constraints.net_rules[].width_mm` OVERRIDES `brief.nets[].trace_width_mm` (then max with real IPC-2152).
    //     - Short fanout neck segments (length <= 1.2mm connected to a fine-pitch IC pad with neighbor gap <= 0.40mm
    //       or pitch <= 0.65mm) that still satisfy real IPC-2152 current capacity degrade from `blocker` to `warn`.
    const powerNetReq = new Map<
      string,
      {
        currentMa?: number;
        briefWidthMm?: number;
        constraintWidthMm?: number;
        constraintMatchScore?: number;
        label: string;
      }
    >();
    for (const n of opts.brief?.nets ?? []) {
      const key = n.name.trim().toUpperCase();
      if (!key) continue;
      if (n.current_ma || n.trace_width_mm || n.signal_class === 'power_rail') {
        const prev = powerNetReq.get(key);
        powerNetReq.set(key, {
          currentMa: Math.max(prev?.currentMa ?? 0, n.current_ma ?? 0) || undefined,
          briefWidthMm: Math.max(prev?.briefWidthMm ?? 0, n.trace_width_mm ?? 0) || undefined,
          label: n.name,
        });
      }
    }

    const matchNetRuleScore = (netUpper: string, patRaw: string): number => {
      const pat = patRaw.trim().toUpperCase();
      if (!pat) return -1;
      if (pat === netUpper) return 10_000 + pat.length;
      if (pat.endsWith('*')) {
        const prefix = pat.slice(0, -1);
        if (prefix && netUpper.startsWith(prefix)) return 1_000 + prefix.length;
      }
      if (pat.startsWith('*')) {
        const suffix = pat.slice(1);
        if (suffix && netUpper.endsWith(suffix)) return 500 + suffix.length;
      }
      return -1;
    };

    const constraintRules = (opts.constraints?.net_rules ?? []).filter(
      (r) => r.net?.trim() && typeof r.width_mm === 'number' && Number.isFinite(r.width_mm) && r.width_mm > 0,
    );
    // Exact constraint rules create or override entries directly
    for (const r of constraintRules) {
      const pat = r.net.trim().toUpperCase();
      if (pat.includes('*')) continue;
      const prev = powerNetReq.get(pat);
      powerNetReq.set(pat, {
        currentMa: prev?.currentMa,
        briefWidthMm: prev?.briefWidthMm,
        constraintWidthMm: r.width_mm,
        constraintMatchScore: 10_000 + pat.length,
        label: prev?.label ?? r.net,
      });
    }
    // Wildcard constraint rules override brief entries (lower precedence than exact constraint rules)
    for (const r of constraintRules) {
      const pat = r.net.trim().toUpperCase();
      if (!pat.includes('*')) continue;
      const candidateKeys = new Set<string>([
        ...powerNetReq.keys(),
        ...tracks.map((t) => t.net.trim().toUpperCase()).filter(Boolean),
      ]);
      for (const netKey of candidateKeys) {
        const score = matchNetRuleScore(netKey, pat);
        if (score < 0) continue;
        const prev = powerNetReq.get(netKey);
        if ((prev?.constraintMatchScore ?? -1) >= score) continue;
        powerNetReq.set(netKey, {
          currentMa: prev?.currentMa,
          briefWidthMm: prev?.briefWidthMm,
          constraintWidthMm: r.width_mm,
          constraintMatchScore: score,
          label: prev?.label ?? tracks.find((t) => t.net.trim().toUpperCase() === netKey)?.net ?? netKey,
        });
      }
    }

    // Identify fine-pitch IC pads (multi-pin part >= 3 pads where a same-part neighbor pad has pitch <= 0.65mm or edge gap <= 0.40mm)
    const padsByRef = new Map<string, PadEntry[]>();
    for (const p of pads) {
      if (p.partDnp || !p.ref) continue;
      const list = padsByRef.get(p.ref);
      if (list) list.push(p);
      else padsByRef.set(p.ref, [p]);
    }
    const finePitchPadsByNet = new Map<string, PadEntry[]>();
    const allFinePitchPads: PadEntry[] = [];
    for (const refPads of padsByRef.values()) {
      if (refPads.length < 3) continue;
      for (let i = 0; i < refPads.length; i++) {
        const p = refPads[i];
        let isFinePitch = false;
        for (let j = 0; j < refPads.length; j++) {
          if (i === j) continue;
          const q = refPads[j];
          if (!padCoversCopperLayer(p.layer, q.layer) && !padCoversCopperLayer(q.layer, p.layer)) continue;
          const pitchMm = Math.hypot(p.xMm - q.xMm, p.yMm - q.yMm);
          if (pitchMm < 0.05) continue;
          const gapMm = boxToBoxGapMm(p.bounds, q.bounds);
          if (pitchMm <= 0.65 + 1e-4 || (gapMm >= -0.05 && gapMm <= 0.4 + 1e-4)) {
            isFinePitch = true;
            break;
          }
        }
        if (isFinePitch) {
          allFinePitchPads.push(p);
          const pk = p.net.trim().toUpperCase();
          if (pk) {
            const arr = finePitchPadsByNet.get(pk);
            if (arr) arr.push(p);
            else finePitchPadsByNet.set(pk, [p]);
          }
        }
      }
    }

    const isShortFinePitchFanoutNeck = (t: TrackEntry, netKey: string, ipcWidthMm: number): boolean => {
      const lengthMm = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
      if (lengthMm > 1.2 + 1e-4) return false;
      // Must still satisfy real IPC-2152 current-carrying width floor
      if (ipcWidthMm > 0 && t.widthMm < ipcWidthMm - 0.005) return false;
      const candPads = finePitchPadsByNet.get(netKey);
      if (!candPads || candPads.length === 0) return false;
      const tol = t.widthMm / 2 + 0.08;
      for (const p of candPads) {
        if (!padCoversCopperLayer(p.layer, t.layer)) continue;
        const pMinX = nmToMm(p.bounds.minXNm);
        const pMinY = nmToMm(p.bounds.minYNm);
        const pMaxX = nmToMm(p.bounds.maxXNm);
        const pMaxY = nmToMm(p.bounds.maxYNm);
        const d1 = pointToBoxDistanceMm(t.x1, t.y1, pMinX, pMinY, pMaxX, pMaxY);
        const d2 = pointToBoxDistanceMm(t.x2, t.y2, pMinX, pMinY, pMaxX, pMaxY);
        if (d1 <= tol || d2 <= tol) return true;
      }
      return false;
    };

    const tempRiseC = opts.ambient_temp_rise_c ?? 10;
    for (const [netKey, req] of powerNetReq.entries()) {
      const netTracks = tracks.filter((t) => t.net.trim().toUpperCase() === netKey);
      if (netTracks.length === 0) continue;
      const overrideWidth = req.constraintWidthMm ?? req.briefWidthMm ?? 0;

      // Track worst blocker and worst warn separately so a fine-pitch fanout neck never masks a trunk blocker
      let worstBlocker: { track: TrackEntry; required: number } | null = null;
      let worstWarn: { track: TrackEntry; required: number; finePitchNeck: boolean } | null = null;

      for (const t of netTracks) {
        const isInternal = t.layer >= 15;
        const oz = isInternal ? innerCopperOz : outerCopperOz;
        const ipcWidth = req.currentMa ? ipc2152MinTraceWidthMm(req.currentMa, oz, isInternal, tempRiseC) : 0;
        const required = Math.max(overrideWidth, ipcWidth);
        if (required <= 0) continue;
        if (t.widthMm < required - 0.005) {
          const ratio = t.widthMm / required;
          const finePitchNeck = isShortFinePitchFanoutNeck(t, netKey, ipcWidth);
          const segSev: DfmSeverity = ratio < 0.85 && !finePitchNeck ? 'blocker' : 'warn';
          if (segSev === 'blocker') {
            if (!worstBlocker || ratio < worstBlocker.track.widthMm / Math.max(worstBlocker.required, 1e-6)) {
              worstBlocker = { track: t, required };
            }
          } else {
            if (!worstWarn || ratio < worstWarn.track.widthMm / Math.max(worstWarn.required, 1e-6)) {
              worstWarn = { track: t, required, finePitchNeck };
            }
          }
        }
      }
      const chosen = worstBlocker
        ? { track: worstBlocker.track, required: worstBlocker.required, sev: 'blocker' as DfmSeverity, finePitchNeck: false }
        : worstWarn
          ? { track: worstWarn.track, required: worstWarn.required, sev: 'warn' as DfmSeverity, finePitchNeck: worstWarn.finePitchNeck }
          : null;
      if (chosen && chosen.required > 0) {
        const currStr = req.currentMa ? `${req.currentMa}mA IPC-2152(ΔT=${tempRiseC}°C)` : 'net_rules';
        const neckNote = chosen.finePitchNeck ? '（细间距IC短扇出颈缩段，满足IPC-2152载流，自动降级warn）' : '';
        violations.push({
          x: round3((chosen.track.x1 + chosen.track.x2) / 2),
          y: round3((chosen.track.y1 + chosen.track.y2) / 2),
          id: chosen.track.id,
          net: req.label,
          reason: `电源/载流网络 ${req.label} 颈缩线宽 ${chosen.track.widthMm.toFixed(3)}mm < 要求 ${chosen.required.toFixed(3)}mm (${currStr})${neckNote}`,
          type: 'line',
          locateType: 'Line',
          severity: chosen.sev,
          ruleCode: 'jlc_ipc2152_neck_width',
        });
      }
    }
    void allFinePitchPads;

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 104,
        code: 'jlc_assembly_and_ipc2152',
        item: '装配碰撞与IPC2152载流',
        actualValue:
          violations.length === 0
            ? '装配间距、单面约束与电源载流线宽均满足要求'
            : `检出 ${violations.length} 处装配/载流异常`,
        standardValue: '同面器件间距≥0.15mm，满足装配留空/单面约束与 IPC-2152 载流线宽',
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S5: smd_between_pads_trace (ban "盘中线" — traces cutting through the narrow inter-pad belly of 2-pin SMD parts)
  {
    const violations: ViolationCoord[] = [];
    const seenPair = new Set<string>();
    const segIntersectsBoxMm = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      minX: number,
      minY: number,
      maxX: number,
      maxY: number,
    ): boolean => {
      if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) return false;
      if (Math.max(y1, y2) < minY || Math.min(y1, y2) > maxY) return false;
      if ((x1 >= minX && x1 <= maxX && y1 >= minY && y1 <= maxY) || (x2 >= minX && x2 <= maxX && y2 >= minY && y2 <= maxY)) {
        return true;
      }
      const dx = x2 - x1;
      const dy = y2 - y1;
      let t0 = 0;
      let t1 = 1;
      const checks: Array<[number, number]> = [
        [-dx, x1 - minX],
        [dx, maxX - x1],
        [-dy, y1 - minY],
        [dy, maxY - y1],
      ];
      for (const [p, q] of checks) {
        if (p === 0) {
          if (q < 0) return false;
        } else {
          const r = q / p;
          if (p < 0) {
            if (r > t1) return false;
            if (r > t0) t0 = r;
          } else {
            if (r < t0) return false;
            if (r < t1) t1 = r;
          }
        }
      }
      return t0 <= t1;
    };

    for (const part of scene.parts) {
      const gap = computeTwoPinSmdBodyGapNm(part);
      if (!gap) continue;
      const kb = gap.keepoutBox;
      const minX = nmToMm(kb.minXNm);
      const minY = nmToMm(kb.minYNm);
      const maxX = nmToMm(kb.maxXNm);
      const maxY = nmToMm(kb.maxYNm);
      for (const tr of tracks) {
        if (tr.layer !== gap.layer) continue;
        if (!segIntersectsBoxMm(tr.x1, tr.y1, tr.x2, tr.y2, minX, minY, maxX, maxY)) continue;
        const dedup = `${part.ref}|${tr.net}|${tr.layer}`;
        if (seenPair.has(dedup)) continue;
        seenPair.add(dedup);
        violations.push({
          x: round3((minX + maxX) * 0.5),
          y: round3((minY + maxY) * 0.5),
          id: tr.id,
          ref: part.ref,
          net: tr.net || undefined,
          reason: `盘中线违规：走线 ${tr.net || tr.id}（L${tr.layer}）直接穿过两脚贴片器件 ${part.ref} 两焊盘正中间（易致阻焊桥失效/连锡/立碑风险），请拆线绕行器件外侧或换层`,
          type: 'line',
          locateType: 'Line',
          severity: 'blocker',
          ruleCode: 'smd_between_pads_trace',
        });
      }
    }

    results.push(
      attachDescription({
        number: 105,
        code: 'smd_between_pads_trace',
        item: '禁止贴片两焊盘间穿线（盘中线）',
        actualValue:
          violations.length === 0
            ? '无走线穿越两脚贴片器件两焊盘之间'
            : `检出 ${violations.length} 处走线穿越两脚贴片两焊盘之间（盘中线）`,
        standardValue: '禁止铜线穿过 0201~1210/SOD/SMA 等两脚 SMD 器件两焊盘正中间',
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S6: jlc_via_to_drill_clearance (mechanical hole-wall-to-hole-wall & copper-edge clearance between
  // vias and PTH/slot pads, NPTH mounting holes, board cutouts, and adjacent vias — EVEN ON SAME NET!)
  {
    const violations: ViolationCoord[] = [];
    const seen = new Set<string>();
    const minRoundDrillWallBlocker = Math.max(0.25, calibration.pth_2_pth.dangerMm);
    const minRoundDrillWallWarn = Math.max(0.4, calibration.pth_2_pth.okMm);
    const minSlotDrillWallBlocker = 0.35;
    const minSlotDrillWallWarn = 0.5;
    const minSlotCopperBlocker = 0.15;
    const minVia2ViaWallBlocker = Math.max(0.2, calibration.pth_2_pth.dangerMm);
    const minVia2ViaWallWarn = Math.max(0.25, calibration.pth_2_pth.okMm);

    interface DrillTargetMm {
      label: string;
      ref?: string;
      net?: string;
      isSlotOrLarge: boolean;
      holeMinX: number;
      holeMinY: number;
      holeMaxX: number;
      holeMaxY: number;
      cuMinX: number;
      cuMinY: number;
      cuMaxX: number;
      cuMaxY: number;
    }

    const drillTargets: DrillTargetMm[] = [];
    for (const p of pads) {
      if (p.partDnp || !p.isDrilled) continue;
      let holeW = p.holeWidthMm > 0 ? p.holeWidthMm : Math.max(0.3, p.widthMm - 0.4);
      let holeH = p.holeHeightMm > 0 ? p.holeHeightMm : holeW;
      const cuW = nmToMm(p.bounds.maxXNm - p.bounds.minXNm);
      const cuH = nmToMm(p.bounds.maxYNm - p.bounds.minYNm);
      if (Math.abs(holeW - holeH) > 0.02 && cuW > 0 && cuH > 0) {
        if ((holeW > holeH) !== (cuW > cuH)) {
          const tmp = holeW;
          holeW = holeH;
          holeH = tmp;
        }
      }
      const isSlotOrLarge = p.isSlot || Math.max(holeW, holeH) >= 1.2 || Math.max(cuW, cuH) >= 2.0;
      drillTargets.push({
        label: `${p.ref}.${p.pinNumber}${isSlotOrLarge ? '(槽孔/大通孔)' : '(通孔)'}`,
        ref: p.ref,
        net: p.net || undefined,
        isSlotOrLarge,
        holeMinX: p.xMm - holeW / 2,
        holeMaxX: p.xMm + holeW / 2,
        holeMinY: p.yMm - holeH / 2,
        holeMaxY: p.yMm + holeH / 2,
        cuMinX: nmToMm(p.bounds.minXNm),
        cuMinY: nmToMm(p.bounds.minYNm),
        cuMaxX: nmToMm(p.bounds.maxXNm),
        cuMaxY: nmToMm(p.bounds.maxYNm),
      });
    }

    for (const part of scene.parts) {
      if (part.addIntoBom === false) continue;
      for (const h of part.holes ?? []) {
        if (h.kind === 'copper') continue;
        const minX = nmToMm(h.bounds.minXNm);
        const minY = nmToMm(h.bounds.minYNm);
        const maxX = nmToMm(h.bounds.maxXNm);
        const maxY = nmToMm(h.bounds.maxYNm);
        const w = maxX - minX;
        const hh = maxY - minY;
        if (w < 0.05 && hh < 0.05) continue;
        const isSlotOrLarge = h.kind === 'slot' || Math.abs(w - hh) > 0.02 || Math.max(w, hh) >= 1.2;
        drillTargets.push({
          label: `${part.ref}(${h.kind})`,
          ref: part.ref,
          net: h.net || undefined,
          isSlotOrLarge,
          holeMinX: minX,
          holeMinY: minY,
          holeMaxX: maxX,
          holeMaxY: maxY,
          cuMinX: minX,
          cuMinY: minY,
          cuMaxX: maxX,
          cuMaxY: maxY,
        });
      }
    }

    const cutoutEdges: LineSegment[] = [];
    for (const bh of scene.boardHoles ?? []) {
      cutoutEdges.push(...buildLoopEdgesMm(bh));
    }

    let minWallActual = Infinity;
    for (const v of vias) {
      const hr = v.holeMm / 2;
      const vr = v.diameterMm / 2;
      for (const dt of drillTargets) {
        const wallGap =
          pointToBoxDistanceMm(v.xMm, v.yMm, dt.holeMinX, dt.holeMinY, dt.holeMaxX, dt.holeMaxY) - hr;
        const cuGap =
          pointToBoxDistanceMm(v.xMm, v.yMm, dt.cuMinX, dt.cuMinY, dt.cuMaxX, dt.cuMaxY) - vr;
        if (wallGap < minWallActual) minWallActual = wallGap;
        const blockerWall = dt.isSlotOrLarge ? minSlotDrillWallBlocker : minRoundDrillWallBlocker;
        const warnWall = dt.isSlotOrLarge ? minSlotDrillWallWarn : minRoundDrillWallWarn;
        const copperTooTight = dt.isSlotOrLarge ? cuGap < minSlotCopperBlocker - 1e-4 : cuGap < 0.08 - 1e-4;
        if (wallGap < warnWall - 1e-4 || copperTooTight) {
          const key = `${v.id}|${dt.label}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const isBlocker = wallGap < blockerWall - 1e-4 || copperTooTight;
          const sameNetNote = v.net && dt.net && v.net === dt.net ? '（虽为同网，机械钻孔/铣槽仍须留足孔壁净距防破孔，或直接连到该通孔焊盘无需另打过孔）' : '';
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            ref: dt.ref,
            net: v.net || dt.net || undefined,
            reason: `过孔 ${v.id}(Ø${v.holeMm.toFixed(2)}/${v.diameterMm.toFixed(2)}mm) 距 ${dt.label} 过近：孔壁净距 ${Math.max(0, wallGap).toFixed(3)}mm（要求≥${warnWall.toFixed(2)}mm）、铜环净距 ${Math.max(0, cuGap).toFixed(3)}mm${sameNetNote}`,
            type: 'via',
            locateType: 'Via',
            severity: isBlocker ? 'blocker' : 'warn',
            ruleCode: 'jlc_via_to_drill_clearance',
          });
        }
      }

      if (cutoutEdges.length > 0) {
        const cutGap = minPointToEdgesDistanceMm({ x: v.xMm, y: v.yMm }, cutoutEdges) - hr;
        if (cutGap < minWallActual) minWallActual = cutGap;
        if (cutGap < minSlotDrillWallWarn - 1e-4) {
          const isBlocker = cutGap < minSlotDrillWallBlocker - 1e-4;
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            net: v.net || undefined,
            reason: `过孔 ${v.id} 孔壁距板内挖槽/开孔仅 ${Math.max(0, cutGap).toFixed(3)}mm < ${minSlotDrillWallWarn.toFixed(2)}mm（铣槽易崩边破孔）`,
            type: 'via',
            locateType: 'Via',
            severity: isBlocker ? 'blocker' : 'warn',
            ruleCode: 'jlc_via_to_drill_clearance',
          });
        }
      }
    }

    // Via-to-via drill wall clearance (even same-net vias!)
    for (let i = 0; i < vias.length; i++) {
      const a = vias[i];
      for (let j = i + 1; j < vias.length; j++) {
        const b = vias[j];
        const centerDist = Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm);
        const wallGap = centerDist - a.holeMm / 2 - b.holeMm / 2;
        if (wallGap < minWallActual) minWallActual = wallGap;
        if (wallGap < minVia2ViaWallWarn - 1e-4) {
          const isBlocker = wallGap < minVia2ViaWallBlocker - 1e-4;
          violations.push({
            x: round3((a.xMm + b.xMm) / 2),
            y: round3((a.yMm + b.yMm) / 2),
            id: a.id,
            net: a.net || b.net || undefined,
            reason: `过孔 ${a.id} 与 ${b.id} 孔壁净距仅 ${Math.max(0, wallGap).toFixed(3)}mm < ${minVia2ViaWallWarn.toFixed(2)}mm（钻孔易破孔/连孔）`,
            type: 'via',
            locateType: 'Via',
            severity: isBlocker ? 'blocker' : 'warn',
            ruleCode: 'jlc_via_to_drill_clearance',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 106,
        code: 'jlc_via_to_drill_clearance',
        item: '过孔距钻孔/槽孔/安装孔净距',
        actualValue:
          violations.length === 0
            ? minWallActual < Infinity
              ? `最小孔壁净距 ${minWallActual.toFixed(3)}mm，全部安全`
              : '无过孔/钻孔邻接风险'
            : `检出 ${violations.length} 处过孔距钻孔/槽孔过近（最小孔壁距 ${Math.max(0, minWallActual).toFixed(3)}mm）`,
        standardValue: `过孔孔壁距圆通孔≥${minRoundDrillWallWarn.toFixed(2)}mm / 距槽孔及大钻孔≥${minSlotDrillWallWarn.toFixed(2)}mm（同网亦须避让）`,
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

/**
 * Pure, deterministic, zero-GUI-dialog evaluator running all 18 official JLCPCB PCB DFM checks,
 * 7 official SMT DFM checks (when `include_smt !== false`), optional same-net pad spacing check,
 * and 4 JLC-DFM calibrated supplemental checks directly on a `Scene` snapshot.
 */
