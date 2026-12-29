// Extracted from schNeuralAdvisor.ts
import { getNeuralModelRegistry, type NeuralModelRegistry } from '../../ml/modelRegistry.js';
import { normalizeRotation90, transformLocalPoint, type SymbolGeometry } from '../edaGeometry.js';
import { ATTACH_SIDES, type AttachSide, EDA_UNIT_TO_MM, NET_POLICY_CLASSES, PIN_AXIS_CLASSES, type PinAxisIntent, SCH_NODE_FEAT_DIM, SCH_NODE_FEAT_DIM_V3, SCH_NUM_RELATIONS, SCH_PIN_SIDE_DIM, V4_SLOT_MAX_GRIDS, decodeSlotSpacingMm, sigmoid, softmax } from './schema.js';
import type { DraftBlockSummary, DraftComponentInput, DraftComponentPrior, DraftLayoutPrior, DraftNetInput, DraftNetPrior, InternalDraftComp, InternalDraftNet, WeaveRole } from './draftContracts.js';
import { buildDraftTensors } from './draftTensors.js';

export interface WeavePatternInfo {
  role: WeaveRole;
  anchorIdx?: number;
  anchorRef?: string;
  anchorPinNumber?: string;
  anchorPinSide?: AttachSide;
  pairIdx?: number;
  signalNet?: string;
  powerNet?: string;
}

export function pinSideAfterRotation(
  lx: number,
  ly: number,
  localRot: number | undefined,
  rot: 0 | 90 | 180 | 270,
): AttachSide {
  if (localRot !== undefined) {
    const r = normalizeRotation90(localRot + rot);
    if (r === 180) return 'L';
    if (r === 0) return 'R';
    if (r === 90) return 'T';
    return 'B';
  }
  const pt = transformLocalPoint(lx, ly, 0, 0, rot, false);
  if (Math.abs(pt.x) >= Math.abs(pt.y)) return pt.x < 0 ? 'L' : 'R';
  return pt.y >= 0 ? 'T' : 'B';
}

export function getLocalPinCoords2Pin(c: InternalDraftComp): [{ x: number; y: number }, { x: number; y: number }] | null {
  if (c.pins.length !== 2) return null;
  const [p0, p1] = c.pins;
  if (
    typeof p0.lx === 'number' &&
    typeof p0.ly === 'number' &&
    typeof p1.lx === 'number' &&
    typeof p1.ly === 'number' &&
    (Math.abs(p1.lx - p0.lx) > 0.1 || Math.abs(p1.ly - p0.ly) > 0.1)
  ) {
    return [
      { x: p0.lx, y: p0.ly },
      { x: p1.lx, y: p1.ly },
    ];
  }
  const defHoriz =
    c.defaultOrientation === 'horizontal' ||
    (c.defaultOrientation === undefined &&
      (p0.libSide === 'L' || p0.libSide === 'R' || c.libBodyWMm >= c.libBodyHMm));
  if (defHoriz) {
    return p0.libSide === 'R'
      ? [{ x: 20, y: 0 }, { x: -20, y: 0 }]
      : [{ x: -20, y: 0 }, { x: 20, y: 0 }];
  }
  return p0.libSide === 'B'
    ? [{ x: 0, y: -20 }, { x: 0, y: 20 }]
    : [{ x: 0, y: 20 }, { x: 0, y: -20 }];
}

/**
 * Extract local Weave schematic patterns (shunt decoupling, pull-up/pull-down,
 * voltage dividers, feedback bridges, LED/resistor series rail chains, and series passives)
 * directly ported & enhanced from `tools/pcb-sch-lab/src/sch_compiler.py`.
 */
export function extractWeavePatterns(
  comps: readonly InternalDraftComp[],
  nets: readonly InternalDraftNet[],
): Map<number, WeavePatternInfo> {
  const patterns = new Map<number, WeavePatternInfo>();
  const nC = comps.length;
  const netByName = new Map(nets.map((n) => [n.name, n]));

  const compSigNets: InternalDraftNet[][] = Array.from({ length: nC }, () => []);
  const compPwrNets: InternalDraftNet[][] = Array.from({ length: nC }, () => []);
  const compHasPwr = new Array<boolean>(nC).fill(false);
  const compHasGnd = new Array<boolean>(nC).fill(false);

  for (const net of nets) {
    for (const ci of net.compIndices) {
      if (ci < 0 || ci >= nC) continue;
      if (net.isGnd || net.isNegRail) {
        compHasGnd[ci] = true;
      } else if (net.isPower) {
        compHasPwr[ci] = true;
        compPwrNets[ci].push(net);
      } else {
        compSigNets[ci].push(net);
      }
    }
  }

  // Functional 2-terminal multi-pin leaves (e.g. 4-pin tactile switches SW1/SW2 with 1 signal net + GND/PWR):
  // never promote these to top-level IC anchors — keep them attached right on their signal pin branch!
  // Never misclassify 3-terminal transistors/MOSFETs (`Q`) or any active device touching >= 3 distinct nets!
  const isTwoTerminalLeafMultiPin = (ci: number): boolean => {
    const c = comps[ci];
    if (!c || c.pins.length < 3 || c.pins.length > 6) return false;
    if (c.category === 'IC' || c.category === 'CONN' || c.category === 'XTAL' || c.category === 'Q') return false;
    const distinctNetCount =
      compSigNets[ci].length + compPwrNets[ci].length + (compHasGnd[ci] ? 1 : 0);
    if (distinctNetCount > 2) return false;
    return compSigNets[ci].length === 1 && (compHasPwr[ci] || compHasGnd[ci]);
  };

  const multiPinIndices = comps
    .filter((c) => c.pins.length >= 3 && !isTwoTerminalLeafMultiPin(c.idx))
    .map((c) => c.idx);
  const multiPinSet = new Set(multiPinIndices);

  const findAnchorPinOnNet = (
    anchorIdx: number,
    netName: string,
  ): { pinNumber?: string; pinSide?: AttachSide } => {
    const anc = comps[anchorIdx];
    if (!anc) return {};
    const hit = anc.pins.find((p) => p.netName === netName);
    return hit ? { pinNumber: hit.number, pinSide: hit.libSide } : {};
  };

  // 1. Local & remote feedback bridges (2-pin R/C between two signal nets of an IC)
  for (const c of comps) {
    const ci = c.idx;
    if (c.pins.length !== 2 || (c.category !== 'R' && c.category !== 'C')) continue;
    if (compHasPwr[ci] || compHasGnd[ci] || compSigNets[ci].length !== 2) continue;
    const [n0, n1] = compSigNets[ci];
    const ics0 = n0.compIndices.filter((x) => multiPinSet.has(x));
    const ics1 = n1.compIndices.filter((x) => multiPinSet.has(x));
    const common = ics0.filter((x) => ics1.includes(x)).sort((a, b) => comps[b].pins.length - comps[a].pins.length);
    if (common.length > 0) {
      const anc = common[0];
      const ap = findAnchorPinOnNet(anc, n0.name);
      patterns.set(ci, {
        role: 'local_fb',
        anchorIdx: anc,
        anchorRef: comps[anc].ref,
        anchorPinNumber: ap.pinNumber,
        anchorPinSide: ap.pinSide ?? 'T',
        signalNet: n0.name,
      });
    }
  }

  // 2. Voltage dividers: (R_hi, R_lo) sharing midpoint connected to an IC pin
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length < 2 || net.compIndices.length > 4) continue;
    const rHi: number[] = [];
    const rLo: number[] = [];
    const ics: number[] = [];
    for (const ci of net.compIndices) {
      if (patterns.has(ci)) continue;
      const c = comps[ci];
      if (c.pins.length >= 3) {
        ics.push(ci);
      } else if (c.pins.length === 2 && c.category === 'R') {
        if (compHasGnd[ci] && !compHasPwr[ci]) rLo.push(ci);
        else if (compHasPwr[ci] && !compHasGnd[ci]) rHi.push(ci);
        else if (compSigNets[ci].length === 2) rHi.push(ci);
      }
    }
    if (rHi.length === 1 && rLo.length === 1 && ics.length === 1 && rHi[0] !== rLo[0]) {
      const anc = ics[0];
      // Do NOT misclassify a horizontal series gate resistor feeding a transistor/MOSFET (e.g. ENV_FILT -> R12 -> Q2.G
      // with R13 pull-down) as a vertical `divider_hi` stacked directly above `R13` — keep R12 as a clean horizontal
      // `series_passive` so R12.1 never sits between R12.2 and R13.1!
      const isTransistorSeriesGate = comps[anc]?.category === 'Q' && !compHasPwr[rHi[0]];
      if (!isTransistorSeriesGate) {
        const ap = findAnchorPinOnNet(anc, net.name);
        patterns.set(rHi[0], {
          role: 'divider_hi',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'R',
          pairIdx: rLo[0],
          signalNet: net.name,
        });
        patterns.set(rLo[0], {
          role: 'divider_lo',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'R',
          pairIdx: rHi[0],
          signalNet: net.name,
        });
      }
    }
  }

  // 3. Series-to-rail 2-part branch (e.g. VDD -> R3 -> LED_A -> D2 -> GND power indicator,
  //    or bus-driven LED/load array VDD -> R15..R20 -> LED_A1..6 -> D4..D9 -> LED_K high-fanout bus)
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length !== 2) continue;
    const [a, b] = net.compIndices;
    if (patterns.has(a) || patterns.has(b)) continue;
    if (comps[a].pins.length !== 2 || comps[b].pins.length !== 2) continue;
    const isBottomLeg = (ci: number): boolean => {
      if (compHasGnd[ci] && !compHasPwr[ci] && compSigNets[ci].length === 1) return true;
      // 2-pin diode/load whose other pin feeds a shared high-fanout bus (>= 5 parts, e.g. LED_K)
      if (!compHasPwr[ci] && !compHasGnd[ci] && compSigNets[ci].length === 2) {
        const otherSig = compSigNets[ci].find((sn) => sn.name !== net.name);
        if (otherSig && otherSig.compIndices.length >= 5) return true;
      }
      return false;
    };
    const aIsTop = compHasPwr[a] && !compHasGnd[a] && compSigNets[a].length === 1;
    const bIsBot = isBottomLeg(b);
    const bIsTop = compHasPwr[b] && !compHasGnd[b] && compSigNets[b].length === 1;
    const aIsBot = isBottomLeg(a);
    if (aIsTop && bIsBot) {
      patterns.set(a, { role: 'series_rail_top', pairIdx: b, signalNet: net.name, powerNet: compPwrNets[a][0]?.name });
      patterns.set(b, { role: 'series_rail_bottom', pairIdx: a, signalNet: net.name });
    } else if (bIsTop && aIsBot) {
      patterns.set(b, { role: 'series_rail_top', pairIdx: a, signalNet: net.name, powerNet: compPwrNets[b][0]?.name });
      patterns.set(a, { role: 'series_rail_bottom', pairIdx: b, signalNet: net.name });
    }
  }

  // 4. Shunt decoupling caps/TVS (across power & GND), pull-ups, pull-downs, and series passives
  for (const c of comps) {
    const ci = c.idx;
    if (patterns.has(ci) || c.pins.length !== 2) continue;

    if (compHasPwr[ci] && compHasGnd[ci]) {
      // Match to the multi-pin IC sharing the exact same power rail (prefer IC over CONN, then higher pin count)
      const myPwrNames = new Set(compPwrNets[ci].map((n) => n.name));
      let bestAnchor = -1;
      let bestScore = -1;
      let matchedPwrNet = compPwrNets[ci][0]?.name;

      const isTvsOrEsd =
        c.category === 'TVS' ||
        /TVS|ESD|SMBJ|SMAJ|PESD|PTVS|USBLC|SR05|TPD\dE/i.test(`${c.value} ${c.libId}`);

      for (const ancIdx of multiPinIndices) {
        const anc = comps[ancIdx];
        const shared = compPwrNets[ancIdx].find((n) => myPwrNames.has(n.name));
        if (!shared) continue;
        // ESD/TVS diodes belong right beside the external connector (CONN); decoupling caps belong beside ICs.
        const isIc = isTvsOrEsd
          ? anc.category === 'CONN'
            ? 1200
            : anc.category === 'IC'
              ? 800
              : 500
          : anc.category === 'IC'
            ? 1000
            : anc.category === 'CONN'
              ? 200
              : 500;
        const score = isIc + Math.min(200, anc.pins.length * 4);
        if (score > bestScore) {
          bestScore = score;
          bestAnchor = ancIdx;
          matchedPwrNet = shared.name;
        }
      }
      if (bestAnchor >= 0 && matchedPwrNet) {
        const ap = findAnchorPinOnNet(bestAnchor, matchedPwrNet);
        patterns.set(ci, {
          role: 'shunt_decouple',
          anchorIdx: bestAnchor,
          anchorRef: comps[bestAnchor].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          powerNet: matchedPwrNet,
        });
      }
      continue;
    }

    if ((compHasPwr[ci] || compHasGnd[ci]) && compSigNets[ci].length === 1) {
      const snet = compSigNets[ci][0];
      const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
      if (ancCands.length > 0) {
        ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
        const anc = ancCands[0];
        const ap = findAnchorPinOnNet(anc, snet.name);
        patterns.set(ci, {
          role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: snet.name,
          powerNet: compPwrNets[ci][0]?.name,
        });
      }
      continue;
    }

    if (!compHasPwr[ci] && !compHasGnd[ci] && compSigNets[ci].length >= 1) {
      // Series passive (R/L/FB/D/C) connected to a multi-pin anchor on one side.
      // Skip high-fanout bus nets (>= 5 components, e.g. LED_K feeding 6 LEDs from Q2) so a bus-fed
      // passive/LED array stays an independent array block decoupled by NetPort instead of bloating the driver IC block!
      let bestAnc = -1;
      let bestSig = '';
      for (const snet of compSigNets[ci]) {
        if (snet.compIndices.length >= 5) continue;
        const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
        if (ancCands.length > 0) {
          ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
          bestAnc = ancCands[0];
          bestSig = snet.name;
          break;
        }
      }
      if (bestAnc >= 0) {
        const ap = findAnchorPinOnNet(bestAnc, bestSig);
        patterns.set(ci, {
          role: 'series_passive',
          anchorIdx: bestAnc,
          anchorRef: comps[bestAnc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: bestSig,
        });
      }
    }
  }

  // 4b. Direct 1-hop leaf switches/shunts (e.g. 4-pin tactile switch directly on MCU GPIO + GND)
  //     and 2-hop series branch leaves (e.g. SW1 -> R6 -> U3.5, SW2 -> R8 -> U3.9, C11 -> R10/Y1 -> U1.10)
  for (const c of comps) {
    const ci = c.idx;
    if (patterns.has(ci)) continue;
    const isLeafMulti = isTwoTerminalLeafMultiPin(ci);
    if (!isLeafMulti && c.pins.length !== 2) continue;
    if (!(compHasPwr[ci] || compHasGnd[ci]) || compSigNets[ci].length !== 1) continue;

    const snet = compSigNets[ci][0];
    // 1-hop direct to primary multi-pin anchor (for leaf switches skipped by the 2-pin loop)
    if (isLeafMulti) {
      const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
      if (ancCands.length > 0) {
        ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
        const anc = ancCands[0];
        const ap = findAnchorPinOnNet(anc, snet.name);
        patterns.set(ci, {
          role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: snet.name,
          powerNet: compPwrNets[ci][0]?.name,
        });
        continue;
      }
    }

    // 2-hop: leaf attached through a series_passive or XTAL to a primary anchor
    const seriesPeers = snet.compIndices.filter((x) => {
      if (x === ci) return false;
      const xp = patterns.get(x);
      return Boolean(xp && xp.anchorIdx !== undefined && (xp.role === 'series_passive' || comps[x]?.category === 'XTAL'));
    });
    if (seriesPeers.length > 0) {
      // Prefer explicit series_passive resistor over crystal when both share the intermediate node
      seriesPeers.sort((a, b) => {
        const aIsRes = comps[a]?.category === 'R' ? 0 : 1;
        const bIsRes = comps[b]?.category === 'R' ? 0 : 1;
        return aIsRes - bIsRes || a - b;
      });
      const midIdx = seriesPeers[0];
      const midPat = patterns.get(midIdx)!;
      patterns.set(ci, {
        role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
        anchorIdx: midPat.anchorIdx,
        anchorRef: midPat.anchorRef,
        anchorPinNumber: midPat.anchorPinNumber,
        anchorPinSide: midPat.anchorPinSide,
        pairIdx: midIdx,
        signalNet: midPat.signalNet ?? snet.name,
        powerNet: compPwrNets[ci][0]?.name,
      });
    }
  }

  // Also tag multi-pin parts: crystals ('XTAL') attached to an IC become satellites of that IC;
  // other multi-pin parts are anchors / downstream ICs.
  for (const ancIdx of multiPinIndices) {
    if (patterns.has(ancIdx)) continue;
    const c = comps[ancIdx];
    if (c.category === 'XTAL') {
      // Attach crystal to the largest IC sharing its signal nets
      let bestIc = -1;
      let bestSig = '';
      for (const snet of compSigNets[ancIdx]) {
        const ics = snet.compIndices.filter((x) => x !== ancIdx && multiPinSet.has(x) && comps[x].category !== 'XTAL');
        if (ics.length > 0) {
          ics.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
          bestIc = ics[0];
          bestSig = snet.name;
          break;
        }
      }
      if (bestIc >= 0) {
        const ap = findAnchorPinOnNet(bestIc, bestSig);
        patterns.set(ancIdx, {
          role: 'downstream_ic',
          anchorIdx: bestIc,
          anchorRef: comps[bestIc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'L',
          signalNet: bestSig,
        });
        continue;
      }
    }
    patterns.set(ancIdx, {
      role: c.category === 'TVS' ? 'downstream_ic' : 'anchor',
    });
  }

  // If a load capacitor (shunt_pulldown) shares its signal net with a multi-pin crystal (XTAL), attach it directly to the crystal!
  for (const [ci, pinfo] of patterns.entries()) {
    if (pinfo.role !== 'shunt_pulldown' || !pinfo.signalNet || pinfo.pairIdx !== undefined) continue;
    const snet = netByName.get(pinfo.signalNet);
    if (!snet) continue;
    const xtalIdx = snet.compIndices.find((x) => x !== ci && comps[x]?.category === 'XTAL');
    if (xtalIdx !== undefined) {
      if (comps[xtalIdx].pins.length >= 3) {
        const ap = findAnchorPinOnNet(xtalIdx, pinfo.signalNet);
        patterns.set(ci, {
          ...pinfo,
          anchorIdx: xtalIdx,
          anchorRef: comps[xtalIdx].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'B',
        });
      } else {
        // 2-pin XTAL stays inside its IC's pin branch; pair load cap ONLY when it is on the far side of XTAL
        // (i.e. NOT already directly on the IC's signal net like C10 on XTAL_IN!)
        const xPat = patterns.get(xtalIdx);
        if (xPat?.anchorIdx !== undefined && pinfo.signalNet !== xPat.signalNet) {
          patterns.set(ci, {
            ...pinfo,
            anchorIdx: xPat.anchorIdx,
            anchorRef: xPat.anchorRef,
            anchorPinNumber: xPat.anchorPinNumber,
            anchorPinSide: xPat.anchorPinSide,
            pairIdx: xtalIdx,
            signalNet: xPat.signalNet ?? pinfo.signalNet,
          });
        }
      }
    }
  }

  // Silence unused lookup warning
  void netByName;
  return patterns;
}

/**
 * Symbol-invariant EasyEDA pose solver (G5 invariant in +X right / +Y up coordinates).
 * Uses real EasyEDA local pin coordinates and net power/GND roles to guarantee:
 *  - Vertical parts: Power pin strictly TOP (+Y), GND pin strictly BOTTOM (-Y)
 *  - Horizontal parts: Upstream pin LEFT (-X), downstream pin RIGHT (+X)
 */
function chooseSymbolInvariantPose(
  c: InternalDraftComp,
  axisIntent: PinAxisIntent,
  polFlip: boolean,
  pattern: WeavePatternInfo | undefined,
  netByName: ReadonlyMap<string, InternalDraftNet>,
  flowXByComp: readonly number[],
  bridgePreferVertical?: boolean,
): { rotation: 0 | 90 | 180 | 270; poseNote: string; polarityVerified: boolean } {
  if (c.pins.length !== 2) {
    // Orient functional 2-terminal leaf switches (e.g. 4-pin tactile buttons) so signal pins face their anchor/series resistor
    if (
      pattern &&
      (pattern.role === 'shunt_pulldown' || pattern.role === 'shunt_pullup') &&
      (pattern.anchorPinSide === 'L' || pattern.anchorPinSide === 'R')
    ) {
      const sigSides = new Set<AttachSide>();
      for (const sp of c.pins) {
        if (!sp.netName) continue;
        const n = netByName.get(sp.netName);
        if (n && !n.isPower && !n.isGnd && !n.isNegRail) sigSides.add(sp.libSide);
      }
      // On LEFT side of IC, signal pin should face RIGHT ('R') toward R_series/IC; if lib puts signal on 'L', flip 180°!
      if (pattern.anchorPinSide === 'L' && sigSides.has('L') && !sigSides.has('R')) {
        return { rotation: 180, poseNote: '按键水平翻转 180°（信号脚朝右对准支路，地脚朝左外引）', polarityVerified: true };
      }
      if (pattern.anchorPinSide === 'R' && sigSides.has('R') && !sigSides.has('L')) {
        return { rotation: 180, poseNote: '按键水平翻转 180°（信号脚朝左对准支路，地脚朝右外引）', polarityVerified: true };
      }
    }
    return { rotation: 0, poseNote: '多引脚器件保持默认正立 0°', polarityVerified: true };
  }

  const role = pattern?.role;
  let wantVertical: boolean;
  if (
    role === 'shunt_decouple' ||
    role === 'shunt_pullup' ||
    role === 'shunt_pulldown' ||
    role === 'divider_hi' ||
    role === 'divider_lo' ||
    role === 'series_rail_top' ||
    role === 'series_rail_bottom'
  ) {
    wantVertical = true;
  } else if (role === 'local_fb' || role === 'remote_fb' || role === 'series_passive') {
    wantVertical = Boolean(bridgePreferVertical);
  } else if (axisIntent === 'bridge_between_pins') {
    wantVertical = Boolean(bridgePreferVertical);
  } else {
    wantVertical =
      axisIntent === 'vertical_to_power_up' ||
      axisIntent === 'vertical_to_gnd_down' ||
      axisIntent === 'vertical_signal_flow';
  }

  const [p0, p1] = c.pins;
  const n0 = p0.netName ? netByName.get(p0.netName) : undefined;
  const n1 = p1.netName ? netByName.get(p1.netName) : undefined;
  const prioOf = (n: InternalDraftNet | undefined): number => {
    if (!n) return 0;
    if (n.isPower && !n.isNegRail) return 2;
    if (n.isGnd || n.isNegRail) return -2;
    return 0;
  };
  const pr0 = prioOf(n0);
  const pr1 = prioOf(n1);

  let pin0First: boolean;
  let polarityVerified = false;
  if (pr0 !== pr1) {
    pin0First = pr0 > pr1;
    polarityVerified = true;
  } else if (!wantVertical && n0 && n1) {
    // Horizontal signal component: lower mean neighbor flow_rank_x goes LEFT
    const meanFlow = (n: InternalDraftNet): number => {
      const peers = n.compIndices.filter((x) => x !== c.idx);
      if (peers.length === 0) return 0.5;
      return peers.reduce((s, x) => s + (flowXByComp[x] ?? 0.5), 0) / peers.length;
    };
    const f0 = meanFlow(n0);
    const f1 = meanFlow(n1);
    pin0First = Math.abs(f0 - f1) > 0.03 ? f0 < f1 : !polFlip;
    polarityVerified = Math.abs(f0 - f1) > 0.03;
  } else {
    pin0First = !polFlip;
  }

  const coords = getLocalPinCoords2Pin(c);
  if (!coords) {
    const defHoriz =
      c.defaultOrientation === 'horizontal' ||
      (c.defaultOrientation === undefined && c.libBodyWMm >= c.libBodyHMm);
    const baseRot: 0 | 90 = wantVertical === defHoriz ? 90 : 0;
    const rot = normalizeRotation90(baseRot + (pin0First ? 0 : 180));
    return {
      rotation: rot,
      poseNote: wantVertical ? `竖放 ${rot}°` : `横放 ${rot}°`,
      polarityVerified,
    };
  }

  const [lp0, lp1] = coords;
  let bestRot: 0 | 90 | 180 | 270 = 0;
  let bestScore = -1e9;
  const candidates: Array<0 | 90 | 180 | 270> = [0, 90, 180, 270];

  for (const rot of candidates) {
    const w0 = transformLocalPoint(lp0.x, lp0.y, 0, 0, rot, false);
    const w1 = transformLocalPoint(lp1.x, lp1.y, 0, 0, rot, false);
    const isVert = Math.abs(w1.y - w0.y) > Math.abs(w1.x - w0.x);
    if (isVert !== wantVertical) continue;

    // EasyEDA +Y UP: top pin has LARGER y; +X RIGHT: left pin has SMALLER x
    const okDir = wantVertical
      ? pin0First
        ? w0.y > w1.y
        : w1.y > w0.y
      : pin0First
        ? w0.x < w1.x
        : w1.x < w0.x;

    // Prefer clean text orientation (0° / 90° slightly preferred over 180° / 270° only on ties)
    const rotTie = rot === 0 ? 0.04 : rot === 90 ? 0.03 : rot === 270 ? 0.02 : 0.01;
    const score = (okDir ? 10 : 0) + rotTie;
    if (score > bestScore) {
      bestScore = score;
      bestRot = rot;
    }
  }

  const f0 = transformLocalPoint(lp0.x, lp0.y, 0, 0, bestRot, false);
  const f1 = transformLocalPoint(lp1.x, lp1.y, 0, 0, bestRot, false);
  const nativeVert = Math.abs(lp1.y - lp0.y) > Math.abs(lp1.x - lp0.x);
  const nativeTag = nativeVert ? `（该库符号原生竖放，rotation=${bestRot}°）` : '';
  const p0Tag = `${p0.number}脚${p0.netName ? `(${p0.netName})` : ''}`;
  const p1Tag = `${p1.number}脚${p1.netName ? `(${p1.netName})` : ''}`;
  const poseNote = wantVertical
    ? f0.y >= f1.y
      ? `竖放: ${p0Tag}朝上, ${p1Tag}朝下${nativeTag}`
      : `竖放: ${p1Tag}朝上, ${p0Tag}朝下${nativeTag}`
    : f0.x <= f1.x
      ? `横放: ${p0Tag}朝左, ${p1Tag}朝右${nativeTag}`
      : `横放: ${p1Tag}朝左, ${p0Tag}朝右${nativeTag}`;

  return { rotation: bestRot, poseNote, polarityVerified };
}

/**
 * Optional manual placement polarity check — rigid power/GND orientation enforcement is disabled so
 * agents and engineers can orient symbols freely according to schematic clarity.
 */
export function checkManualPlacementPolarity(
  _ref: string,
  _geom: SymbolGeometry | undefined,
  _rotation: number,
  _mirror: boolean,
  _nets?: readonly DraftNetInput[],
): string | null {
  return null;
}

/** Acyclic block clustering (`sch_compiler.py::_acyclic_block_merge`) + Weave anchor absorption. */
function clusterDraftBlocks(
  comps: readonly InternalDraftComp[],
  nTot: number,
  nets: readonly InternalDraftNet[],
  blockPairLogits: Float32Array,
  patterns: ReadonlyMap<number, WeavePatternInfo>,
  threshold = 0.52,
  maxBlockSize = 24,
  portPolicyNetNames?: ReadonlySet<string>,
): number[] {
  const nC = comps.length;
  if (nC <= 1) return nC === 1 ? [0] : [];
  const parent = Array.from({ length: nC }, (_, i) => i);
  const sizes = new Array<number>(nC).fill(1);
  const find = (u: number): number => {
    let x = u;
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const isPrimaryAnchor = (ci: number): boolean => {
    const p = patterns.get(ci);
    if (p?.role === 'anchor') return true;
    const c = comps[ci];
    return Boolean(c && c.pins.length >= 3 && c.category !== 'XTAL' && !p?.anchorIdx);
  };
  const union = (u: number, v: number, allowLarge = false) => {
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return;
    if (!allowLarge && sizes[ru] + sizes[rv] > maxBlockSize) return;
    parent[rv] = ru;
    sizes[ru] += sizes[rv];
  };

  // 1. High-affinity signal-connected component pairs from Draft's block_pair_logits.
  //    Never fuse two independent primary IC/CONN anchors solely across a NetPort-policy net
  //    (e.g. U1 CD4060 <-> U2 74HC74 via CLK_2HZ port, U2 <-> U3 via SYS_RST_N port), AND never fuse
  //    a primary anchor with a high-fanout passive/LED array (>= 3 2-pin branches on a >= 5-part bus like LED_K)
  //    so the array forms its own clean block decoupled via NetPort!
  const pairs: Array<{ p: number; u: number; v: number }> = [];
  const busArrayGroups: number[][] = [];
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length > 10) continue;
    const isPortNet = Boolean(portPolicyNetNames?.has(net.name)) || net.compIndices.length >= 5;
    const arrayMembers = net.compIndices.filter((ci) => !isPrimaryAnchor(ci) && comps[ci]?.pins.length === 2);
    const isAnchorToBusArray = isPortNet && arrayMembers.length >= 3;
    if (isAnchorToBusArray) {
      busArrayGroups.push(arrayMembers);
    }
    for (let a = 0; a < net.compIndices.length; a++) {
      for (let b = a + 1; b < net.compIndices.length; b++) {
        const u = net.compIndices[a];
        const v = net.compIndices[b];
        if (isPortNet && isPrimaryAnchor(u) && isPrimaryAnchor(v)) continue;
        if (isAnchorToBusArray && (isPrimaryAnchor(u) !== isPrimaryAnchor(v))) continue;
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        pairs.push({ p: sigmoid(logit), u, v });
      }
    }
  }
  if (pairs.length === 0 && nC <= 24) {
    for (let u = 0; u < nC; u++) {
      for (let v = u + 1; v < nC; v++) {
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        const p = sigmoid(logit);
        if (p >= threshold) pairs.push({ p, u, v });
      }
    }
  }
  pairs.sort((a, b) => b.p - a.p || a.u - b.u || a.v - b.v);

  for (const { p, u, v } of pairs) {
    if (p < threshold) break;
    union(u, v, false);
  }
  // Keep symmetric bus-array branches (e.g. D4..D9 on LED_K) together in one array block
  for (const grp of busArrayGroups) {
    for (let i = 1; i < grp.length; i++) union(grp[0], grp[i], false);
  }

  // 2. Absorb Weave satellites into their anchor's block (so decoupling caps / pull-ups / dividers never fragment!)
  for (const [ci, pinfo] of patterns.entries()) {
    if (pinfo.anchorIdx !== undefined && pinfo.anchorIdx >= 0 && pinfo.anchorIdx < nC) {
      union(pinfo.anchorIdx, ci, true);
    }
    if (pinfo.pairIdx !== undefined && pinfo.pairIdx >= 0 && pinfo.pairIdx < nC) {
      union(ci, pinfo.pairIdx, true);
    }
  }

  // 2b. Pair dedicated single-host driver/protection MOSFETs (`Q`, <= 6 pins, e.g. 8205A driven by DW01's OD/OC)
  //     into their host IC's logical block so tightly coupled IC+MOS stages never split across separate boxes!
  for (let qi = 0; qi < nC; qi++) {
    const q = comps[qi];
    if (q.category !== 'Q' || q.pins.length > 6) continue;
    const extHostIcs = new Set<number>();
    let hasExternalNonIcAnchor = false;
    let sharedSignalNetCount = 0;
    for (const net of nets) {
      if (net.isPower || net.isGnd || net.isNegRail || net.compIndices.length > 6) continue;
      if (!net.compIndices.includes(qi)) continue;
      const others = net.compIndices.filter((idx) => idx !== qi);
      if (others.length === 0) continue;
      sharedSignalNetCount++;
      for (const oi of others) {
        const oc = comps[oi];
        if (oc.category === 'IC') extHostIcs.add(oi);
        else if (oc.category === 'CONN' || oc.category === 'Q') hasExternalNonIcAnchor = true;
      }
    }
    if (sharedSignalNetCount >= 1 && !hasExternalNonIcAnchor && extHostIcs.size === 1) {
      const [hostIc] = extHostIcs;
      const rq = find(qi);
      const rh = find(hostIc);
      if (rq !== rh && sizes[rq] + sizes[rh] <= Math.min(12, maxBlockSize)) {
        union(hostIc, qi, false);
      }
    }
  }

  // 3. Absorb 1-component power-only passive/inline orphans (e.g. fuses, ferrite beads, OR-ing diodes,
  //    power switches, rail filter caps whose non-GND connections are all power rails) into their
  //    highest-affinity neighbor block via Draft's own block_pair_logits (pure neural affinity).
  const powerNeighbors = Array.from({ length: nC }, () => new Set<number>());
  for (const net of nets) {
    if (!net.isPower || net.isGnd || net.isNegRail || net.compIndices.length > 12) continue;
    for (let a = 0; a < net.compIndices.length; a++) {
      for (let b = a + 1; b < net.compIndices.length; b++) {
        const u = net.compIndices[a];
        const v = net.compIndices[b];
        powerNeighbors[u].add(v);
        powerNeighbors[v].add(u);
      }
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    const candidates: Array<{ score: number; p: number; u: number; v: number }> = [];
    for (let u = 0; u < nC; u++) {
      if (sizes[find(u)] !== 1) continue;
      // Never swallow an independent multi-pin IC or connector anchor; only absorb 2-pin passives / 2-3 pin inline switches/diodes
      const cu = comps[u];
      if (cu.category === 'IC' || cu.category === 'CONN' || cu.pins.length > 3) continue;
      let bestV = -1;
      let bestScore = -1;
      let bestP = -1;
      for (const v of powerNeighbors[u]) {
        const ru = find(u);
        const rv = find(v);
        if (ru === rv) continue;
        if (sizes[ru] + sizes[rv] > maxBlockSize) continue;
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        const p = sigmoid(logit);
        // Gently prefer absorbing into an established multi-part block over pairing two singletons
        const score = p + (sizes[rv] >= 2 ? 0.12 : 0);
        if (score > bestScore || (score === bestScore && v < bestV)) {
          bestScore = score;
          bestP = p;
          bestV = v;
        }
      }
      if (bestV >= 0) {
        candidates.push({ score: bestScore, p: bestP, u, v: bestV });
      }
    }
    if (candidates.length === 0) break;
    candidates.sort((a, b) => b.score - a.score || b.p - a.p || a.u - b.u || a.v - b.v);
    let mergedAny = false;
    for (const { u, v } of candidates) {
      if (sizes[find(u)] !== 1) continue;
      const before = sizes[find(v)];
      union(v, u, false);
      if (sizes[find(v)] > before) mergedAny = true;
    }
    if (!mergedAny) break;
  }

  const remap = new Map<number, number>();
  return Array.from({ length: nC }, (_, i) => {
    const r = find(i);
    if (!remap.has(r)) remap.set(r, remap.size);
    return remap.get(r)!;
  });
}

const ENTRY_POWER_RAIL_RE =
  /(?:^|[_-])(?:VBUS|VIN|DC[_-]?IN|USB|PWR[_-]?IN|AC[_-]?IN|5V[_-]?IN|12V[_-]?IN|24V[_-]?IN)(?:$|[_-]|\d)/i;
const ENTRY_CONN_NAME_RE = /(?:USB|TYPE[_-]?C|DC[_-]?JACK|BARREL|POWER[_-]?IN)/i;

/**
 * Order logical blocks left -> right respecting:
 *   1) Inter-block directed power/signal flow (e.g., USB-C power_out -> LDO power_in/power_out -> LED/MCU)
 *   2) Entry connector priority (`CONN` with low anchor `flow_rank_x`)
 *   3) Anchor minimum `flow_rank_x` (never distorted by high `flow_rank_x` of downstream satellites!)
 */
function orderLogicalBlocks(
  blockGroups: ReadonlyMap<number, DraftComponentPrior[]>,
  compsByRef: ReadonlyMap<string, InternalDraftComp>,
  nets: readonly InternalDraftNet[],
): DraftBlockSummary[] {
  const blockIds = Array.from(blockGroups.keys());
  const blockOfComp = new Map<number, number>();
  for (const [bid, items] of blockGroups.entries()) {
    for (const it of items) {
      const c = compsByRef.get(it.ref);
      if (c) blockOfComp.set(c.idx, bid);
    }
  }

  // Compute anchor-centric flow key per block
  const anchorFlow = new Map<number, number>();
  const isEntryConnBlock = new Map<number, boolean>();
  const entryPowerCompIndices = new Set<number>();
  for (const net of nets) {
    if (net.isPower && !net.isGnd && !net.isNegRail && ENTRY_POWER_RAIL_RE.test(net.name)) {
      for (const ci of net.compIndices) entryPowerCompIndices.add(ci);
    }
  }
  for (const [bid, items] of blockGroups.entries()) {
    const multiPin = items.filter(
      (it) => (compsByRef.get(it.ref)?.pins.length ?? 0) >= 3 && it.category !== 'XTAL',
    );
    const basis = multiPin.length > 0 ? multiPin : items;
    const minAnchorFx = Math.min(...basis.map((x) => x.flow_rank_x));
    anchorFlow.set(bid, minAnchorFx);
    const hasEntryConn = multiPin.some((it) => {
      if (it.category !== 'CONN') return false;
      if (it.flow_rank_x <= 0.35) return true;
      const comp = compsByRef.get(it.ref);
      if (!comp) return false;
      if (entryPowerCompIndices.has(comp.idx)) return true;
      return ENTRY_CONN_NAME_RE.test(`${comp.libId} ${comp.value}`);
    });
    isEntryConnBlock.set(bid, hasEntryConn);
  }

  // Infer directed inter-block edges from power_out -> power_in / output -> input
  const outEdges = new Map<number, Set<number>>(blockIds.map((b) => [b, new Set()]));
  const inDeg = new Map<number, number>(blockIds.map((b) => [b, 0]));
  for (const net of nets) {
    if (net.isGnd || net.isNegRail) continue;
    const producers = new Set<number>();
    const consumers = new Set<number>();
    for (const { ci, pinNum } of net.pinRefs) {
      const bid = blockOfComp.get(ci);
      if (bid === undefined) continue;
      const comp = Array.from(compsByRef.values()).find((x) => x.idx === ci);
      const sp = comp?.pins.find((p) => p.number === pinNum);
      if (!sp) continue;
      if (net.isPower) {
        if (sp.elecType === 'power_out' || (comp?.category === 'CONN' && isEntryConnBlock.get(bid))) {
          producers.add(bid);
        } else {
          consumers.add(bid);
        }
      } else {
        if (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') {
          producers.add(bid);
        } else if (sp.elecType === 'input' || sp.elecType === 'tri_state') {
          consumers.add(bid);
        }
      }
    }
    for (const u of producers) {
      for (const v of consumers) {
        if (u === v) continue;
        // Avoid creating trivial 2-cycles
        if (outEdges.get(v)?.has(u)) continue;
        if (!outEdges.get(u)!.has(v)) {
          outEdges.get(u)!.add(v);
          inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
        }
      }
    }
  }

  // Kahn topological sort with priority queue keyed by (entryConn, anchorMinFlowX, meanRailY)
  const rankKey = (bid: number): [number, number, number] => {
    const items = blockGroups.get(bid) ?? [];
    const meanRy = items.length > 0 ? items.reduce((s, x) => s + x.rail_level_y, 0) / items.length : 0;
    return [isEntryConnBlock.get(bid) ? 0 : 1, anchorFlow.get(bid) ?? 0.5, -meanRy];
  };
  const cmpBid = (a: number, b: number) => {
    const ka = rankKey(a);
    const kb = rankKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2] || a - b;
  };

  const ready = blockIds.filter((b) => (inDeg.get(b) ?? 0) === 0).sort(cmpBid);
  const orderedIds: number[] = [];
  const visited = new Set<number>();
  while (ready.length > 0) {
    ready.sort(cmpBid);
    const u = ready.shift()!;
    if (visited.has(u)) continue;
    visited.add(u);
    orderedIds.push(u);
    for (const v of outEdges.get(u) ?? []) {
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0 && !visited.has(v)) ready.push(v);
    }
  }
  for (const b of blockIds.slice().sort(cmpBid)) {
    if (!visited.has(b)) orderedIds.push(b);
  }

  return orderedIds.map((block_id) => {
    const items = blockGroups.get(block_id) ?? [];
    const hasLargeIc = items.some((it) => it.category === 'IC' && (compsByRef.get(it.ref)?.pins.length ?? 0) >= 16);
    // Inside a block: primary multi-pin anchors first (large >=16-pin MCU/DAC IC beats CONN so TF/OLED sockets
    // never steal the block anchor from the main MCU; for small power/interface blocks, CONN still leads left->right).
    const sortedItems = items.slice().sort((a, b) => {
      const pa = compsByRef.get(a.ref)?.pins.length ?? 0;
      const pb = compsByRef.get(b.ref)?.pins.length ?? 0;
      const rankOf = (it: DraftComponentPrior, pCnt: number): number => {
        if (hasLargeIc && it.category === 'IC' && pCnt >= 16) return 0;
        if (it.weave_role === 'anchor' && it.category === 'CONN') return hasLargeIc ? 1 : 0;
        if (it.weave_role === 'anchor' && pCnt >= 3) return hasLargeIc ? 1 : 1;
        if (it.weave_role === 'downstream_ic' && pCnt >= 3) return 2;
        if (it.weave_role === 'series_rail_top') return 3;
        if (it.weave_role === 'series_rail_bottom') return 4;
        return 5;
      };
      const ra = rankOf(a, pa);
      const rb = rankOf(b, pb);
      if (ra !== rb) return ra - rb;
      if (ra <= 2 && pa !== pb) return pb - pa;
      return a.flow_rank_x - b.flow_rank_x || b.rail_level_y - a.rail_level_y || a.ref.localeCompare(b.ref);
    });
    return {
      block_id,
      refs: sortedItems.map((x) => x.ref),
      mean_flow_x: Number((items.reduce((s, x) => s + x.flow_rank_x, 0) / Math.max(1, items.length)).toFixed(4)),
      mean_rail_y: Number((items.reduce((s, x) => s + x.rail_level_y, 0) / Math.max(1, items.length)).toFixed(4)),
    };
  });
}

/**
 * Run `Draft` (`SchLayoutGPS v3`) to produce schematic functional blocks, signal flow order,
 * Weave-aware polarity-verified orientations, net wiring policies, and spacing priors.
 * Returns `null` gracefully on any ORT/model unavailability.
 */
export async function runDraftAdvisor(
  components: readonly DraftComponentInput[],
  nets?: readonly DraftNetInput[],
  opts: { registry?: NeuralModelRegistry } = {},
): Promise<DraftLayoutPrior | null> {
  if (!components.length) return null;
  const reg = opts.registry ?? getNeuralModelRegistry();
  const manifestNodeDim = reg.getManifestEntry('draft')?.inputs?.node_feats?.[1];
  const targetNodeDim = typeof manifestNodeDim === 'number' && manifestNodeDim === SCH_NODE_FEAT_DIM_V3
    ? SCH_NODE_FEAT_DIM_V3
    : SCH_NODE_FEAT_DIM;
  const slotMaxGrids = targetNodeDim >= SCH_NODE_FEAT_DIM ? V4_SLOT_MAX_GRIDS : 8.0;
  const built = buildDraftTensors(components, nets, { nodeFeatDim: targetNodeDim });
  if (built.nComps === 0) return null;

  const res = await reg.inferModel('draft', [
    { name: 'node_feats', shape: [built.nTotal, built.nodeFeatDim], data: built.nodeFeats },
    { name: 'adj', shape: [SCH_NUM_RELATIONS, built.nTotal, built.nTotal], data: built.adj },
    { name: 'pin_side_feats', shape: [built.nTotal, SCH_PIN_SIDE_DIM], data: built.pinSideFeats },
  ]);
  if (!res.ok) return null;

  const blockLogits = res.outputs.block_pair_logits?.data;
  const flowCoords = res.outputs.flow_coords?.data;
  const pinAxisLogits = res.outputs.pin_axis_logits?.data;
  const netPolicyLogits = res.outputs.net_policy_logits?.data;
  const slotPrior = res.outputs.slot_prior?.data;
  if (!blockLogits || !flowCoords || !pinAxisLogits || !netPolicyLogits || !slotPrior) return null;

  const netPriors: DraftNetPrior[] = [];
  const portPolicyNetNames = new Set<string>();
  for (let ni = 0; ni < built.nNets; ni++) {
    const net = built.nets[ni];
    const u = built.nComps + ni;
    const logits = [netPolicyLogits[u * 3 + 0], netPolicyLogits[u * 3 + 1], netPolicyLogits[u * 3 + 2]];
    const probs = softmax(logits);
    let bestK = 0;
    for (let k = 1; k < 3; k++) if (probs[k] > probs[bestK]) bestK = k;
    const policy = NET_POLICY_CLASSES[bestK];
    const labelVsWire = logits[1] - logits[0];
    if (!net.isPower && !net.isGnd && policy === 'net_label' && probs[1] >= 0.60 && labelVsWire > 0.2) {
      portPolicyNetNames.add(net.name);
    }
    netPriors.push({
      net: net.name,
      policy,
      confidence: Number(probs[bestK].toFixed(4)),
      probs: {
        direct_wire: Number(probs[0].toFixed(4)),
        net_label: Number(probs[1].toFixed(4)),
        local_power_flag: Number(probs[2].toFixed(4)),
      },
      label_vs_wire_margin: Number(labelVsWire.toFixed(4)),
    });
  }

  const patterns = extractWeavePatterns(built.comps, built.nets);
  const blockIds = clusterDraftBlocks(
    built.comps,
    built.nTotal,
    built.nets,
    blockLogits,
    patterns,
    0.52,
    24,
    portPolicyNetNames,
  );
  const netByName = new Map(built.nets.map((n) => [n.name, n]));
  const flowXByComp = Array.from({ length: built.nComps }, (_, ci) => flowCoords[ci * 2 + 0]);

  // Precompute same-IC-side bridge hints for 2-pin signal bridges
  const multiPinSet = new Set(
    built.comps
      .filter((c) => {
        const p = patterns.get(c.idx);
        return c.pins.length >= 3 && p?.role !== 'shunt_pulldown' && p?.role !== 'shunt_pullup';
      })
      .map((c) => c.idx),
  );
  const bridgeVertHint = new Map<number, boolean>();
  for (const c of built.comps) {
    if (c.pins.length !== 2) continue;
    const n0 = c.pins[0].netName ? netByName.get(c.pins[0].netName) : undefined;
    const n1 = c.pins[1].netName ? netByName.get(c.pins[1].netName) : undefined;
    if (!n0 || !n1 || n0.netId === n1.netId || n0.isPower || n0.isGnd || n1.isPower || n1.isGnd) continue;
    const sharedIcs = n0.compIndices.filter((x) => multiPinSet.has(x) && n1.compIndices.includes(x));
    for (const icI of sharedIcs) {
      const s0 = new Set(built.comps[icI].pins.filter((p) => p.netName === n0.name).map((p) => p.libSide));
      const s1 = new Set(built.comps[icI].pins.filter((p) => p.netName === n1.name).map((p) => p.libSide));
      if ((s0.has('L') && s1.has('L')) || (s0.has('R') && s1.has('R'))) {
        bridgeVertHint.set(c.idx, true);
        break;
      }
      if ((s0.has('T') && s1.has('T')) || (s0.has('B') && s1.has('B'))) {
        bridgeVertHint.set(c.idx, false);
        break;
      }
    }
  }

  const compPriors: DraftComponentPrior[] = [];
  for (let ci = 0; ci < built.nComps; ci++) {
    const c = built.comps[ci];
    const flowX = flowCoords[ci * 2 + 0];
    const railY = flowCoords[ci * 2 + 1];

    const axisSlice = Array.from(pinAxisLogits.subarray(ci * 8, ci * 8 + 5));
    const axisProbs = softmax(axisSlice);
    let bestAxisIdx = 0;
    for (let k = 1; k < 5; k++) if (axisProbs[k] > axisProbs[bestAxisIdx]) bestAxisIdx = k;
    const polFlip = pinAxisLogits[ci * 8 + 6] > pinAxisLogits[ci * 8 + 5];
    const sugMirror = pinAxisLogits[ci * 8 + 7] > 0;

    const sideSlice = Array.from(slotPrior.subarray(ci * 8, ci * 8 + 4));
    let bestSideIdx = 0;
    for (let k = 1; k < 4; k++) if (sideSlice[k] > sideSlice[bestSideIdx]) bestSideIdx = k;
    const dxMm = Math.max(-4, Math.min(4, slotPrior[ci * 8 + 4])) * 25.4;
    const dyMm = Math.max(-4, Math.min(4, slotPrior[ci * 8 + 5])) * 25.4;
    const spXMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 6], slotMaxGrids);
    const spYMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 7], slotMaxGrids);

    const axisIntent = PIN_AXIS_CLASSES[bestAxisIdx];
    const pinfo = patterns.get(ci);
    const pose = chooseSymbolInvariantPose(
      c,
      axisIntent,
      polFlip,
      pinfo,
      netByName,
      flowXByComp,
      bridgeVertHint.get(ci),
    );

    compPriors.push({
      ref: c.ref,
      category: c.category,
      block_id: blockIds[ci],
      flow_rank_x: Number(flowX.toFixed(4)),
      rail_level_y: Number(railY.toFixed(4)),
      pin_axis_intent: axisIntent,
      pin_axis_confidence: Number(axisProbs[bestAxisIdx].toFixed(4)),
      polarity_flip: polFlip,
      suggest_mirror_x: sugMirror,
      suggested_rotation_deg: pose.rotation,
      attach_side: pinfo?.anchorPinSide ?? ATTACH_SIDES[bestSideIdx],
      slot_offset_eda: {
        dx: Math.round((dxMm / EDA_UNIT_TO_MM) / 10) * 10,
        dy: Math.round((-dyMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
      slot_spacing_eda: {
        x: Math.round((spXMm / EDA_UNIT_TO_MM) / 10) * 10,
        y: Math.round((spYMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
      ...(pinfo?.role ? { weave_role: pinfo.role } : {}),
      ...(pinfo?.anchorRef ? { anchor_ref: pinfo.anchorRef } : {}),
      pose_note: pose.poseNote,
    });
  }

  const blockGroups = new Map<number, DraftComponentPrior[]>();
  for (const cp of compPriors) {
    const arr = blockGroups.get(cp.block_id) ?? [];
    arr.push(cp);
    blockGroups.set(cp.block_id, arr);
  }
  const compsByRef = new Map(built.comps.map((c) => [c.ref, c]));
  const blocks = orderLogicalBlocks(blockGroups, compsByRef, built.nets);

  const flowOrder = compPriors
    .slice()
    .sort((a, b) => a.flow_rank_x - b.flow_rank_x || b.rail_level_y - a.rail_level_y || a.ref.localeCompare(b.ref))
    .map((x) => x.ref);

  return {
    model: 'Draft',
    model_id: 'draft',
    version: reg.getManifestEntry('draft')?.version ?? 'v3',
    provider: res.providerUsed,
    latency_ms: res.latencyMs,
    blocks,
    flow_order: flowOrder,
    components: compPriors,
    nets: netPriors,
  };
}

