/**
 * Semantic PCB Silkscreen Annotation Planner (`autoAnnotations.ts`).
 *
 * Reads live `Scene` geometry + optional `.eda-agent/pcb-brief.yaml` to draft high-value,
 * collision-free engineering silkscreen annotations:
 * 1. Connector / Header / Debug Port pin labels (smart net abbreviation, aligned along pin row).
 * 2. Interactive & polarity cues (buttons: RST/BOOT/PWR; LEDs: PWR/ACT/TX/RX; power connectors: +/-).
 * 3. Board nameplate (title + revision + optional date) auto-placed in the largest clean blank zone,
 *    optionally styled with a crisp reverse-video silkscreen bar (`reverse: true`).
 *
 * Shares the exact same Top/Bottom pad, hole, and designator obstacle model so annotations never
 * collide with pads or component designators.
 */
import type { PcbBrief } from '@eda-pi/protocol';
import type { PcbPatch, PcbSilkPolylineAddOp, PcbSilkTextAddOp } from '../pcbPatch.js';
import type { Body, Scene } from '../scene.js';
import {
  buildSideObstacles,
  estimateTextBoxMm,
  findEmptyRectsOnSide,
  rectCenter,
  rectHeight,
  rectInside,
  rectOverlaps,
  rectWidth,
} from './emptyRects.js';
import {
  boundsNmToRectMm,
  round3,
  round4,
  sideToSilkLayer,
  type EmptyRectCandidate,
  type RectMm,
  type SilkSide,
} from './types.js';

export interface AutoAnnotationsOptions {
  brief?: PcbBrief | null;
  includePinLabels?: boolean;
  includeInteractiveLabels?: boolean;
  includeNameplate?: boolean;
  boardTitle?: string;
  revision?: string;
  dateText?: string;
  nameplateSide?: SilkSide | 'auto';
  useReverseBars?: boolean;
  pinLabelFontSizeMm?: number;
  nameplateFontSizeMm?: number;
  extraOccupiedTop?: ReadonlyArray<RectMm>;
  extraOccupiedBottom?: ReadonlyArray<RectMm>;
  /** Optional IDs of prior managed annotations to atomically remove before creating fresh ones. */
  replaceManagedTextIds?: string[];
  replaceManagedPolylineIds?: string[];
}

export interface AutoAnnotationsResult {
  patch: PcbPatch;
  stats: {
    pinLabels: number;
    interactiveLabels: number;
    polarityMarks: number;
    nameplateTexts: number;
    polylines: number;
    skippedCrowded: number;
  };
  nameplateRect?: EmptyRectCandidate;
  emptyZones: { top: EmptyRectCandidate[]; bottom: EmptyRectCandidate[] };
  warnings: string[];
}

const HEADER_REF_RE = /^(?:J|P|H|HDR|CN|CON|DBG|SWD|UART|TP)\d*$/i;
const HEADER_NAME_RE = /HDR|HEADER|PIN|CONN|JST|PH2|XH2|GH1|SH1|DEBUG|SWD|UART|TERMINAL|SCREW|BLOCK/i;
const BUTTON_REF_RE = /^(?:SW|KEY|BTN|K)\d*$/i;
const LED_REF_RE = /^(?:LED|DL|DS)\d*$/i;
const LED_NAME_RE = /\bLED\b|0603[-_]?LED|0805[-_]?LED|WS2812/i;

/** Smartly abbreviate verbose schematic net names into crisp PCB silkscreen pin labels (<= 6 chars). */
export function abbreviatePinNetForSilk(netRaw: string): string {
  const net = String(netRaw ?? '').trim();
  if (!net || /^\$1N\d+$/i.test(net) || /^NET[_-]?\d+$/i.test(net) || /^NC$/i.test(net)) return '';
  const up = net.toUpperCase();

  // Grounds
  if (/^(?:GND|AGND|DGND|PGND|VSS|GND_.*|.*_GND)$/.test(up)) {
    if (up === 'AGND' || up === 'PGND') return up;
    return 'GND';
  }
  // Power rails (e.g. VCC_3V3_S5 -> 3V3, VDD_5V0_CORE -> 5V, VBUS_IN -> VBUS, VBAT_PROT -> VBAT)
  const voltMatch = /(?:^|[_-])(\d+V\d*|\d+\.\d+V)(?:$|[_-])/.exec(up);
  if (/^(?:VCC|VDD|VBUS|VBAT|VIN|VOUT|VSYS|\+\d)/.test(up)) {
    if (up.startsWith('VBUS')) return 'VBUS';
    if (up.startsWith('VBAT')) return 'VBAT';
    if (up.startsWith('VIN')) return 'VIN';
    if (voltMatch) {
      const v = voltMatch[1].replace(/V0$/, 'V');
      return v;
    }
    if (up.length <= 5) return up;
  }
  // Standard debug/serial/bus signals
  if (/SWDIO/.test(up)) return 'DIO';
  if (/SWCLK/.test(up)) return 'CLK';
  if (/(?:^|_)TXD?\d*$|UART.*_TX/.test(up)) return 'TX';
  if (/(?:^|_)RXD?\d*$|UART.*_RX/.test(up)) return 'RX';
  if (/(?:^|_)SDA\d*$/.test(up)) return 'SDA';
  if (/(?:^|_)SCL\d*$/.test(up)) return 'SCL';
  if (/(?:^|_)MOSI\d*$/.test(up)) return 'MOSI';
  if (/(?:^|_)MISO\d*$/.test(up)) return 'MISO';
  if (/(?:^|_)S?CLK\d*$|SPI.*_CLK/.test(up)) return 'SCK';
  if (/(?:^|_)(?:CS|NSS|SS)\d*N?$/.test(up)) return 'CS';
  if (/(?:^|_)(?:NRST|RST|RESET|RSTB|RST_N|RST_L)$/.test(up)) return 'RST';
  if (/(?:^|_)(?:BOOT\d*|BOOT0)$/.test(up)) return up.includes('0') ? 'BOOT0' : 'BOOT';
  if (/CAN.*_H$/.test(up)) return 'CANH';
  if (/CAN.*_L$/.test(up)) return 'CANL';
  if (/USB.*D[P+]|D_P$|DP$/.test(up)) return 'D+';
  if (/USB.*D[MN-]|D_N$|DM$/.test(up)) return 'D-';

  // Generic short suffix fallback
  const cleaned = up.replace(/^(?:MCU|SOC|SYS|EXT|DBG|IO|GPIO|PIN)_/, '');
  if (cleaned.length <= 6) return cleaned;
  const parts = cleaned.split('_').filter(Boolean);
  const tail = parts[parts.length - 1];
  return (tail && tail.length <= 6 ? tail : cleaned.slice(0, 6));
}

function inferButtonLabel(part: Body): string {
  const nets = part.pins.map((p) => p.net.toUpperCase()).join(' ');
  if (/RST|RESET|NRST/.test(nets)) return 'RST';
  if (/BOOT/.test(nets)) return 'BOOT';
  if (/PWR|POWER|ONOFF/.test(nets)) return 'PWR';
  if (/REC|RECOVERY/.test(nets)) return 'REC';
  if (/MODE/.test(nets)) return 'MODE';
  return part.ref.toUpperCase();
}

function inferLedLabel(part: Body): string {
  const nets = part.pins.map((p) => p.net.toUpperCase()).join(' ');
  if (/TX/.test(nets)) return 'TX';
  if (/RX/.test(nets)) return 'RX';
  if (/CHG|CHARGE|STAT/.test(nets)) return 'CHG';
  if (/ACT|BUSY|STATUS|RUN/.test(nets)) return 'ACT';
  if (/ERR|FAULT|ALM/.test(nets)) return 'ERR';
  if (/VCC|VDD|3V3|5V|VBUS/.test(nets) && !/GPIO|IO|PA|PB|PC/.test(nets)) return 'PWR';
  return '';
}

function isAnnotatableConnector(part: Body): boolean {
  if (part.pins.length < 2 || part.pins.length > 26) return false;
  const ref = part.ref.trim();
  const name = (part.name ?? '').trim();
  // Skip high-density USB-C / RJ45 / HDMI / SD card slots where individual pin labels wouldn't fit
  if (/TYPE[-_]?C|USB[-_]?C|HDMI|RJ45|MICRO[-_]?SD|TF[-_]?CARD|FPC/i.test(name)) return false;
  if (!HEADER_REF_RE.test(ref) && !HEADER_NAME_RE.test(name)) return false;
  // Require reasonable pitch (>= 1.25 mm between adjacent pins) so labels are legible
  if (part.pins.length >= 2) {
    let minPitch = Infinity;
    for (let i = 0; i < part.pins.length; i++) {
      for (let j = i + 1; j < part.pins.length; j++) {
        const d = Math.hypot(part.pins[i].xNm - part.pins[j].xNm, part.pins[i].yNm - part.pins[j].yNm) / 1e6;
        if (d > 0.2 && d < minPitch) minPitch = d;
      }
    }
    if (minPitch < 1.2) return false;
  }
  return true;
}

export function buildAutoAnnotationsSilkPatch(
  scene: Scene,
  options: AutoAnnotationsOptions = {},
): AutoAnnotationsResult {
  const includePinLabels = options.includePinLabels !== false;
  const includeInteractive = options.includeInteractiveLabels !== false;
  const includeNameplate = options.includeNameplate !== false;
  const useReverseBars = options.useReverseBars === true;
  const pinFs = Math.max(0.8, Math.min(1.5, options.pinLabelFontSizeMm ?? 0.85));
  const pinLw = 0.15;
  const nameplateFs = Math.max(1.0, Math.min(2.6, options.nameplateFontSizeMm ?? 1.4));

  const topObs = buildSideObstacles(scene, 'top');
  const botObs = buildSideObstacles(scene, 'bottom');
  const occupiedBySide: Record<SilkSide, RectMm[]> = {
    top: [
      ...(options.extraOccupiedTop ?? []),
      ...topObs.existingTexts.map((t) => t.box),
    ],
    bottom: [
      ...(options.extraOccupiedBottom ?? []),
      ...botObs.existingTexts.map((t) => t.box),
    ],
  };

  const addSilkTexts: PcbSilkTextAddOp[] = [];
  const addSilkPolylines: PcbSilkPolylineAddOp[] = [];
  const warnings: string[] = [];
  const stats = {
    pinLabels: 0,
    interactiveLabels: 0,
    polarityMarks: 0,
    nameplateTexts: 0,
    polylines: 0,
    skippedCrowded: 0,
  };

  const tryPlaceText = (
    side: SilkSide,
    text: string,
    candidates: Array<{ x: number; y: number; rot: 0 | 90 }>,
    fontSizeMm: number,
    lineWidthMm: number,
    tag: string,
    reverse = false,
  ): RectMm | null => {
    const obs = side === 'bottom' ? botObs : topObs;
    const occ = occupiedBySide[side];
    const layer = sideToSilkLayer(side);
    // EasyEDA Pro Layer 4 natively mirrors bottom text when `mirror = false`; setting `true` double-mirrors!
    const mirror = false;

    for (const c of candidates) {
      const box = estimateTextBoxMm(text, c.x, c.y, fontSizeMm, c.rot, { reverse });
      if (!rectInside(box, obs.usable, 0.02)) continue;
      if (obs.hardBoxes.some((hb) => rectOverlaps(box, hb, 0.18))) continue;
      if (occ.some((ob) => rectOverlaps(box, ob, 0.15))) continue;
      addSilkTexts.push({
        layer,
        xMm: round4(c.x),
        yMm: round4(c.y),
        text,
        fontSizeMm: round3(fontSizeMm),
        lineWidthMm: round3(Math.max(0.15, lineWidthMm)),
        rotationDeg: c.rot,
        alignMode: 5,
        mirror,
        ...(reverse ? { reverse: true, expansionMm: 0.25, fontFamily: 'Arial' } : {}),
        tag,
      });
      occ.push(box);
      return box;
    }
    stats.skippedCrowded++;
    return null;
  };

  // 1. Connector / Header Pin Labels & Power Polarity (+/-)
  if (includePinLabels) {
    for (const part of scene.parts) {
      if (part.addIntoBom === false || !isAnnotatableConnector(part)) continue;
      const side: SilkSide = part.layer === 2 ? 'bottom' : 'top';
      const bodyBox = boundsNmToRectMm(part.frame);
      const bodyCenter = rectCenter(bodyBox);
      const pinsMm = part.pins.map((p) => ({
        number: p.number,
        net: p.net,
        label: abbreviatePinNetForSilk(p.net),
        x: p.xNm / 1e6,
        y: p.yNm / 1e6,
        box: boundsNmToRectMm(p.bounds),
      }));

      // Determine row orientation (horizontal header vs vertical header)
      const xs = pinsMm.map((p) => p.x);
      const ys = pinsMm.map((p) => p.y);
      const spanX = Math.max(...xs) - Math.min(...xs);
      const spanY = Math.max(...ys) - Math.min(...ys);
      const isHorizRow = spanX >= spanY;
      const rot: 0 | 90 = isHorizRow ? 90 : 0;

      // Check for 2-pin power connector (+/- polarity cues)
      const is2PinPower =
        pinsMm.length === 2 &&
        pinsMm.some((p) => p.label === 'GND') &&
        pinsMm.some((p) => p.label && p.label !== 'GND' && /^(?:3V3|5V|12V|24V|VIN|VBUS|VBAT|\d+V)/.test(p.label));

      // Deduplicate closely spaced identical labels on the same connector (e.g. mechanical shield/mounting GND tabs)
      const placedConnectorLabels: Array<{ text: string; x: number; y: number }> = [];
      for (const pin of pinsMm) {
        if (!pin.label) continue;
        const text = is2PinPower ? (pin.label === 'GND' ? '-' : `+${pin.label}`) : pin.label;
        if (
          placedConnectorLabels.some(
            (prev) => prev.text === text && Math.hypot(prev.x - pin.x, prev.y - pin.y) < 3.0,
          )
        ) {
          continue;
        }
        // Keep tiny connector pin labels crisp normal text (never reverse-video pills that blur/overlap adjacent pins)
        const sample = estimateTextBoxMm(text, 0, 0, pinFs, rot, { reverse: false });
        const tw = rectWidth(sample);
        const th = rectHeight(sample);
        const cands: Array<{ x: number; y: number; rot: 0 | 90 }> = [];

        if (isHorizRow) {
          // Place vertically above or below the pin outside the connector body
          const dirOut = pin.y >= bodyCenter.y ? 1 : -1;
          for (const d of [dirOut, -dirOut]) {
            const baseY = d > 0 ? Math.max(bodyBox.maxY, pin.box.maxY) : Math.min(bodyBox.minY, pin.box.minY);
            for (const extra of [0.45, 0.95, 1.5]) {
              cands.push({ x: pin.x, y: baseY + d * (extra + th * 0.5), rot: 90 });
            }
          }
        } else {
          // Place horizontally to the left or right of the pin outside the connector body
          const dirOut = pin.x >= bodyCenter.x ? 1 : -1;
          for (const d of [dirOut, -dirOut]) {
            const baseX = d > 0 ? Math.max(bodyBox.maxX, pin.box.maxX) : Math.min(bodyBox.minX, pin.box.minX);
            for (const extra of [0.45, 0.95, 1.5]) {
              cands.push({ x: baseX + d * (extra + tw * 0.5), y: pin.y, rot: 0 });
            }
          }
        }

        const placedBox = tryPlaceText(side, text, cands, pinFs, pinLw, is2PinPower ? 'polarity' : 'pin_label', false);
        if (placedBox) {
          placedConnectorLabels.push({ text, x: pin.x, y: pin.y });
          if (is2PinPower) stats.polarityMarks++;
          else stats.pinLabels++;
        }
      }
    }
  }

  // 2. Interactive Component Labels (Buttons & Indicator LEDs)
  if (includeInteractive) {
    for (const part of scene.parts) {
      if (part.addIntoBom === false) continue;
      const ref = part.ref.trim();
      const name = (part.name ?? '').trim();
      const isBtn = BUTTON_REF_RE.test(ref);
      const isLed = LED_REF_RE.test(ref) || LED_NAME_RE.test(name);
      if (!isBtn && !isLed) continue;

      const label = isBtn ? inferButtonLabel(part) : inferLedLabel(part);
      if (!label) continue;
      const side: SilkSide = part.layer === 2 ? 'bottom' : 'top';
      const bb = boundsNmToRectMm(part.frame);
      const c = rectCenter(bb);
      const sample = estimateTextBoxMm(label, 0, 0, 0.9, 0);
      const tw = rectWidth(sample);
      const th = rectHeight(sample);
      const cands: Array<{ x: number; y: number; rot: 0 | 90 }> = [
        { x: c.x, y: bb.maxY + 0.55 + th * 0.5, rot: 0 },
        { x: c.x, y: bb.minY - 0.55 - th * 0.5, rot: 0 },
        { x: bb.maxX + 0.55 + tw * 0.5, y: c.y, rot: 0 },
        { x: bb.minX - 0.55 - tw * 0.5, y: c.y, rot: 0 },
      ];
      if (tryPlaceText(side, label, cands, 0.9, 0.15, isBtn ? 'button_label' : 'led_label', false)) {
        stats.interactiveLabels++;
      }
    }
  }

  // 3. Empty Zone Discovery + Board Nameplate
  const topEmpty = findEmptyRectsOnSide(topObs, occupiedBySide.top, { minWidthMm: 6, minHeightMm: 3, maxResults: 4 });
  const botEmpty = findEmptyRectsOnSide(botObs, occupiedBySide.bottom, { minWidthMm: 6, minHeightMm: 3, maxResults: 4 });
  let nameplateRect: EmptyRectCandidate | undefined;

  if (includeNameplate) {
    const rawTitle =
      options.boardTitle?.trim() ||
      (options.brief && typeof (options.brief as unknown as Record<string, unknown>).project_name === 'string'
        ? String((options.brief as unknown as Record<string, unknown>).project_name).trim()
        : '') ||
      'PCB';
    const rev = options.revision?.trim() || 'Rev 1.0';
    const rawDate = options.dateText?.trim() || '';
    const dateLine = /^auto$/i.test(rawDate)
      ? (() => {
          const now = new Date();
          return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        })()
      : rawDate;
    const titleLine = rawTitle.slice(0, 28);
    const subLine = dateLine ? `${rev}  ${dateLine}` : rev;

    const candidateSides: SilkSide[] =
      options.nameplateSide === 'top'
        ? ['top']
        : options.nameplateSide === 'bottom'
          ? ['bottom']
          : ['bottom', 'top'];

    let picked: EmptyRectCandidate | undefined;
    for (const s of candidateSides) {
      const list = s === 'bottom' ? botEmpty : topEmpty;
      if (list[0] && (!picked || list[0].areaMm2 > picked.areaMm2)) {
        picked = list[0];
      }
    }

    if (picked) {
      nameplateRect = picked;
      const side = picked.side;
      const layer = sideToSilkLayer(side);
      // EasyEDA Pro Layer 4 natively renders bottom-readable text when `mirror = false`
      const mirror = false;
      // Scale nameplate font size cleanly to fit available empty rect
      const maxTitleFs = Math.min(
        nameplateFs,
        Math.max(0.85, (picked.widthMm - 1.2) / Math.max(4, titleLine.length * 0.72)),
        Math.max(0.85, (picked.heightMm - 1.4) * 0.42),
      );
      const subFs = Math.max(0.8, round3(maxTitleFs * 0.72));
      const titleFs = round3(Math.max(0.85, maxTitleFs));
      const titleLw = round3(Math.max(0.15, titleFs * 0.14));
      const subLw = round3(Math.max(0.15, subFs * 0.15));

      const lineGap = (titleFs + subFs) * 0.65 + 0.35;
      const titleY = round4(picked.cyMm + lineGap * 0.45);
      const subY = round4(picked.cyMm - lineGap * 0.55);

      const titleBox = estimateTextBoxMm(titleLine, picked.cxMm, titleY, titleFs, 0, { reverse: useReverseBars });
      const subBox = estimateTextBoxMm(subLine, picked.cxMm, subY, subFs, 0);

      if (rectInside(titleBox, picked.box, 0.25)) {
        addSilkTexts.push({
          layer,
          xMm: round4(picked.cxMm),
          yMm: titleY,
          text: titleLine,
          fontSizeMm: titleFs,
          lineWidthMm: titleLw,
          rotationDeg: 0,
          alignMode: 5,
          mirror,
          ...(useReverseBars ? { reverse: true, expansionMm: 0.3, fontFamily: 'Arial' } : {}),
          tag: 'nameplate',
        });
        occupiedBySide[side].push(titleBox);
        stats.nameplateTexts++;

        if (rectInside(subBox, picked.box, 0.25)) {
          addSilkTexts.push({
            layer,
            xMm: round4(picked.cxMm),
            yMm: subY,
            text: subLine,
            fontSizeMm: subFs,
            lineWidthMm: subLw,
            rotationDeg: 0,
            alignMode: 5,
            mirror,
            tag: 'nameplate',
          });
          occupiedBySide[side].push(subBox);
          stats.nameplateTexts++;
        }

        // Subtle crisp frame polyline around nameplate if plenty of breathing room
        const frameW = Math.max(rectWidth(titleBox), rectWidth(subBox)) + 1.0;
        const frameH = titleBox.maxY - subBox.minY + 0.8;
        const frameBox: RectMm = {
          minX: round4(picked.cxMm - frameW * 0.5),
          minY: round4((titleBox.maxY + subBox.minY) * 0.5 - frameH * 0.5),
          maxX: round4(picked.cxMm + frameW * 0.5),
          maxY: round4((titleBox.maxY + subBox.minY) * 0.5 + frameH * 0.5),
        };
        if (!useReverseBars && rectInside(frameBox, picked.box, 0.05)) {
          addSilkPolylines.push({
            layer,
            pointsMm: [
              [frameBox.minX, frameBox.minY],
              [frameBox.maxX, frameBox.minY],
              [frameBox.maxX, frameBox.maxY],
              [frameBox.minX, frameBox.maxY],
            ],
            closed: true,
            lineWidthMm: 0.15,
            tag: 'nameplate_frame',
          });
          stats.polylines++;
        }
      }
    } else {
      warnings.push('顶/底两面均未检测到足够大的空白区用于自动排布板级铭牌，可用 silk.annotate 指定坐标手动添加。');
    }
  }

  const deleteSilkTextIds = (options.replaceManagedTextIds ?? []).filter((s) => typeof s === 'string' && s.trim());
  const deleteSilkPolylineIds = (options.replaceManagedPolylineIds ?? []).filter((s) => typeof s === 'string' && s.trim());

  const patch: PcbPatch = {
    label: `silk-annotations-${addSilkTexts.length}`,
    source: 'library_tool',
    ...(deleteSilkTextIds.length ? { deleteSilkTextIds } : {}),
    ...(deleteSilkPolylineIds.length ? { deleteSilkPolylineIds } : {}),
    ...(addSilkTexts.length ? { addSilkTexts } : {}),
    ...(addSilkPolylines.length ? { addSilkPolylines } : {}),
  };

  return {
    patch,
    stats,
    ...(nameplateRect ? { nameplateRect } : {}),
    emptyZones: { top: topEmpty, bottom: botEmpty },
    warnings,
  };
}
