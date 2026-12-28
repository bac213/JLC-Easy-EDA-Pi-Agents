// Extracted from schNeuralAdvisor.ts
import { type AttachSide, CANON_GND_SYMBOL_H_MM, CANON_PWR_FLAG_MIN_W_MM, CANON_PWR_SYMBOL_CLEARANCE_MM, CANON_REF_VAL_H_MM, EDA_UNIT_TO_MM, SCH_CAT_TO_IDX, SCH_GRID_MM, SCH_NODE_FEAT_DIM, SCH_NODE_FEAT_DIM_V3, SCH_NUM_RELATIONS, SCH_PIN_SIDE_DIM, classifySchComponent, classifySchNet, estimatePowerFlagWidthMm, estimateSignalLabelWidthMm, isBusProtocolSchNet, isExplicitSchNetName, isExplicitSignalNetNameV4, isPolarizedSchComponent, normalizeElecType, parseSchValueFeatures, pinSideToCode } from './schema.js';
import { type DraftBuiltTensors, type DraftComponentInput, type DraftNetInput, type DraftPinInput, type InternalDraftComp, type InternalDraftNet, normalizeDraftNets } from './draftContracts.js';

export function buildDraftTensors(
  rawComps: readonly DraftComponentInput[],
  explicitNets?: readonly DraftNetInput[],
  opts: { nodeFeatDim?: number } = {},
): DraftBuiltTensors {
  const nodeFeatDim = opts.nodeFeatDim === SCH_NODE_FEAT_DIM_V3 ? SCH_NODE_FEAT_DIM_V3 : SCH_NODE_FEAT_DIM;
  const refToIdx = new Map<string, number>();
  const comps: InternalDraftComp[] = [];

  for (const rc of rawComps) {
    const ref = rc.ref.trim();
    if (!ref) continue;
    const idx = comps.length;
    refToIdx.set(ref.toUpperCase(), idx);

    const geom = rc.geometry;
    const pinsSrc: DraftPinInput[] =
      rc.pins && rc.pins.length > 0
        ? rc.pins
        : geom
          ? geom.pins.map((p) => ({
              number: p.pinNumber,
              name: p.pinName,
              side: p.side,
              elecType: p.direction,
            }))
          : [];

    const geomPinByNum = new Map<string, { x: number; y: number; rotation: number; name?: string }>();
    if (geom) {
      for (const gp of geom.pins) {
        geomPinByNum.set(gp.pinNumber.toUpperCase(), {
          x: gp.x,
          y: gp.y,
          rotation: gp.rotation,
          name: gp.pinName,
        });
      }
    }

    const pins = pinsSrc.map((p) => {
      const pNum = String(p.number);
      const gp = geomPinByNum.get(pNum.toUpperCase());
      return {
        number: pNum,
        ...(p.name || gp?.name ? { name: p.name ?? gp?.name } : {}),
        libSide: pinSideToCode(p.side),
        elecType: normalizeElecType(p.elecType),
        netName: p.netName?.trim() ?? '',
        ...(gp ? { lx: gp.x, ly: gp.y, localRot: gp.rotation } : {}),
      };
    });

    const value = (rc.value ?? '').trim();
    const libId = (rc.libId ?? '').trim();
    const category = classifySchComponent(ref, value, libId, pins.length);
    const valFeats = parseSchValueFeatures(category, value);
    const isPolarized = isPolarizedSchComponent(category, value, libId);

    const libBodyWMm =
      rc.bodyWidthMm ??
      (geom ? Math.max(2.54, (geom.bodyBBox.maxX - geom.bodyBBox.minX) * EDA_UNIT_TO_MM) : pins.length >= 4 ? 15.24 : 5.08);
    const libBodyHMm =
      rc.bodyHeightMm ??
      (geom ? Math.max(2.54, (geom.bodyBBox.maxY - geom.bodyBBox.minY) * EDA_UNIT_TO_MM) : pins.length >= 4 ? 20.32 : 2.54);

    const pinCnt = Math.max(1, pins.length);
    let cL = 0, cR = 0, cT = 0, cB = 0;
    let pwrTl = 0, gndBr = 0, inL = 0, outR = 0;
    for (const sp of pins) {
      if (sp.libSide === 'L') cL++;
      else if (sp.libSide === 'R') cR++;
      else if (sp.libSide === 'T') cT++;
      else cB++;

      if (sp.elecType.includes('power') && (sp.libSide === 'T' || sp.libSide === 'L')) pwrTl++;
      if (sp.elecType.includes('power') && (sp.libSide === 'B' || sp.libSide === 'R')) gndBr++;
      if ((sp.elecType === 'input' || sp.elecType === 'tri_state') && sp.libSide === 'L') inL++;
      if (
        (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') &&
        sp.libSide === 'R'
      ) {
        outR++;
      }
    }

    comps.push({
      idx,
      ref,
      value,
      libId,
      category,
      isPolarized,
      isMultiUnit: Boolean(rc.isMultiUnit),
      valFeats,
      libBodyWMm,
      libBodyHMm,
      defaultOrientation: geom?.twoPinOrientation,
      ...(geom ? { geometry: geom } : {}),
      pins,
      libPinSideFracs: [cL / pinCnt, cR / pinCnt, cT / pinCnt, cB / pinCnt],
      libPinElecFracs: [pwrTl / pinCnt, gndBr / pinCnt, inL / pinCnt, outR / pinCnt],
    });
  }

  // Merge pin netNames from normalized explicitNets (accepts both "U1.5" strings and { ref, pin } objects)
  const normalizedNets = normalizeDraftNets(explicitNets);
  if (normalizedNets.length > 0) {
    for (const en of normalizedNets) {
      const nName = en.name;
      for (const ep of en.pins) {
        const ci = refToIdx.get(ep.ref.toUpperCase());
        if (ci === undefined) continue;
        const c = comps[ci];
        const epPinUp = ep.pin.toUpperCase();
        let sp =
          c.pins.find((p) => p.number.toUpperCase() === epPinUp) ??
          c.pins.find((p) => p.name && p.name.toUpperCase() === epPinUp);
        if (!sp) {
          sp = { number: ep.pin, libSide: c.pins.length % 2 === 0 ? 'L' : 'R', elecType: 'passive', netName: nName };
          c.pins.push(sp);
        } else if (!sp.netName) {
          sp.netName = nName;
        }
      }
    }
  }

  // Build deduplicated net table
  const netMap = new Map<string, InternalDraftNet>();
  for (const c of comps) {
    for (const sp of c.pins) {
      const nName = sp.netName.trim();
      if (!nName) continue;
      let net = netMap.get(nName);
      if (!net) {
        const cls = classifySchNet(nName);
        net = {
          netId: netMap.size,
          name: nName,
          isPower: cls.isPower,
          isGnd: cls.isGnd,
          isNegRail: cls.isNegRail,
          pinRefs: [],
          compIndices: [],
        };
        netMap.set(nName, net);
      }
      net.pinRefs.push({ ci: c.idx, pinNum: sp.number });
      if (!net.compIndices.includes(c.idx)) net.compIndices.push(c.idx);
    }
  }
  const nets = Array.from(netMap.values());

  const nC = comps.length;
  const nN = nets.length;
  const nTot = Math.max(1, nC + nN);

  const icSet = new Set(comps.filter((c) => c.pins.length >= 3).map((c) => c.idx));
  const bigIcSet = new Set(comps.filter((c) => c.pins.length >= 4).map((c) => c.idx));
  const connSet = new Set(comps.filter((c) => c.category === 'CONN').map((c) => c.idx));
  const netTouchesIc = nets.map((n) => n.compIndices.some((ci) => bigIcSet.has(ci)));
  const netTouchesConn = nets.map((n) => n.compIndices.some((ci) => connSet.has(ci)));
  const netIcDeg = nets.map((n) => n.compIndices.filter((ci) => bigIcSet.has(ci)).length);

  const netIcLrFrac = new Float32Array(nN);
  const netIcTbFrac = new Float32Array(nN);
  const netIcSidesByComp: Array<Map<number, Set<AttachSide>>> = nets.map(() => new Map());

  for (let ni = 0; ni < nN; ni++) {
    let lr = 0, tb = 0, mp = 0;
    for (const { ci, pinNum } of nets[ni].pinRefs) {
      if (!icSet.has(ci)) continue;
      const sp = comps[ci].pins.find((p) => p.number === pinNum);
      if (!sp) continue;
      mp++;
      let sset = netIcSidesByComp[ni].get(ci);
      if (!sset) {
        sset = new Set();
        netIcSidesByComp[ni].set(ci, sset);
      }
      sset.add(sp.libSide);
      if (sp.libSide === 'L' || sp.libSide === 'R') lr++;
      else tb++;
    }
    if (mp > 0) {
      netIcLrFrac[ni] = lr / mp;
      netIcTbFrac[ni] = tb / mp;
    }
  }

  const nodeFeats = new Float32Array(nTot * nodeFeatDim);
  const pinSideFeats = new Float32Array(nTot * SCH_PIN_SIDE_DIM);

  // Component nodes [0..nC-1]
  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const base = ci * nodeFeatDim;
    nodeFeats[base + 0] = 1.0;
    nodeFeats[base + 2 + (SCH_CAT_TO_IDX[c.category] ?? SCH_CAT_TO_IDX.OTHER)] = 1.0;

    const nPins = Math.max(1, c.pins.length);
    let pwrPins = 0, gndPins = 0, sigPins = 0, icLinks = 0, connLinks = 0;
    let lrHits = 0, tbHits = 0, expHits = 0, busHits = 0;
    const pinNetObjs: Array<InternalDraftNet | undefined> = [];

    for (const sp of c.pins) {
      const no = sp.netName ? netMap.get(sp.netName) : undefined;
      pinNetObjs.push(no);
      if (!no) continue;
      if (no.isGnd || no.isNegRail) gndPins++;
      else if (no.isPower) pwrPins++;
      else sigPins++;
      if (netTouchesIc[no.netId]) icLinks++;
      if (netTouchesConn[no.netId]) connLinks++;
      lrHits += netIcLrFrac[no.netId];
      tbHits += netIcTbFrac[no.netId];
      if (isExplicitSchNetName(no.name)) expHits += 1;
      if (isBusProtocolSchNet(no.name)) busHits += 1;
    }

    nodeFeats[base + 14] = sigPins / nPins;
    nodeFeats[base + 15] = pwrPins > 0 ? 1.0 : 0.0;
    nodeFeats[base + 16] = gndPins > 0 ? 1.0 : 0.0;
    nodeFeats[base + 17] = Math.log1p(nPins) / 5.0;
    nodeFeats[base + 18] = c.pins.length === 2 ? 1.0 : 0.0;
    nodeFeats[base + 19] = c.pins.length >= 3 ? 1.0 : 0.0;
    nodeFeats[base + 20] = c.isPolarized ? 1.0 : 0.0;
    nodeFeats[base + 21] = c.valFeats[0];
    nodeFeats[base + 22] = c.valFeats[1];
    nodeFeats[base + 23] = c.valFeats[2];
    nodeFeats[base + 24] = Math.min(c.ref.length, 12) / 12.0;
    nodeFeats[base + 25] = Math.min(c.value.length, 16) / 16.0;
    nodeFeats[base + 26] = Math.min(pwrPins + gndPins, 4) / 4.0;
    const perimGrid = Math.max(1.0, (c.libBodyWMm + c.libBodyHMm) / SCH_GRID_MM);
    nodeFeats[base + 27] = Math.min(4.0, nPins / perimGrid) / 4.0;

    if (c.pins.length === 2) {
      const no0 = pinNetObjs[0];
      const no1 = pinNetObjs[1];
      if (no0) {
        nodeFeats[base + 28] = no0.isPower && !no0.isNegRail ? 1.0 : 0.0;
        nodeFeats[base + 29] = no0.isGnd || no0.isNegRail ? 1.0 : 0.0;
      }
      if (no1) {
        nodeFeats[base + 30] = no1.isPower && !no1.isNegRail ? 1.0 : 0.0;
        nodeFeats[base + 31] = no1.isGnd || no1.isNegRail ? 1.0 : 0.0;
      }
    }

    nodeFeats[base + 32] = icLinks / nPins;
    nodeFeats[base + 33] = connLinks / nPins;

    let isBridgeCand = 0.0;
    let asymSig = 0.0;
    let sameIcVertBridge = 0.0;
    let sameIcHorizBridge = 0.0;
    if (c.pins.length === 2 && pinNetObjs[0] && pinNetObjs[1]) {
      const no0 = pinNetObjs[0];
      const no1 = pinNetObjs[1];
      if ((no0.isPower && no1.isGnd) || (no1.isPower && no0.isGnd)) {
        asymSig = 1.0;
      } else if (!no0.isPower && !no0.isGnd && !no1.isPower && !no1.isGnd && no0.netId !== no1.netId) {
        const s1Set = new Set(no1.compIndices);
        const sharedIcs = no0.compIndices.filter((x) => s1Set.has(x) && icSet.has(x));
        if (sharedIcs.length > 0) {
          isBridgeCand = 1.0;
          for (const icI of sharedIcs) {
            const s0 = netIcSidesByComp[no0.netId].get(icI);
            const s1 = netIcSidesByComp[no1.netId].get(icI);
            if (s0 && s1) {
              if ((s0.has('L') && s1.has('L')) || (s0.has('R') && s1.has('R'))) sameIcVertBridge = 1.0;
              if ((s0.has('T') && s1.has('T')) || (s0.has('B') && s1.has('B'))) sameIcHorizBridge = 1.0;
            }
          }
        }
        const d0 = netIcDeg[no0.netId];
        const d1 = netIcDeg[no1.netId];
        if (d0 !== d1) asymSig = d0 > d1 ? 0.5 : -0.5;
      }
    }

    nodeFeats[base + 34] = isBridgeCand;
    nodeFeats[base + 35] = asymSig;
    nodeFeats[base + 36] = lrHits / nPins;
    nodeFeats[base + 37] = tbHits / nPins;
    nodeFeats[base + 38] = sameIcVertBridge;
    nodeFeats[base + 39] = sameIcHorizBridge;
    nodeFeats[base + 40] = expHits / nPins;
    nodeFeats[base + 41] = busHits / nPins;
    nodeFeats[base + 42] = c.category === 'CONN' ? 0.15 : c.category === 'IC' ? 0.55 : 0.5;
    nodeFeats[base + 43] = pwrPins > 0 && gndPins === 0 ? 1.0 : gndPins > 0 && pwrPins === 0 ? -1.0 : 0.0;

    // Draft v3.5 (`oxme.draft.v2`) dims 44..51: deterministic netlist-only label width & power/GND flag occupancy
    if (nodeFeatDim >= SCH_NODE_FEAT_DIM) {
      const sideSigW = [0.0, 0.0, 0.0, 0.0]; // L, R, T, B in mm
      let maxSigW = 0.0;
      let maxPwrW = 0.0;
      let pwrOccPinCnt = 0;
      let gndOccPinCnt = 0;
      for (let pi = 0; pi < c.pins.length; pi++) {
        const sp = c.pins[pi];
        const no = pinNetObjs[pi];
        if (!no) continue;
        const sIdx = sp.libSide === 'L' ? 0 : sp.libSide === 'R' ? 1 : sp.libSide === 'T' ? 2 : 3;
        if (no.isGnd || no.isNegRail) {
          gndOccPinCnt++;
        } else if (no.isPower) {
          pwrOccPinCnt++;
          maxPwrW = Math.max(maxPwrW, estimatePowerFlagWidthMm(no.name));
        } else if (isExplicitSignalNetNameV4(no.name)) {
          const lw = estimateSignalLabelWidthMm(no.name);
          if (lw > sideSigW[sIdx]) sideSigW[sIdx] = lw;
          if (lw > maxSigW) maxSigW = lw;
        }
      }
      for (let si = 0; si < 4; si++) {
        nodeFeats[base + 44 + si] = Math.min(1.5, sideSigW[si] / 25.4);
      }
      nodeFeats[base + 48] = Math.min(1.5, maxSigW / 25.4);
      if (pwrOccPinCnt > 0) {
        const pwrOccMm = Math.max(CANON_PWR_FLAG_MIN_W_MM, maxPwrW) + CANON_PWR_SYMBOL_CLEARANCE_MM;
        nodeFeats[base + 49] = Math.min(1.5, (pwrOccMm + Math.min(pwrOccPinCnt - 1, 3) * 2.0) / 25.4);
      }
      if (gndOccPinCnt > 0) {
        nodeFeats[base + 50] = Math.min(1.0, 0.28 + Math.min(gndOccPinCnt, 4) * 0.18);
      }
      const bwOcc = Math.max(2.54, c.libBodyWMm || 0.0);
      const bhOcc = Math.max(2.54, c.libBodyHMm || 0.0);
      let effW: number;
      let effH: number;
      if (c.pins.length <= 2) {
        effW = bwOcc + maxSigW + (pwrOccPinCnt > 0 ? maxPwrW * 0.5 : 0.0);
        effH =
          bhOcc +
          (pwrOccPinCnt > 0 ? CANON_PWR_SYMBOL_CLEARANCE_MM : 0.0) +
          (gndOccPinCnt > 0 ? CANON_GND_SYMBOL_H_MM : 0.0) +
          CANON_REF_VAL_H_MM;
      } else {
        effW = bwOcc + sideSigW[0] + sideSigW[1] + (pwrOccPinCnt > 0 ? maxPwrW * 0.4 : 0.0);
        effH =
          bhOcc +
          sideSigW[2] * 0.5 +
          sideSigW[3] * 0.5 +
          (pwrOccPinCnt > 0 ? CANON_PWR_SYMBOL_CLEARANCE_MM : 0.0) +
          (gndOccPinCnt > 0 ? CANON_GND_SYMBOL_H_MM : 0.0) +
          2.0 * CANON_REF_VAL_H_MM;
      }
      const areaRatio = (effW * effH) / Math.max(bwOcc * bhOcc, 2.0);
      nodeFeats[base + 51] = Math.min(1.5, Math.log1p(Math.max(0.0, areaRatio - 1.0)) / 3.0);
    }

    const pb = ci * SCH_PIN_SIDE_DIM;
    pinSideFeats[pb + 0] = c.libPinSideFracs[0];
    pinSideFeats[pb + 1] = c.libPinSideFracs[1];
    pinSideFeats[pb + 2] = c.libPinSideFracs[2];
    pinSideFeats[pb + 3] = c.libPinSideFracs[3];
    pinSideFeats[pb + 4] = Math.min(c.libBodyWMm / 50.0, 2.0);
    pinSideFeats[pb + 5] = Math.min(c.libBodyHMm / 50.0, 2.0);
    pinSideFeats[pb + 6] = c.isMultiUnit ? 1.0 : 0.0;
    pinSideFeats[pb + 7] = c.libPinElecFracs[0];
    pinSideFeats[pb + 8] = c.libPinElecFracs[1];
    pinSideFeats[pb + 9] = c.libPinElecFracs[2];
    pinSideFeats[pb + 10] = c.libPinElecFracs[3];
    pinSideFeats[pb + 11] = Math.min(10.0, Math.max(0.1, c.libBodyHMm / Math.max(c.libBodyWMm, 1.0))) / 10.0;
  }

  // Net nodes [nC..nC+nN-1]
  for (let ni = 0; ni < nN; ni++) {
    const net = nets[ni];
    const u = nC + ni;
    const deg = Math.max(1, net.pinRefs.length);
    const base = u * nodeFeatDim;
    const isSig = !net.isPower && !net.isGnd;

    nodeFeats[base + 1] = 1.0;
    nodeFeats[base + 14] = isSig ? 1.0 : 0.0;
    nodeFeats[base + 15] = net.isPower && !net.isNegRail ? 1.0 : 0.0;
    nodeFeats[base + 16] = net.isGnd || net.isNegRail ? 1.0 : 0.0;
    nodeFeats[base + 17] = Math.log1p(deg) / 5.0;
    nodeFeats[base + 24] = Math.min(net.name.length, 16) / 16.0;
    nodeFeats[base + 26] = ((net.isPower || net.isGnd ? 1.0 : 0.0) * Math.min(deg, 16)) / 16.0;
    nodeFeats[base + 27] = Math.min(deg, 32) / 32.0;
    nodeFeats[base + 32] = netTouchesIc[ni] ? 1.0 : 0.0;
    nodeFeats[base + 33] = netTouchesConn[ni] ? 1.0 : 0.0;
    nodeFeats[base + 36] = netIcLrFrac[ni];
    nodeFeats[base + 37] = netIcTbFrac[ni];
    nodeFeats[base + 38] = isExplicitSchNetName(net.name) ? 1.0 : 0.0;
    nodeFeats[base + 39] = isBusProtocolSchNet(net.name) ? 1.0 : 0.0;
    nodeFeats[base + 40] = net.compIndices.length >= 2 && netIcDeg[ni] >= 2 ? 1.0 : 0.0;
    nodeFeats[base + 41] = Math.min(1.0, netIcDeg[ni] / 3.0);
    nodeFeats[base + 42] = net.compIndices.every((ci) => comps[ci].pins.length <= 2) ? 1.0 : 0.0;
    nodeFeats[base + 43] = net.isPower && !net.isNegRail ? 1.0 : net.isGnd || net.isNegRail ? -1.0 : 0.0;

    const sideCnt = [0, 0, 0, 0];
    const elecCnt = [0, 0, 0, 0];
    let mpTot = 0;
    const compPinCounts: number[] = [];
    for (const { ci, pinNum } of net.pinRefs) {
      compPinCounts.push(comps[ci].pins.length);
      const sp = comps[ci].pins.find((p) => p.number === pinNum);
      if (sp) {
        if (comps[ci].pins.length >= 3) {
          mpTot++;
          const sIdx = sp.libSide === 'L' ? 0 : sp.libSide === 'R' ? 1 : sp.libSide === 'T' ? 2 : 3;
          sideCnt[sIdx] += 1;
        }
        if (sp.elecType.includes('power')) elecCnt[0] += 1;
        else if (sp.elecType === 'input' || sp.elecType === 'tri_state') elecCnt[1] += 1;
        else if (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') elecCnt[2] += 1;
        else elecCnt[3] += 1;
      }
    }
    const pb = u * SCH_PIN_SIDE_DIM;
    if (mpTot > 0) {
      for (let k = 0; k < 4; k++) pinSideFeats[pb + k] = sideCnt[k] / mpTot;
    }
    for (let k = 0; k < 4; k++) pinSideFeats[pb + 4 + k] = elecCnt[k] / deg;
    if (compPinCounts.length > 0) {
      const meanP = compPinCounts.reduce((a, b) => a + b, 0) / compPinCounts.length;
      const minP = Math.min(...compPinCounts);
      const maxP = Math.max(...compPinCounts);
      pinSideFeats[pb + 8] = Math.min(1.0, meanP / 32.0);
      pinSideFeats[pb + 9] = Math.min(1.0, minP / 32.0);
      pinSideFeats[pb + 10] = Math.min(1.0, maxP / 32.0);
    }
    pinSideFeats[pb + 11] = net.compIndices.length >= 5 ? 1.0 : 0.0;
  }

  // 8-relation adjacency [8, nTot, nTot]
  const adj = new Float32Array(SCH_NUM_RELATIONS * nTot * nTot);
  const setMax = (rel: number, r: number, col: number, val: number) => {
    const idx = (rel * nTot + r) * nTot + col;
    if (val > adj[idx]) adj[idx] = val;
  };

  const compDeg = comps.map((c) => Math.max(1, c.pins.length));
  const netDeg = nets.map((n) => Math.max(1, n.pinRefs.length));

  for (let ni = 0; ni < nN; ni++) {
    const net = nets[ni];
    const u = nC + ni;
    const relMain = net.isGnd || net.isNegRail ? 2 : net.isPower ? 1 : 0;
    for (const { ci, pinNum } of net.pinRefs) {
      const w = 1.0 / Math.sqrt(compDeg[ci] * netDeg[ni]);
      setMax(relMain, ci, u, w);
      setMax(relMain, u, ci, w);

      const cObj = comps[ci];
      const sp = cObj.pins.find((p) => p.number === pinNum);
      if (cObj.pins.length >= 3 && sp) {
        const relHv = sp.libSide === 'L' || sp.libSide === 'R' ? 4 : 5;
        setMax(relHv, ci, u, w);
        setMax(relHv, u, ci, w);
      }

      let relDir: number;
      if (cObj.pins.length === 2) {
        relDir = cObj.pins[0].number === pinNum ? 6 : 7;
      } else if (sp && (sp.elecType === 'output' || sp.elecType === 'power_out' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter')) {
        relDir = 7;
      } else if (sp && sp.elecType === 'input') {
        relDir = 6;
      } else {
        relDir = !sp || sp.libSide === 'L' || sp.libSide === 'T' ? 6 : 7;
      }
      setMax(relDir, ci, u, w);
      setMax(relDir, u, ci, w);
    }

    if (relMain === 0 && net.compIndices.length >= 2 && net.compIndices.length <= 6) {
      const wCc = 1.0 / Math.max(1, net.compIndices.length - 1);
      for (let a = 0; a < net.compIndices.length; a++) {
        for (let b = a + 1; b < net.compIndices.length; b++) {
          const ca = net.compIndices[a];
          const cb = net.compIndices[b];
          setMax(3, ca, cb, wCc);
          setMax(3, cb, ca, wCc);
        }
      }
    }
  }

  return { nComps: nC, nNets: nN, nTotal: nTot, nodeFeatDim, nodeFeats, pinSideFeats, adj, comps, nets };
}

