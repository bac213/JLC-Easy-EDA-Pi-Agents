// Extracted from jlcOrderDfmCore.ts
import type { Scene } from '../scene.js';
import { type CheckResult, type CheckResultType, JLC_MATERIAL_STANDARDS, JLC_SUPPORTED_MATERIALS, type MaterialStandard, SHARED_DFM_STANDARDS, type ViolationCoord, attachDescription, resolveMaxSize, resolveMinTrace, resolveOuterCopper, resolveSlotWithCopper, resolveViaSpec } from './standards.js';
import { boxToBoxGapMm, nmToMm, pointToLineSegmentDistance, round3, segmentDistance, segmentToBoxDistanceMm } from './geometry.js';
import type { JlcDfmRuleCalibration } from './ruleCalibration.js';
import { type LiveDfmCanvasMetadata, type PadEntry, type TrackEntry, type ViaEntry, fitsDimensionPair, padCoversCopperLayer } from './sceneExtract.js';

export function run18PcbChecks(
  scene: Scene,
  material: string,
  standard: MaterialStandard | undefined,
  layerCount: number,
  boardWidthMm: number,
  boardHeightMm: number,
  boardThicknessMm: number,
  outerCopperOz: number,
  innerCopperOz: number,
  pads: PadEntry[],
  vias: ViaEntry[],
  tracks: TrackEntry[],
  calibration: JlcDfmRuleCalibration,
  liveMeta?: LiveDfmCanvasMetadata,
): CheckResult[] {
  const results: CheckResult[] = [];

  // #1 板材类型
  {
    const ok = Boolean(standard);
    results.push(
      attachDescription({
        number: 1,
        code: 'jlc_pcb_material',
        item: '板材类型',
        actualValue: material,
        standardValue: JLC_SUPPORTED_MATERIALS.join(' / '),
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_material',
                  reason: `不支持的板材类型 "${material}"（支持：${JLC_SUPPORTED_MATERIALS.join(' / ')}）`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // Fallback standard to FR4 for subsequent numeric thresholds if custom material was unsupported
  const std = standard ?? JLC_MATERIAL_STANDARDS.FR4;

  // #2 层数
  {
    const ok = layerCount >= std.layerCount.min && layerCount <= std.layerCount.max;
    results.push(
      attachDescription({
        number: 2,
        code: 'jlc_pcb_layer_count',
        item: '层数',
        actualValue: `${layerCount}层`,
        standardValue: `${std.layerCount.min}-${std.layerCount.max}层`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_layers',
                  reason: `层数 ${layerCount} 超出 ${std.name} 支持范围 (${std.layerCount.min}-${std.layerCount.max}层)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #3 纵横尺寸
  {
    const maxSz = resolveMaxSize(std, layerCount);
    const ok =
      boardWidthMm > 0 &&
      boardHeightMm > 0 &&
      fitsDimensionPair(boardWidthMm, boardHeightMm, std.minSize.width, std.minSize.length, maxSz.width, maxSz.length);
    results.push(
      attachDescription({
        number: 3,
        code: 'jlc_pcb_board_size',
        item: '纵横尺寸',
        actualValue: `${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm`,
        standardValue: `${std.minSize.width}x${std.minSize.length} - ${maxSz.width}x${maxSz.length}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: scene.outlineId || 'board_outline',
                  reason: `板框尺寸 ${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm 超出 ${std.name} ${layerCount}层范围 (${std.minSize.width}x${std.minSize.length} ~ ${maxSz.width}x${maxSz.length}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #4 板厚
  {
    const ok = std.thicknessValues
      ? std.thicknessValues.some((v) => Math.abs(v - boardThicknessMm) <= 0.02)
      : boardThicknessMm >= std.thicknessRange.min - 1e-6 && boardThicknessMm <= std.thicknessRange.max + 1e-6;
    const stdVal =
      std.thicknessDescription ??
      (std.thicknessValues
        ? std.thicknessValues.map((v) => `${v}mm`).join(' / ')
        : `${std.thicknessRange.min}-${std.thicknessRange.max}mm`);
    results.push(
      attachDescription({
        number: 4,
        code: 'jlc_pcb_board_thickness',
        item: '板厚',
        actualValue: `${boardThicknessMm}mm`,
        standardValue: stdVal,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_thickness',
                  reason: `板厚 ${boardThicknessMm}mm 不符合 ${std.name} 工艺范围 (${stdVal})`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #5 外层铜厚
  {
    const allowedOuter = resolveOuterCopper(std, layerCount);
    const ok = allowedOuter.some((v) => Math.abs(v - outerCopperOz) <= 0.05);
    results.push(
      attachDescription({
        number: 5,
        code: 'jlc_pcb_outer_copper',
        item: '外层铜厚',
        actualValue: `${outerCopperOz}oz`,
        standardValue: `${allowedOuter.join('/')}oz`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'outer_copper',
                  reason: `外层铜厚 ${outerCopperOz}oz 不在 ${std.name} ${layerCount}层支持列表 (${allowedOuter.join('/')}oz)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #6 内层铜厚
  {
    if (layerCount <= 2) {
      results.push(
        attachDescription({
          number: 6,
          code: 'jlc_pcb_inner_copper',
          item: '内层铜厚',
          actualValue: '无内层',
          standardValue: '无内层',
          result: 'success',
        }),
      );
    } else {
      const allowedInner = std.innerCopperThickness ?? [0.5, 1, 2];
      const ok = allowedInner.some((v) => Math.abs(v - innerCopperOz) <= 0.05);
      results.push(
        attachDescription({
          number: 6,
          code: 'jlc_pcb_inner_copper',
          item: '内层铜厚',
          actualValue: `${innerCopperOz}oz`,
          standardValue: `${allowedInner.join('/')}oz`,
          result: ok ? 'success' : 'error',
          ...(ok
            ? {}
            : {
                violations: [
                  {
                    x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                    y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                    id: 'inner_copper',
                    reason: `内层铜厚 ${innerCopperOz}oz 不在 ${std.name} 支持列表 (${allowedInner.join('/')}oz)`,
                    type: 'board',
                    severity: 'blocker',
                  },
                ],
              }),
        }),
      );
    }
  }

  // #7 过孔类型
  {
    const supportsBlind = std.viaTypes.includes('blind');
    let through = 0;
    let blind = 0;
    let buried = 0;
    const violations: ViolationCoord[] = [];
    for (const v of vias) {
      if (v.kind === 'through') {
        through++;
      } else {
        if (v.kind === 'blind') blind++;
        else buried++;
        if (!supportsBlind) {
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            net: v.net || undefined,
            reason: `${v.kind === 'blind' ? '盲孔' : '埋孔'} 当前板材 ${std.name} 不支持`,
            type: 'via',
            locateType: 'Via',
            severity: 'blocker',
          });
        }
      }
    }
    const summaryParts: string[] = [];
    if (through > 0) summaryParts.push(`通孔 ${through}`);
    if (blind > 0) summaryParts.push(`盲孔 ${blind}`);
    if (buried > 0) summaryParts.push(`埋孔 ${buried}`);
    results.push(
      attachDescription({
        number: 7,
        code: 'jlc_pcb_via_type',
        item: '过孔类型',
        actualValue:
          summaryParts.length > 0
            ? `${summaryParts.join(' + ')}${violations.length > 0 ? ' (当前板材不支持盲埋孔)' : ''}`
            : '无过孔',
        standardValue: supportsBlind ? '通孔/盲埋孔' : '仅通孔',
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #8 钻孔直径 (包含过孔 + 圆孔焊盘)
  {
    const viaSpec = resolveViaSpec(std, layerCount);
    const isHdi = std.name === 'HDI板';
    let minD = viaSpec?.throughHole?.min ?? 0.15;
    const maxD = viaSpec?.throughHole?.max ?? 6.3;
    const supportsMicroHole = std.name === 'FR4' && layerCount >= 2 && layerCount <= 12 && boardThicknessMm <= 1.0;
    if (supportsMicroHole) minD = 0.1;

    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    let maxActual = -Infinity;
    let holeCount = 0;

    for (const v of vias) {
      if (v.holeMm <= 0) continue;
      holeCount++;
      minActual = Math.min(minActual, v.holeMm);
      maxActual = Math.max(maxActual, v.holeMm);
      const lo = isHdi ? (v.kind === 'blind' ? 0.075 : 0.15) : minD;
      const hi = isHdi ? (v.kind === 'blind' ? 0.15 : v.kind === 'buried' ? 0.55 : 6.3) : maxD;
      if (v.holeMm < lo - 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔钻孔直径 ${v.holeMm.toFixed(3)}mm 小于最小值 ${lo}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      } else if (v.holeMm > hi + 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔钻孔直径 ${v.holeMm.toFixed(3)}mm 大于最大值 ${hi}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      }
    }

    for (const p of pads) {
      if (!p.isDrilled || p.isSlot) continue;
      const d = p.holeWidthMm;
      if (d <= 0) continue;
      holeCount++;
      minActual = Math.min(minActual, d);
      maxActual = Math.max(maxActual, d);
      if (d < minD - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 钻孔直径 ${d.toFixed(3)}mm 小于最小值 ${minD}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      } else if (d > maxD + 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 钻孔直径 ${d.toFixed(3)}mm 大于最大值 ${maxD}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    const noteSuffix = std.drillNote ? ` (${std.drillNote})` : supportsMicroHole ? ' (≤1mm板厚支持0.1mm微孔)' : '';
    results.push(
      attachDescription({
        number: 8,
        code: 'jlc_pcb_hole_diameter',
        item: '钻孔直径',
        actualValue: holeCount === 0 ? '无钻孔' : `${minActual.toFixed(3)}-${maxActual.toFixed(3)}mm (${holeCount}孔)`,
        standardValue: `${minD}-${maxD}mm${noteSuffix}`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #9 过孔/焊盘外径 (排除 BGA 焊盘，归第17项)
  {
    const viaSpec = resolveViaSpec(std, layerCount);
    const minOuter = viaSpec?.minPadOuter ?? 0.25;
    const isHdi = std.name === 'HDI板';
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    let checked = 0;

    for (const v of vias) {
      if (v.diameterMm <= 0) continue;
      checked++;
      minActual = Math.min(minActual, v.diameterMm);
      const reqOuter = isHdi ? v.holeMm + (v.kind === 'through' ? 0.1 : 0.15) : minOuter;
      if (v.diameterMm < reqOuter - 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔外径 ${v.diameterMm.toFixed(3)}mm 小于最小值 ${reqOuter.toFixed(3)}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      }
    }

    for (const p of pads) {
      if (p.partIsBga) continue;
      const outer = Math.max(p.widthMm, p.heightMm);
      if (outer <= 0) continue;
      checked++;
      minActual = Math.min(minActual, outer);
      if (outer < minOuter - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 外径 ${outer.toFixed(3)}mm 小于最小值 ${minOuter}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    results.push(
      attachDescription({
        number: 9,
        code: 'jlc_pcb_via_pad_outer',
        item: '过孔/焊盘外径',
        actualValue: checked === 0 ? '无过孔/焊盘' : `最小${minActual.toFixed(3)}mm`,
        standardValue: isHdi ? '通孔≥内径+0.1mm / 盲埋孔≥内径+0.15mm' : `最小${minOuter}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #10 有铜槽孔
  {
    const slotSpec = resolveSlotWithCopper(std, layerCount);
    const minW = slotSpec?.width ?? 0.5;
    const minL = slotSpec?.length ?? 1.0;
    const violations: ViolationCoord[] = [];
    const slotSizes: string[] = [];

    for (const p of pads) {
      if (!p.isSlot || !p.metallized) continue;
      const sw = Math.min(p.holeWidthMm, p.holeHeightMm);
      const sl = Math.max(p.holeWidthMm, p.holeHeightMm);
      slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
      if (sw < minW - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `有铜槽孔 ${p.ref}.${p.pinNumber} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
      if (sl < minL - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `有铜槽孔 ${p.ref}.${p.pinNumber} 槽长 ${sl.toFixed(3)}mm 小于最小值 ${minL}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind !== 'slot' || !h.net) continue;
        const w = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
        const l = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
        const sw = Math.min(w, l);
        const sl = Math.max(w, l);
        slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
        const cx = nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2);
        const cy = nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2);
        if (sw < minW - 1e-4 || sl < minL - 1e-4) {
          violations.push({
            x: round3(cx),
            y: round3(cy),
            id: h.id,
            ref: part.ref,
            net: h.net,
            reason: `有铜槽孔 ${part.ref} (${sw.toFixed(3)}x${sl.toFixed(3)}mm) 小于最小 ${minW}x${minL}mm`,
            type: 'slot',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 10,
        code: 'jlc_pcb_slot_with_copper',
        item: '有铜槽孔',
        actualValue: slotSizes.length > 0 ? `${slotSizes.length}个(${slotSizes.slice(0, 4).join(', ')})` : '无槽孔',
        standardValue: `最小槽宽${minW}mm, 槽长${minL}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #11 无铜槽孔
  {
    const minW = std.slotWithoutCopperMinWidth;
    const violations: ViolationCoord[] = [];
    const slotSizes: string[] = [];

    for (const p of pads) {
      if (!p.isSlot || p.metallized) continue;
      const sw = Math.min(p.holeWidthMm, p.holeHeightMm);
      const sl = Math.max(p.holeWidthMm, p.holeHeightMm);
      slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
      if (sw < minW - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          reason: `无铜槽孔 ${p.ref}.${p.pinNumber} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
          type: 'pad',
          severity: 'blocker',
        });
      }
    }
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind !== 'slot' || h.net) continue;
        const w = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
        const l = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
        const sw = Math.min(w, l);
        const sl = Math.max(w, l);
        slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
        if (sw < minW - 1e-4) {
          violations.push({
            x: round3(nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2)),
            y: round3(nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2)),
            id: h.id,
            ref: part.ref,
            reason: `无铜槽孔 ${part.ref} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
            type: 'slot',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 11,
        code: 'jlc_pcb_slot_without_copper',
        item: '无铜槽孔',
        actualValue: slotSizes.length > 0 ? `${slotSizes.length}个(${slotSizes.slice(0, 4).join(', ')})` : '无槽孔',
        standardValue: `最小槽宽${minW}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #12 最小线宽
  const traceSpec = resolveMinTrace(std, outerCopperOz, layerCount);
  {
    const minWidth = traceSpec.width;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    for (const t of tracks) {
      if (t.widthMm <= 0) continue;
      if (t.widthMm < minActual) minActual = t.widthMm;
      if (t.widthMm < minWidth - 1e-4) {
        violations.push({
          x: round3((t.x1 + t.x2) / 2),
          y: round3((t.y1 + t.y2) / 2),
          id: t.id,
          net: t.net || undefined,
          reason: `线宽 ${t.widthMm.toFixed(3)}mm 小于最小值 ${minWidth}mm`,
          type: 'line',
          locateType: 'Line',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 12,
        code: 'jlc_pcb_min_trace_width',
        item: '最小线宽',
        actualValue: minActual === Infinity ? '无走线' : `最小${minActual.toFixed(3)}mm`,
        standardValue: std.traceSpecsByCopper
          ? `最小${minWidth}mm (${layerCount >= 3 ? '多层板' : '单双面板'}/${outerCopperOz}oz)`
          : `最小${minWidth}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #13 最小线距 (同层异网走线边到边距离)
  {
    const minSpacing = traceSpec.spacing;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    const byLayer = new Map<number, TrackEntry[]>();
    for (const t of tracks) {
      const list = byLayer.get(t.layer);
      if (list) list.push(t);
      else byLayer.set(t.layer, [t]);
    }
    for (const group of byLayer.values()) {
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        for (let j = i + 1; j < group.length; j++) {
          const b = group[j];
          if (a.net && b.net && a.net === b.net) continue;
          // Fast AABB prefilter
          if (
            a.maxX + minSpacing < b.minX ||
            b.maxX + minSpacing < a.minX ||
            a.maxY + minSpacing < b.minY ||
            b.maxY + minSpacing < a.minY
          ) {
            continue;
          }
          const centerDist = segmentDistance(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);
          const edgeGap = centerDist - (a.widthMm + b.widthMm) / 2;
          if (edgeGap < minActual) minActual = edgeGap;
          if (edgeGap < minSpacing - 1e-4) {
            violations.push({
              x: round3((a.x1 + a.x2 + b.x1 + b.x2) / 4),
              y: round3((a.y1 + a.y2 + b.y1 + b.y2) / 4),
              id: a.id,
              net: a.net || b.net || undefined,
              reason: `异网线距 ${Math.max(0, edgeGap).toFixed(3)}mm${edgeGap < 0 ? '(短路重叠)' : ''} 小于最小值 ${minSpacing}mm (${a.net || a.id} ↔ ${b.net || b.id})`,
              type: 'spacing',
              locateType: 'Line',
              severity: 'blocker',
            });
          }
        }
      }
    }
    results.push(
      attachDescription({
        number: 13,
        code: 'jlc_pcb_min_trace_spacing',
        item: '最小线距',
        actualValue:
          minActual === Infinity
            ? tracks.length < 2
              ? '无异网同层走线对'
              : `≥${minSpacing}mm`
            : `最小${Math.max(0, minActual).toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
        standardValue: `最小${minSpacing}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #14 焊盘/过孔到线间距 (异网同层)
  {
    const minPadLine = std.minPadToLineSpacing;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;

    for (const p of pads) {
      if (p.partIsBga) continue; // BGA pads checked in #17 with minBgaPadToLineSpacing
      const pMinX = nmToMm(p.bounds.minXNm);
      const pMinY = nmToMm(p.bounds.minYNm);
      const pMaxX = nmToMm(p.bounds.maxXNm);
      const pMaxY = nmToMm(p.bounds.maxYNm);
      for (const t of tracks) {
        if (!padCoversCopperLayer(p.layer, t.layer)) continue;
        if (p.net && t.net && p.net === t.net) continue;
        if (
          t.maxX + minPadLine < pMinX ||
          pMaxX + minPadLine < t.minX ||
          t.maxY + minPadLine < pMinY ||
          pMaxY + minPadLine < t.minY
        ) {
          continue;
        }
        const dBox = segmentToBoxDistanceMm({ x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 }, pMinX, pMinY, pMaxX, pMaxY);
        const gap = dBox - t.widthMm / 2;
        if (gap < minActual) minActual = gap;
        if (gap < minPadLine - 1e-4) {
          violations.push({
            x: round3(p.xMm),
            y: round3(p.yMm),
            id: p.id,
            ref: p.ref,
            net: t.net || p.net || undefined,
            reason: `焊盘 ${p.ref}.${p.pinNumber}(${p.net || '无网'}) 到异网走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于最小值 ${minPadLine}mm`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'blocker',
          });
        }
      }
    }

    for (const v of vias) {
      const vr = v.diameterMm / 2;
      for (const t of tracks) {
        if (v.net && t.net && v.net === t.net) continue;
        if (
          t.maxX + vr + minPadLine < v.xMm ||
          v.xMm + vr + minPadLine < t.minX ||
          t.maxY + vr + minPadLine < v.yMm ||
          v.yMm + vr + minPadLine < t.minY
        ) {
          continue;
        }
        const dCenter = pointToLineSegmentDistance({ x: v.xMm, y: v.yMm }, { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 });
        const gap = dCenter - vr - t.widthMm / 2;
        if (gap < minActual) minActual = gap;
        if (gap < minPadLine - 1e-4) {
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            net: v.net || t.net || undefined,
            reason: `过孔(${v.net || v.id}) 到异网走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于最小值 ${minPadLine}mm`,
            type: 'via',
            locateType: 'Via',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 14,
        code: 'jlc_pcb_pad_to_line_spacing',
        item: '焊盘/过孔到线间距',
        actualValue:
          minActual === Infinity
            ? tracks.length === 0
              ? '无走线'
              : `≥${minPadLine}mm`
            : `最小${Math.max(0, minActual).toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
        standardValue: `最小${minPadLine}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #15 有铜插件焊盘焊环
  {
    const isMulti = layerCount >= 3;
    const ideal = isMulti ? 0.2 : 0.25;
    const limit = isMulti ? 0.15 : 0.18;
    const violations: ViolationCoord[] = [];
    let minRing = Infinity;
    let count = 0;

    for (const p of pads) {
      if (!p.isDrilled || !p.metallized) continue;
      const holeRef = Math.min(p.holeWidthMm, p.holeHeightMm);
      const outerRef = Math.min(p.widthMm, p.heightMm);
      if (holeRef <= 0 || outerRef <= 0) continue;
      const ring = (outerRef - holeRef) / 2;
      count++;
      if (ring < minRing) minRing = ring;
      if (ring < ideal - 1e-4) {
        const isErr = ring < limit - 1e-4;
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: isErr
            ? `有铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于极限 ${limit}mm`
            : `有铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于建议 ${ideal}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: isErr ? 'blocker' : 'warn',
        });
      }
    }

    const resType: CheckResultType =
      count === 0 ? 'success' : minRing < limit - 1e-4 ? 'error' : minRing < ideal - 1e-4 ? 'warning' : 'success';
    results.push(
      attachDescription({
        number: 15,
        code: 'jlc_pcb_plugin_pad_ring_copper',
        item: '有铜插件焊盘焊环',
        actualValue: count === 0 ? '无插件焊盘' : `最小${minRing.toFixed(3)}mm`,
        standardValue: `建议≥${ideal} / 极限${limit}mm(${isMulti ? '多层板' : '双面板'})`,
        result: resType,
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #16 无铜插件焊盘焊环
  {
    const ideal = 0.45;
    const violations: ViolationCoord[] = [];
    let minRing = Infinity;
    let count = 0;

    for (const p of pads) {
      if (!p.isDrilled || p.metallized) continue;
      const holeRef = Math.min(p.holeWidthMm, p.holeHeightMm);
      const outerRef = Math.min(p.widthMm, p.heightMm);
      if (holeRef <= 0 || outerRef <= 0) continue;
      const ring = (outerRef - holeRef) / 2;
      // Pure mechanical NPTH mounting peg (no copper ring and no electrical net) is not a solder pad
      if (ring <= 0.01 && !p.net) continue;
      count++;
      if (ring < minRing) minRing = ring;
      if (ring < ideal - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `无铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于建议 ${ideal}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    results.push(
      attachDescription({
        number: 16,
        code: 'jlc_pcb_plugin_pad_ring_nocopper',
        item: '无铜插件焊盘焊环',
        actualValue: count === 0 ? '无无铜插件焊盘' : `最小${minRing.toFixed(3)}mm`,
        standardValue: `建议≥${ideal}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #17 BGA焊盘 (直径 >= 0.20mm error / >= 0.25mm shared standard warn, 且 BGA 焊盘到线间距)
  {
    const minHardDia = 0.2;
    const minRecDia = SHARED_DFM_STANDARDS.minBgaPadDiameter;
    const minBgaLine = layerCount >= 3 ? Math.min(0.09, std.minBgaPadToLineSpacing) : Math.max(0.1, std.minBgaPadToLineSpacing);
    const bgaPads = pads.filter((p) => p.partIsBga);
    const violations: ViolationCoord[] = [];
    let minDia = Infinity;
    let minLineGap = Infinity;

    for (const p of bgaPads) {
      const mx = Math.max(p.widthMm, p.heightMm);
      const mn = Math.min(p.widthMm, p.heightMm);
      const dia = mn > 0 && mx / mn > 2 ? mn : mx;
      if (dia <= 0) continue;
      if (dia < minDia) minDia = dia;
      if (dia < minHardDia - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 直径 ${dia.toFixed(3)}mm 小于极限 ${minHardDia}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      } else if (dia < minRecDia - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 直径 ${dia.toFixed(3)}mm 小于推荐 ${minRecDia}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'warn',
        });
      }

      const pr = dia / 2;
      for (const t of tracks) {
        if (!padCoversCopperLayer(p.layer, t.layer)) continue;
        if (p.net && t.net && p.net === t.net) continue;
        if (
          t.maxX + pr + minBgaLine < p.xMm ||
          p.xMm + pr + minBgaLine < t.minX ||
          t.maxY + pr + minBgaLine < p.yMm ||
          p.yMm + pr + minBgaLine < t.minY
        ) {
          continue;
        }
        const dCenter = pointToLineSegmentDistance({ x: p.xMm, y: p.yMm }, { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 });
        const gap = dCenter - pr - t.widthMm / 2;
        if (gap < minLineGap) minLineGap = gap;
        if (gap < minBgaLine - 1e-4) {
          violations.push({
            x: round3(p.xMm),
            y: round3(p.yMm),
            id: p.id,
            ref: p.ref,
            net: t.net || p.net || undefined,
            reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 到走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于 ${minBgaLine}mm`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'blocker',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    results.push(
      attachDescription({
        number: 17,
        code: 'jlc_pcb_bga_pad',
        item: 'BGA焊盘',
        actualValue:
          bgaPads.length === 0
            ? '无BGA焊盘'
            : `最小直径${minDia.toFixed(3)}mm${minLineGap < Infinity ? `, 最小到线${Math.max(0, minLineGap).toFixed(3)}mm` : ''}`,
        standardValue: `最小直径${minHardDia}mm(推荐≥${minRecDia}mm), 焊盘到线≥${minBgaLine}mm`,
        result: hasBlocker ? 'error' : violations.length > 0 ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #18 丝印字符 (字高/线宽 + 丝印压焊盘)
  {
    const minHeight = SHARED_DFM_STANDARDS.minStringHeight;
    const minStroke = SHARED_DFM_STANDARDS.minStringWidth;
    const ss2padDanger = calibration.ss2pad.dangerMm;
    const violations: ViolationCoord[] = [];
    let checkedText = 0;
    let minFontMm = Infinity;
    let minStrokeMm = Infinity;
    let silkOverPadCount = 0;

    if (liveMeta?.silkTexts && liveMeta.silkTexts.length > 0) {
      for (const st of liveMeta.silkTexts) {
        if (st.fontSizeMm <= 0) continue;
        checkedText++;
        minFontMm = Math.min(minFontMm, st.fontSizeMm);
        if (st.lineWidthMm > 0) minStrokeMm = Math.min(minStrokeMm, st.lineWidthMm);
        if (st.fontSizeMm < minHeight - 1e-4 || (st.lineWidthMm > 0 && st.lineWidthMm < minStroke - 1e-4)) {
          violations.push({
            x: round3(st.xMm),
            y: round3(st.yMm),
            id: st.id,
            reason: `丝印字符${st.text ? ` "${st.text}"` : ''} 高度${st.fontSizeMm.toFixed(3)}/粗细${st.lineWidthMm.toFixed(3)}mm 小于标准 ${minHeight}/${minStroke}mm`,
            type: 'string',
            locateType: 'String',
            severity: 'warn',
          });
        }
      }
    } else {
      for (const ink of scene.silk) {
        if (ink.type === 'String' || ink.type === 'Attribute') {
          const w = nmToMm(ink.bounds.maxXNm - ink.bounds.minXNm);
          const h = nmToMm(ink.bounds.maxYNm - ink.bounds.minYNm);
          const charHeight = Math.min(w, h);
          if (charHeight > 0) {
            checkedText++;
            minFontMm = Math.min(minFontMm, charHeight);
            if (charHeight < minHeight - 1e-4) {
              violations.push({
                x: round3(nmToMm((ink.bounds.minXNm + ink.bounds.maxXNm) / 2)),
                y: round3(nmToMm((ink.bounds.minYNm + ink.bounds.maxYNm) / 2)),
                id: ink.id,
                ref: ink.owner || undefined,
                reason: `丝印字符(${ink.owner || ink.id}) 外包高度 ${charHeight.toFixed(3)}mm 小于最小 ${minHeight}mm`,
                type: 'string',
                locateType: ink.type,
                severity: 'warn',
              });
            }
          }
        }
      }
    }

    // Silkscreen over exposed pads (same side: layer 3 -> top 1, layer 4 -> bottom 2)
    for (const ink of scene.silk) {
      const targetCopper = ink.layer === 4 ? 2 : 1;
      for (const p of pads) {
        if (p.partDnp) continue;
        if (!padCoversCopperLayer(p.layer, targetCopper)) continue;
        const gap = boxToBoxGapMm(ink.bounds, p.bounds);
        if (gap < ss2padDanger) {
          silkOverPadCount++;
          if (silkOverPadCount <= 25) {
            violations.push({
              x: round3(p.xMm),
              y: round3(p.yMm),
              id: ink.id,
              ref: p.ref,
              net: p.net || undefined,
              reason: `丝印(${ink.owner || ink.id}) 距焊盘 ${p.ref}.${p.pinNumber} 过近(${Math.max(0, gap).toFixed(3)}mm < ${ss2padDanger.toFixed(2)}mm，制板将被掏空)`,
              type: 'string',
              severity: 'warn',
            });
          }
          break;
        }
      }
    }

    const actualParts: string[] = [];
    if (checkedText > 0) {
      actualParts.push(
        `检查${checkedText}个字符,最小高度${minFontMm.toFixed(3)}${minStrokeMm < Infinity ? `/粗细${minStrokeMm.toFixed(3)}` : ''}mm`,
      );
    } else {
      actualParts.push('无丝印字符');
    }
    if (silkOverPadCount > 0) actualParts.push(`丝印压/近焊盘${silkOverPadCount}处`);

    results.push(
      attachDescription({
        number: 18,
        code: 'jlc_pcb_silkscreen',
        item: '丝印字符',
        actualValue: actualParts.join('；'),
        standardValue: `高度≥${minHeight}mm, 粗细≥${minStroke}mm, 距焊盘≥${SHARED_DFM_STANDARDS.minStringToCopperSpacing}mm`,
        result: violations.length > 0 ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

