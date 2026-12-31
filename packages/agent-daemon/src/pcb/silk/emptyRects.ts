import type { Scene } from '../scene.js';
import {
  boundsNmToRectMm,
  round3,
  sideToCopperLayer,
  sideToSilkLayer,
  type EmptyRectCandidate,
  type RectMm,
  type SilkBodyEntry,
  type SilkHoleObstacle,
  type SilkPadObstacle,
  type SilkSide,
  type SilkSideObstacles,
} from './types.js';

const CONNECTOR_REF_RE = /^(?:J|CN|CON|P|H|HDR|USB|JACK|ETH|RJ|HDMI|SD|TF|SIM|DC|PWR|SW|BTN|KEY|ANT|SMA)\d*/i;
const CONNECTOR_NAME_RE =
  /USB|TYPE[-_]?C|HEADER|PINHDR|CONN|JST|PH2|XH2|RJ45|HDMI|JACK|SLOT|SWITCH|BUTTON|TACT|TERMINAL|FPC|FFC|BARREL/i;

export function rectWidth(r: RectMm): number {
  return Math.max(0, r.maxX - r.minX);
}

export function rectHeight(r: RectMm): number {
  return Math.max(0, r.maxY - r.minY);
}

export function rectCenter(r: RectMm): { x: number; y: number } {
  return { x: (r.minX + r.maxX) * 0.5, y: (r.minY + r.maxY) * 0.5 };
}

export function expandRect(r: RectMm, margin: number): RectMm {
  return {
    minX: r.minX - margin,
    minY: r.minY - margin,
    maxX: r.maxX + margin,
    maxY: r.maxY + margin,
  };
}

export function rectOverlaps(a: RectMm, b: RectMm, clearance = 0): boolean {
  return !(
    a.maxX + clearance <= b.minX ||
    b.maxX + clearance <= a.minX ||
    a.maxY + clearance <= b.minY ||
    b.maxY + clearance <= a.minY
  );
}

export function rectInside(inner: RectMm, outer: RectMm, tol = 1e-4): boolean {
  return (
    inner.minX >= outer.minX - tol &&
    inner.maxX <= outer.maxX + tol &&
    inner.minY >= outer.minY - tol &&
    inner.maxY <= outer.maxY + tol
  );
}

export function rectGapMm(a: RectMm, b: RectMm): number {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  if (dx === 0 && dy === 0) {
    const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    return -Math.min(ox, oy);
  }
  return Math.hypot(dx, dy);
}

export function rectIntersectionArea(a: RectMm, b: RectMm): number {
  const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Conservative center-anchored text bounding box in mm (supports ASCII + CJK width ratios,
 * 0/90/180/270 cardinal angles + general angle bounding box, plus reverse bar expansion).
 */
export function estimateTextBoxMm(
  text: string,
  xMm: number,
  yMm: number,
  fontSizeMm: number,
  rotationDeg = 0,
  opts?: { reverse?: boolean; expansionMm?: number },
): RectMm {
  const fs = Math.max(0.4, fontSizeMm);
  const raw = String(text ?? '');
  let charUnits = 0;
  for (const ch of raw) {
    // CJK / full-width characters are roughly square (~1.05x fontSize), Latin/digits ~0.68x
    charUnits += ch.charCodeAt(0) > 0x2e7f ? 1.05 : 0.68;
  }
  const pad = opts?.reverse ? Math.max(0.2, opts.expansionMm ?? 0.25) : 0.05;
  const localW = Math.max(fs * 0.85, charUnits * fs) + pad * 2;
  const localH = fs * 1.15 + pad * 2;

  const rad = ((((rotationDeg % 360) + 360) % 360) * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const w = localW * c + localH * s;
  const h = localW * s + localH * c;
  return {
    minX: xMm - w * 0.5,
    minY: yMm - h * 0.5,
    maxX: xMm + w * 0.5,
    maxY: yMm + h * 0.5,
  };
}

function padHitsCopperLayer(padLayer: number, copperLayer: 1 | 2): boolean {
  return padLayer === copperLayer || padLayer === 12 || padLayer === 3;
}

export function buildSideObstacles(
  scene: Scene,
  side: SilkSide,
  opts?: { edgeInsetMm?: number; includeSmallVias?: boolean },
): SilkSideObstacles {
  const silkLayer = sideToSilkLayer(side);
  const copperLayer = sideToCopperLayer(side);
  const edgeInsetMm = Math.max(0.15, opts?.edgeInsetMm ?? 0.4);
  const board = boundsNmToRectMm(scene.board);
  const usable: RectMm = {
    minX: board.minX + edgeInsetMm,
    minY: board.minY + edgeInsetMm,
    maxX: board.maxX - edgeInsetMm,
    maxY: board.maxY - edgeInsetMm,
  };

  const pads: SilkPadObstacle[] = [];
  const holes: SilkHoleObstacle[] = [];
  const hardBoxes: RectMm[] = [];
  const bodies: SilkBodyEntry[] = [];

  for (const part of scene.parts) {
    const isNonBom = part.addIntoBom === false;

    // 1. Pads exposed on this copper side & ALL drilled holes (including non-BOM mounting holes MH1..MH4!)
    for (const pin of part.pins) {
      const holeW = typeof pin.holeWidthNm === 'number' && pin.holeWidthNm > 0 ? pin.holeWidthNm / 1e6 : 0;
      const holeH = typeof pin.holeHeightNm === 'number' && pin.holeHeightNm > 0 ? pin.holeHeightNm / 1e6 : holeW;
      const isDrilled = pin.layer === 12 || pin.layer === 3 || holeW > 0 || holeH > 0;
      const pBox = boundsNmToRectMm(pin.bounds);
      const isNpthHole = isDrilled && pin.metallized === false;
      if (!isNpthHole && padHitsCopperLayer(pin.layer, copperLayer)) {
        pads.push({
          ref: part.ref,
          pinNumber: pin.number,
          net: pin.net,
          box: pBox,
          isDrilled,
        });
        hardBoxes.push(pBox);
      }
      if (isDrilled) {
        let hw = holeW;
        let hh = holeH;
        const pw = rectWidth(pBox);
        const ph = rectHeight(pBox);
        if (hw <= 0 && hh <= 0) {
          hw = pw * 0.65;
          hh = ph * 0.65;
        } else if (Math.abs(hw - hh) > 0.02 && pw > 0 && ph > 0 && (hw > hh) !== (pw > ph)) {
          const tmp = hw;
          hw = hh;
          hh = tmp;
        }
        const holeDiaMm = Math.max(hw, hh);
        if (holeDiaMm >= 0.35) {
          const xMm = pin.xNm / 1e6;
          const yMm = pin.yNm / 1e6;
          const isSlot = Math.abs(hw - hh) > 0.05;
          const hBox: RectMm = {
            minX: xMm - hw * 0.5,
            minY: yMm - hh * 0.5,
            maxX: xMm + hw * 0.5,
            maxY: yMm + hh * 0.5,
          };
          const isMounting = /^MH\d|^H\d|^HOLE/i.test(part.ref.trim()) || isNonBom;
          holes.push({
            label: isMounting ? part.ref : `${part.ref}.${pin.number}`,
            xMm,
            yMm,
            radiusMm: Math.min(hw, hh) * 0.5,
            box: hBox,
            kind: isSlot ? 'slot' : isMounting ? 'npth' : 'pth',
          });
          hardBoxes.push(hBox);
        }
      }
    }

    // 2. Footprint internal holes / slots / cutouts (through-board NPTH / mounting holes / slots, even for non-BOM MH1..MH4!)
    for (const h of part.holes ?? []) {
      if (h.kind === 'copper') continue;
      const hBox = boundsNmToRectMm(h.bounds);
      const w = rectWidth(hBox);
      const hh = rectHeight(hBox);
      const r = Math.max(w, hh) * 0.5;
      if (h.kind === 'via' && !opts?.includeSmallVias && r * 2 < 0.45) continue;
      const c = rectCenter(hBox);
      const isMounting = /^MH\d|^H\d|^HOLE/i.test(part.ref.trim()) || isNonBom;
      holes.push({
        label: isMounting ? part.ref : `${part.ref}(${h.kind})`,
        xMm: c.x,
        yMm: c.y,
        radiusMm: Math.min(w, hh) * 0.5,
        box: hBox,
        kind: h.kind === 'cutout' ? 'cutout' : h.kind === 'slot' ? 'slot' : h.kind === 'via' ? 'via' : 'npth',
      });
      hardBoxes.push(hBox);
    }

    // 2b. Non-BOM mounting-hole footprints that expose neither pins nor part.holes (only frame/bounds)
    if (isNonBom) {
      if (
        part.pins.length === 0 &&
        (part.holes?.length ?? 0) === 0 &&
        /^(?:MH|H|HOLE|MTG)/i.test(part.ref.trim())
      ) {
        const fBox = boundsNmToRectMm(part.frame);
        const w = rectWidth(fBox);
        const hh = rectHeight(fBox);
        if (w >= 0.6 && hh >= 0.6) {
          const c = rectCenter(fBox);
          holes.push({
            label: part.ref,
            xMm: c.x,
            yMm: c.y,
            radiusMm: Math.min(w, hh) * 0.5,
            box: fBox,
            kind: 'npth',
          });
          hardBoxes.push(fBox);
        }
      }
      // Mechanical non-BOM items (MH*, fiducials, pinless frames) stop here;
      // real in-board electrical DNP footprints (e.g. C28, Y1, R10, J2) fall through so
      // their bodies are protected from silkscreen overlaps and get clean RefDes labels!
      const isElectricalInBoardDnp =
        part.pins.some((pin) => Boolean(pin.net?.trim())) &&
        !/^(?:MH|H|FID|HOLE|MNT|MTG)\d*$/i.test(part.ref.trim()) &&
        part.bounds.maxXNm > scene.board.minXNm &&
        part.bounds.minXNm < scene.board.maxXNm &&
        part.bounds.maxYNm > scene.board.minYNm &&
        part.bounds.minYNm < scene.board.maxYNm;
      if (!isElectricalInBoardDnp) continue;
    }

    // 3. Same-side component body
    if (part.layer === copperLayer) {
      const fBox = boundsNmToRectMm(part.frame);
      const w = rectWidth(fBox);
      const h = rectHeight(fBox);
      const c = rectCenter(fBox);
      const isConnector =
        CONNECTOR_REF_RE.test(part.ref.trim()) || (Boolean(part.name) && CONNECTOR_NAME_RE.test(part.name ?? ''));
      const isLargeIc =
        !isConnector &&
        /^U\d+/i.test(part.ref.trim()) &&
        part.pins.length >= 8 &&
        Math.min(w, h) >= 3.8;
      const nearEdge =
        fBox.minX <= board.minX + 1.5 ||
        fBox.maxX >= board.maxX - 1.5 ||
        fBox.minY <= board.minY + 1.5 ||
        fBox.maxY >= board.maxY - 1.5;
      bodies.push({
        id: part.id,
        ref: part.ref,
        name: part.name ?? '',
        box: fBox,
        widthMm: w,
        heightMm: h,
        cxMm: c.x,
        cyMm: c.y,
        isLargeIc,
        isConnector,
        isEdgePart: isConnector && nearEdge,
      });
    }
  }

  // 4. Free board vias, internal board cutouts (`boardHoles`) & standalone hole/cutout obstacles
  for (const v of scene.vias ?? []) {
    const holeMm = v.holeNm / 1e6;
    const diamMm = Math.max(v.diameterNm / 1e6, holeMm + 0.15);
    if (opts?.includeSmallVias || holeMm >= 0.45) {
      const r = diamMm * 0.5;
      const xMm = v.xNm / 1e6;
      const yMm = v.yNm / 1e6;
      const vBox: RectMm = { minX: xMm - r, minY: yMm - r, maxX: xMm + r, maxY: yMm + r };
      holes.push({ label: `Via(${v.net || v.id})`, xMm, yMm, radiusMm: holeMm * 0.5, box: vBox, kind: 'via' });
      hardBoxes.push(vBox);
    }
  }
  for (let hi = 0; hi < (scene.boardHoles?.length ?? 0); hi++) {
    const poly = scene.boardHoles![hi];
    if (!poly || poly.length < 3) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of poly) {
      const x = pt.xNm / 1e6;
      const y = pt.yNm / 1e6;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (maxX > minX && maxY > minY) {
      const cBox: RectMm = { minX, minY, maxX, maxY };
      const c = rectCenter(cBox);
      holes.push({
        label: `CUTOUT${hi + 1}`,
        xMm: c.x,
        yMm: c.y,
        radiusMm: Math.min(maxX - minX, maxY - minY) * 0.5,
        box: cBox,
        kind: 'cutout',
      });
      hardBoxes.push(cBox);
    }
  }
  for (const obs of scene.obstacles ?? []) {
    if (obs.type === 'BoardVoid' || obs.layer === 11) {
      const vBox = boundsNmToRectMm(obs.bounds);
      hardBoxes.push(vBox);
      // Only add interior cutouts (not outer chamfered-corner board void triangles that hug board edges)
      const interior =
        vBox.minX > board.minX + 0.4 &&
        vBox.maxX < board.maxX - 0.4 &&
        vBox.minY > board.minY + 0.4 &&
        vBox.maxY < board.maxY - 0.4;
      if (interior && !(scene.boardHoles?.length)) {
        const c = rectCenter(vBox);
        holes.push({
          label: 'CUTOUT',
          xMm: c.x,
          yMm: c.y,
          radiusMm: Math.min(rectWidth(vBox), rectHeight(vBox)) * 0.5,
          box: vBox,
          kind: 'cutout',
        });
      }
    } else if (/hole|npth|slot/i.test(obs.type) || (obs.type === 'Pad' && (obs.layer === 12 || obs.layer === 3))) {
      const hBox = boundsNmToRectMm(obs.bounds);
      const w = rectWidth(hBox);
      const hh = rectHeight(hBox);
      if (Math.max(w, hh) >= 0.35) {
        const c = rectCenter(hBox);
        holes.push({
          label: obs.net ? `${obs.type}(${obs.net})` : 'HOLE',
          xMm: c.x,
          yMm: c.y,
          radiusMm: Math.min(w, hh) * 0.5,
          box: hBox,
          kind: /slot/i.test(obs.type) || Math.abs(w - hh) > 0.05 ? 'slot' : 'npth',
        });
        hardBoxes.push(hBox);
      }
    } else if (obs.type === 'Via' && !(scene.vias?.length)) {
      const vBox = boundsNmToRectMm(obs.bounds);
      if (opts?.includeSmallVias || Math.max(rectWidth(vBox), rectHeight(vBox)) >= 0.8) {
        const c = rectCenter(vBox);
        holes.push({
          label: `Via(${obs.net || obs.id})`,
          xMm: c.x,
          yMm: c.y,
          radiusMm: Math.max(rectWidth(vBox), rectHeight(vBox)) * 0.35,
          box: vBox,
          kind: 'via',
        });
        hardBoxes.push(vBox);
      }
    }
  }

  // 5. Existing silkscreen primitives on this side
  const footprintSilk: SilkSideObstacles['footprintSilk'] = [];
  const existingTexts: SilkSideObstacles['existingTexts'] = [];
  for (const ink of scene.silk ?? []) {
    if (ink.layer !== silkLayer) continue;
    const sBox = boundsNmToRectMm(ink.bounds);
    if (ink.type === 'String' || ink.type === 'Attribute') {
      existingTexts.push({
        id: ink.id,
        owner: ink.owner,
        type: ink.type,
        box: sBox,
        locked: ink.locked,
        ...(typeof ink.mirror === 'boolean' ? { mirror: ink.mirror } : {}),
        ...(typeof ink.text === 'string' && ink.text.trim() ? { text: ink.text.trim() } : {}),
        ...(typeof ink.rotationDeg === 'number' && Number.isFinite(ink.rotationDeg) ? { rotationDeg: ink.rotationDeg } : {}),
      });
    } else {
      footprintSilk.push({ id: ink.id, owner: ink.owner, box: sBox });
    }
  }

  return {
    side,
    silkLayer,
    copperLayer,
    board,
    usable,
    pads,
    holes,
    hardBoxes,
    bodies,
    footprintSilk,
    existingTexts,
  };
}

/**
 * Find the top-K disjoint largest empty rectangles on a PCB side (using O(W*H)
 * largest-rectangle-in-histogram DP) avoiding all pads, holes, component bodies,
 * and extra occupied silkscreen boxes.
 */
export function findEmptyRectsOnSide(
  obstacles: SilkSideObstacles,
  extraOccupiedBoxes: ReadonlyArray<RectMm> = [],
  opts?: {
    minWidthMm?: number;
    minHeightMm?: number;
    marginMm?: number;
    maxResults?: number;
    avoidComponentBodies?: boolean;
  },
): EmptyRectCandidate[] {
  const usable = obstacles.usable;
  const spanW = rectWidth(usable);
  const spanH = rectHeight(usable);
  if (spanW <= 1 || spanH <= 1) return [];

  const minW = Math.max(1.5, opts?.minWidthMm ?? 4.0);
  const minH = Math.max(1.2, opts?.minHeightMm ?? 2.2);
  const margin = Math.max(0.15, opts?.marginMm ?? 0.35);
  const maxResults = Math.max(1, Math.min(8, opts?.maxResults ?? 4));
  const avoidBodies = opts?.avoidComponentBodies !== false;

  // Adaptive cell size keeps grid fast (<= 180 x 180) while preserving ~0.5 mm precision on typical boards
  const step = Math.max(0.5, Math.ceil(Math.max(spanW, spanH) / 160 * 4) / 4);
  const cols = Math.max(1, Math.floor(spanW / step));
  const rows = Math.max(1, Math.floor(spanH / step));
  const blocked = new Uint8Array(rows * cols);

  const markBox = (r: RectMm, pad: number) => {
    const c0 = Math.max(0, Math.floor((r.minX - pad - usable.minX) / step));
    const c1 = Math.min(cols - 1, Math.floor((r.maxX + pad - usable.minX) / step));
    const r0 = Math.max(0, Math.floor((r.minY - pad - usable.minY) / step));
    const r1 = Math.min(rows - 1, Math.floor((r.maxY + pad - usable.minY) / step));
    if (c0 > c1 || r0 > r1) return;
    for (let ry = r0; ry <= r1; ry++) {
      const rowOff = ry * cols;
      for (let cx = c0; cx <= c1; cx++) {
        blocked[rowOff + cx] = 1;
      }
    }
  };

  for (const hb of obstacles.hardBoxes) markBox(hb, margin);
  if (avoidBodies) {
    for (const b of obstacles.bodies) markBox(b.box, margin);
  }
  for (const eb of extraOccupiedBoxes) markBox(eb, margin);

  const results: EmptyRectCandidate[] = [];
  const heights = new Int32Array(cols);
  const stack: number[] = [];

  for (let iter = 0; iter < maxResults; iter++) {
    heights.fill(0);
    let bestAreaCells = 0;
    let bestR0 = 0;
    let bestR1 = -1;
    let bestC0 = 0;
    let bestC1 = -1;

    for (let ry = 0; ry < rows; ry++) {
      const rowOff = ry * cols;
      for (let cx = 0; cx < cols; cx++) {
        heights[cx] = blocked[rowOff + cx] ? 0 : heights[cx] + 1;
      }
      stack.length = 0;
      for (let cx = 0; cx <= cols; cx++) {
        const h = cx === cols ? 0 : heights[cx];
        while (stack.length > 0 && heights[stack[stack.length - 1]] > h) {
          const topIdx = stack.pop()!;
          const rectH = heights[topIdx];
          const leftCol = stack.length === 0 ? 0 : stack[stack.length - 1] + 1;
          const rectW = cx - leftCol;
          const wMm = rectW * step;
          const hMm = rectH * step;
          if (wMm >= minW && hMm >= minH) {
            const areaCells = rectW * rectH;
            if (areaCells > bestAreaCells) {
              bestAreaCells = areaCells;
              bestC0 = leftCol;
              bestC1 = cx - 1;
              bestR1 = ry;
              bestR0 = ry - rectH + 1;
            }
          }
        }
        stack.push(cx);
      }
    }

    if (bestAreaCells <= 0) break;

    const box: RectMm = {
      minX: round3(usable.minX + bestC0 * step),
      minY: round3(usable.minY + bestR0 * step),
      maxX: round3(Math.min(usable.maxX, usable.minX + (bestC1 + 1) * step)),
      maxY: round3(Math.min(usable.maxY, usable.minY + (bestR1 + 1) * step)),
    };
    const wMm = round3(rectWidth(box));
    const hMm = round3(rectHeight(box));
    results.push({
      side: obstacles.side,
      box,
      widthMm: wMm,
      heightMm: hMm,
      areaMm2: round3(wMm * hMm),
      cxMm: round3((box.minX + box.maxX) * 0.5),
      cyMm: round3((box.minY + box.maxY) * 0.5),
    });

    // Mark selected rectangle as occupied so next iteration finds the next disjoint empty region
    for (let ry = bestR0; ry <= bestR1; ry++) {
      const rowOff = ry * cols;
      for (let cx = bestC0; cx <= bestC1; cx++) {
        blocked[rowOff + cx] = 1;
      }
    }
  }

  return results;
}
