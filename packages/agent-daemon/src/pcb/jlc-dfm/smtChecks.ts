// Extracted from jlcOrderDfmCore.ts
import type { Scene } from '../scene.js';
import { type CheckResult, SMT_STANDARDS, type SmtStandard, type ViolationCoord, attachDescription, isPackageSmaller, normalizeEiaPackage } from './standards.js';
import { nmToMm, round3, segmentDistance } from './geometry.js';
import { type PadEntry, fitsDimensionPair, isBgaPart, padsShareOuterLayer } from './sceneExtract.js';

function minPairDistanceMmByLayer(coords: Array<{ xMm: number; yMm: number; layer: number }>): number {
  let minD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      if (coords[i].layer !== coords[j].layer) continue;
      const d = Math.hypot(coords[i].xMm - coords[j].xMm, coords[i].yMm - coords[j].yMm);
      if (d > 1e-4 && d < minD) minD = d;
    }
  }
  return minD;
}

function minPairDistanceMm(coords: Array<{ xMm: number; yMm: number }>): number {
  let minD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      const d = Math.hypot(coords[i].xMm - coords[j].xMm, coords[i].yMm - coords[j].yMm);
      if (d > 1e-4 && d < minD) minD = d;
    }
  }
  return minD;
}

export function run7SmtChecks(
  scene: Scene,
  smtStdKey: SmtStandard,
  layerCount: number,
  boardWidthMm: number,
  boardHeightMm: number,
  boardThicknessMm: number,
  pads: PadEntry[],
): CheckResult[] {
  const smtStd = SMT_STANDARDS[smtStdKey];
  const results: CheckResult[] = [];
  const boardCenterX = round3(nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2));
  const boardCenterY = round3(nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2));

  // SMT #1 焊接面
  {
    let hasTop = false;
    let hasBot = false;
    const bottomSmdRefs = new Set<string>();
    for (const p of pads) {
      if (p.partDnp) continue;
      if (p.layer === 1) hasTop = true;
      else if (p.layer === 2) {
        hasBot = true;
        bottomSmdRefs.add(p.ref);
      }
    }
    const isDual = hasTop && hasBot;
    const supportDual = smtStd.solderingSides.includes('both');
    const actual = isDual ? 'TOP + BOT（双面）' : hasTop ? 'TOP（单面）' : hasBot ? 'BOT（单面）' : '无贴片焊盘';
    const fail = isDual && !supportDual;
    const violations: ViolationCoord[] = fail
      ? [...bottomSmdRefs].slice(0, 12).map((ref) => {
          const part = scene.parts.find((pt) => pt.ref === ref);
          return {
            x: part ? round3(nmToMm(part.xNm)) : boardCenterX,
            y: part ? round3(nmToMm(part.yNm)) : boardCenterY,
            id: part?.id ?? ref,
            ref,
            reason: `SMT ${smtStd.name}仅支持单面贴片，器件 ${ref} 位于背面 (BOT)`,
            type: 'component',
            severity: 'blocker',
          };
        })
      : [];
    results.push(
      attachDescription({
        number: 1,
        code: 'jlc_smt_soldering_sides',
        item: '焊接面',
        actualValue: actual,
        standardValue: supportDual ? '支持双面' : '仅支持单面',
        result: fail ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #2 层数
  {
    const ok = smtStd.layerCounts.length === 0 || smtStd.layerCounts.includes(layerCount);
    results.push(
      attachDescription({
        number: 2,
        code: 'jlc_smt_layer_count',
        item: '层数',
        actualValue: `${layerCount}层`,
        standardValue: `支持${smtStd.layerCounts.length > 0 ? smtStd.layerCounts.join('/') : '无限制'}层`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: 'smt_layers',
                  reason: `SMT ${smtStd.name}仅支持 ${smtStd.layerCounts.join('/')} 层，当前为 ${layerCount} 层`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #3 板厚
  {
    const ok =
      boardThicknessMm >= smtStd.thicknessRange.min - 1e-6 &&
      boardThicknessMm <= smtStd.thicknessRange.max + 1e-6;
    results.push(
      attachDescription({
        number: 3,
        code: 'jlc_smt_board_thickness',
        item: '板厚',
        actualValue: `${boardThicknessMm}mm`,
        standardValue: `${smtStd.thicknessRange.min}-${smtStd.thicknessRange.max}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: 'smt_thickness',
                  reason: `板厚 ${boardThicknessMm}mm 超出 SMT ${smtStd.name}范围 (${smtStd.thicknessRange.min}-${smtStd.thicknessRange.max}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #4 纵横尺寸
  {
    const sr = smtStd.sizeRange;
    const ok = fitsDimensionPair(boardWidthMm, boardHeightMm, sr.minWidth, sr.minLength, sr.maxWidth, sr.maxLength);
    results.push(
      attachDescription({
        number: 4,
        code: 'jlc_smt_board_size',
        item: '纵横尺寸',
        actualValue: `${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm`,
        standardValue: `${sr.minWidth}x${sr.minLength} - ${sr.maxWidth}x${sr.maxLength}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: scene.outlineId || 'smt_board_size',
                  reason: `板框尺寸 ${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm 超出 SMT ${smtStd.name}范围 (${sr.minWidth}x${sr.minLength} ~ ${sr.maxWidth}x${sr.maxLength}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #5 最小封装
  {
    let smallestPkg: string | null = null;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false) continue;
      const fpText = `${part.name ?? ''} ${part.uniqueId ?? ''}`;
      const pkg = normalizeEiaPackage(fpText);
      if (!pkg) continue;
      if (smallestPkg === null || isPackageSmaller(pkg, smallestPkg)) smallestPkg = pkg;
      if (isPackageSmaller(pkg, smtStd.minPackage)) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} 封装 ${pkg} 小于 SMT ${smtStd.name}最小封装 ${smtStd.minPackage}`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 5,
        code: 'jlc_smt_min_package',
        item: '最小封装',
        actualValue: smallestPkg ?? '无贴片阻容封装',
        standardValue: `最小${smtStd.minPackage}`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #6 最小IC引脚间距 (不含 BGA)
  {
    let minPitch = Infinity;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false || part.pins.length < 4 || isBgaPart(part)) continue;
      const coords = part.pins.map((p) => ({ xMm: nmToMm(p.xNm), yMm: nmToMm(p.yNm), layer: p.layer }));
      const pitch = minPairDistanceMmByLayer(coords);
      if (!Number.isFinite(pitch)) continue;
      const pitchRounded = Math.round(pitch * 1000) / 1000;
      if (pitchRounded < minPitch) minPitch = pitchRounded;
      if (pitchRounded < smtStd.icPinPitchMin - 0.005) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} IC 引脚间距 ${pitchRounded.toFixed(3)}mm 小于 SMT ${smtStd.name}最小 ${smtStd.icPinPitchMin}mm`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 6,
        code: 'jlc_smt_ic_pin_pitch',
        item: '最小IC引脚间距',
        actualValue: Number.isFinite(minPitch) ? `最小${minPitch.toFixed(3)}mm` : '无IC器件',
        standardValue: `最小${smtStd.icPinPitchMin}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #7 BGA球径间距
  {
    let minPitch = Infinity;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false || !isBgaPart(part) || part.pins.length < 2) continue;
      const coords = part.pins.map((p) => ({ xMm: nmToMm(p.xNm), yMm: nmToMm(p.yNm) }));
      const rawPitch = minPairDistanceMm(coords);
      if (!Number.isFinite(rawPitch)) continue;
      // Round to 0.01mm matching official checker to prevent 0.499mm false positive on 0.50mm pitch BGA
      const pitch = Math.round(rawPitch * 100) / 100;
      if (pitch < minPitch) minPitch = pitch;
      if (pitch < smtStd.bgaPitchMin) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} BGA 球间距 ${pitch.toFixed(2)}mm 小于 SMT ${smtStd.name}最小 ${smtStd.bgaPitchMin}mm`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 7,
        code: 'jlc_smt_bga_pitch',
        item: 'BGA球径间距',
        actualValue: Number.isFinite(minPitch) ? `最小${minPitch.toFixed(2)}mm` : '无BGA器件',
        standardValue: `最小${smtStd.bgaPitchMin}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

/**
 * Same-net coplanar pad edge-to-edge spacing check using stadium/capsule geometry
 * (ported from `src/dfm/pad-spacing.ts`).
 */
export function runSameNetPadSpacingCheck(pads: PadEntry[], minSpacingMm: number): CheckResult {
  const groups = new Map<string, PadEntry[]>();
  for (const p of pads) {
    if (!p.net || p.widthMm <= 0 || p.heightMm <= 0) continue;
    const g = groups.get(p.net);
    if (g) g.push(p);
    else groups.set(p.net, [p]);
  }

  const violations: ViolationCoord[] = [];
  let minActual = Infinity;

  for (const grp of groups.values()) {
    for (let i = 0; i < grp.length; i++) {
      const a = grp[i];
      const ra = Math.min(a.widthMm, a.heightMm) / 2;
      const halfA = (Math.max(a.widthMm, a.heightMm) - Math.min(a.widthMm, a.heightMm)) / 2;
      const aLongX = a.widthMm >= a.heightMm;
      const uax = aLongX ? 1 : 0;
      const uay = aLongX ? 0 : 1;

      for (let j = i + 1; j < grp.length; j++) {
        const b = grp[j];
        if (!padsShareOuterLayer(a.layer, b.layer)) continue;
        const rb = Math.min(b.widthMm, b.heightMm) / 2;
        const halfB = (Math.max(b.widthMm, b.heightMm) - Math.min(b.widthMm, b.heightMm)) / 2;
        const dx = a.xMm - b.xMm;
        const dy = a.yMm - b.yMm;
        const reach = halfA + halfB + ra + rb + minSpacingMm;
        if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;

        let edge: number;
        if (halfA <= 1e-6 && halfB <= 1e-6) {
          edge = Math.hypot(dx, dy) - ra - rb;
        } else {
          const bLongX = b.widthMm >= b.heightMm;
          const ubx = bLongX ? 1 : 0;
          const uby = bLongX ? 0 : 1;
          edge =
            segmentDistance(
              a.xMm - uax * halfA,
              a.yMm - uay * halfA,
              a.xMm + uax * halfA,
              a.yMm + uay * halfA,
              b.xMm - ubx * halfB,
              b.yMm - uby * halfB,
              b.xMm + ubx * halfB,
              b.yMm + uby * halfB,
            ) -
            ra -
            rb;
        }

        if (edge < minActual) minActual = edge;
        if (edge < minSpacingMm - 1e-4) {
          violations.push({
            x: round3((a.xMm + b.xMm) / 2),
            y: round3((a.yMm + b.yMm) / 2),
            id: a.id,
            ref: a.ref,
            net: a.net,
            reason: `同网络(${a.net})焊盘间距 ${edge.toFixed(3)}mm < ${minSpacingMm}mm${edge < 0 ? '(重叠)' : ''} (${a.ref}.${a.pinNumber} ↔ ${b.ref}.${b.pinNumber})`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'warn',
          });
        }
      }
    }
  }

  return attachDescription({
    number: 1,
    code: 'jlc_same_net_pad_spacing',
    item: '同网络焊盘间距',
    actualValue:
      minActual === Infinity
        ? '无同网络同层焊盘对'
        : `最小 ${minActual.toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
    standardValue: `≥${minSpacingMm}mm(手动设置)`,
    result: violations.length > 0 ? 'error' : 'success',
    ...(violations.length > 0 ? { violations } : {}),
  });
}

// ----------------------------------------------------------------------------
