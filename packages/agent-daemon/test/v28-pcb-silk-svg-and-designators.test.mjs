import { describe, expect, test } from 'bun:test';
import { compileSvgToSilkPatch } from '../dist/pcb/silk/svgToSilk.js';
import { buildAutoDesignatorsSilkPatch } from '../dist/pcb/silk/autoDesignators.js';
import { buildAutoAnnotationsSilkPatch, abbreviatePinNetForSilk } from '../dist/pcb/silk/autoAnnotations.js';
import { renderSilkscreenPreviewPng } from '../dist/pcb/silk/silkVisualRenderer.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';

const MM = 1_000_000;
const boxNm = (x1, y1, x2, y2) => ({
  minXNm: Math.round(x1 * MM),
  minYNm: Math.round(y1 * MM),
  maxXNm: Math.round(x2 * MM),
  maxYNm: Math.round(y2 * MM),
});

function makePart(ref, opts) {
  const {
    x,
    y,
    w = 1.6,
    h = 0.8,
    layer = 1,
    name = 'R0402',
    fixed = false,
    pins = [],
    holes = [],
  } = opts;
  const frame = boxNm(x - w / 2, y - h / 2, x + w / 2, y + h / 2);
  const builtPins =
    pins.length > 0
      ? pins.map((p, idx) => ({
          id: `${ref}_p${idx + 1}`,
          number: String(p.num ?? idx + 1),
          net: p.net ?? '',
          layer: p.layer ?? layer,
          xNm: Math.round(p.x * MM),
          yNm: Math.round(p.y * MM),
          bounds: boxNm(p.x - (p.pw ?? 0.5) / 2, p.y - (p.ph ?? 0.5) / 2, p.x + (p.pw ?? 0.5) / 2, p.y + (p.ph ?? 0.5) / 2),
          ...(p.holeMm ? { holeWidthNm: Math.round(p.holeMm * MM), holeHeightNm: Math.round(p.holeMm * MM), metallized: true } : {}),
        }))
      : [
          {
            id: `${ref}_p1`,
            number: '1',
            net: 'NET_A',
            layer,
            xNm: Math.round((x - w * 0.42) * MM),
            yNm: Math.round(y * MM),
            bounds: boxNm(x - w * 0.55, y - h * 0.45, x - w * 0.28, y + h * 0.45),
          },
          {
            id: `${ref}_p2`,
            number: '2',
            net: 'GND',
            layer,
            xNm: Math.round((x + w * 0.42) * MM),
            yNm: Math.round(y * MM),
            bounds: boxNm(x + w * 0.28, y - h * 0.45, x + w * 0.55, y + h * 0.45),
          },
        ];
  return {
    id: `comp_${ref}`,
    ref,
    name,
    layer,
    rotation: 0,
    xNm: Math.round(x * MM),
    yNm: Math.round(y * MM),
    fixed,
    frame,
    bounds: frame,
    pins: builtPins,
    ...(holes.length ? { holes } : {}),
  };
}

function makeRichTestScene() {
  const parts = [
    // Large IC on Top
    makePart('U1', {
      x: 16,
      y: 24,
      w: 8,
      h: 8,
      layer: 1,
      name: 'STM32F405',
      pins: [
        { num: '1', x: 11.8, y: 26, net: 'VCC_3V3' },
        { num: '2', x: 11.8, y: 24, net: 'GND' },
        { num: '3', x: 11.8, y: 22, net: 'UART0_DBG_TX' },
        { num: '4', x: 11.8, y: 20, net: 'UART0_DBG_RX' },
        { num: '5', x: 20.2, y: 26, net: 'SWDIO' },
        { num: '6', x: 20.2, y: 24, net: 'SWCLK' },
        { num: '7', x: 20.2, y: 22, net: 'MCU_NRST' },
        { num: '8', x: 20.2, y: 20, net: 'LED_ACT' },
      ],
    }),
    // Horizontal resistor array on Top
    makePart('R1', { x: 10, y: 12, w: 1.6, h: 0.8, layer: 1 }),
    makePart('R2', { x: 14, y: 12, w: 1.6, h: 0.8, layer: 1 }),
    makePart('R3', { x: 18, y: 12, w: 1.6, h: 0.8, layer: 1 }),
    makePart('R4', { x: 22, y: 12, w: 1.6, h: 0.8, layer: 1 }),
    // Vertical component on Top
    makePart('C1', { x: 27, y: 24, w: 0.8, h: 1.6, layer: 1, name: 'C0402' }),
    // Locked component on Top (must never be moved)
    makePart('U_LOCK', { x: 6, y: 34, w: 3, h: 3, layer: 1, fixed: true, name: 'LOCKED_IC' }),
    // Bottom-side capacitor
    makePart('C_BOT1', { x: 12, y: 24, w: 1.6, h: 0.8, layer: 2, name: 'C0603' }),
    // 4-pin Debug Header J1 on Top (vertical pin column, 2.54mm pitch)
    makePart('J1', {
      x: 5,
      y: 20,
      w: 2.54,
      h: 10.16,
      layer: 1,
      name: 'HDR-1X4-2.54',
      pins: [
        { num: '1', x: 5, y: 23.81, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'VCC_3V3_S5' },
        { num: '2', x: 5, y: 21.27, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'GND' },
        { num: '3', x: 5, y: 18.73, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'UART0_DBG_TX' },
        { num: '4', x: 5, y: 16.19, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'UART0_DBG_RX' },
      ],
    }),
    // 2-pin Power Header J2 (polarity +/-)
    makePart('J2', {
      x: 5,
      y: 7,
      w: 5.08,
      h: 2.54,
      layer: 1,
      name: 'JST-XH-2P',
      pins: [
        { num: '1', x: 3.73, y: 7, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'VDD_5V0' },
        { num: '2', x: 6.27, y: 7, pw: 1.5, ph: 1.5, layer: 12, holeMm: 0.9, net: 'GND' },
      ],
    }),
    // Reset button SW1 & Status LED1
    makePart('SW1', {
      x: 32,
      y: 8,
      w: 3.5,
      h: 2.5,
      layer: 1,
      name: 'TACT-SW',
      pins: [
        { num: '1', x: 30.2, y: 8, net: 'MCU_NRST' },
        { num: '2', x: 33.8, y: 8, net: 'GND' },
      ],
    }),
    makePart('LED1', {
      x: 32,
      y: 16,
      w: 1.6,
      h: 0.8,
      layer: 1,
      name: 'LED-0603',
      pins: [
        { num: '1', x: 31.3, y: 16, net: 'VCC_3V3' },
        { num: '2', x: 32.7, y: 16, net: 'GND' },
      ],
    }),
  ];

  return {
    target: { project: 'proj_silk', pcb: 'pcb_silk', tab: 'tab_silk' },
    selected: [],
    board: boxNm(0, 0, 60, 42),
    outlineId: 'outline_1',
    silk: [],
    parts,
    obstacles: [],
    tracks: [],
    vias: [],
  };
}

const PELICAN_ON_BICYCLE_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 160">
  <rect x="0" y="0" width="220" height="160" fill="#ffffff"/>
  <!-- Bicycle wheels & spokes -->
  <g stroke="#000000" stroke-width="0.3" fill="none">
    <circle cx="58" cy="118" r="28"/>
    <circle cx="162" cy="118" r="28"/>
    <line x1="58" y1="90" x2="58" y2="146"/>
    <line x1="30" y1="118" x2="86" y2="118"/>
    <line x1="162" y1="90" x2="162" y2="146"/>
    <line x1="134" y1="118" x2="190" y2="118"/>
  </g>
  <!-- Bicycle frame -->
  <path d="M 58 118 L 106 118 L 146 76 L 90 76 Z M 106 118 L 90 76 M 146 76 L 162 118 M 140 62 L 154 62"
        stroke="#000000" stroke-width="2.5" fill="none"/>
  <!-- Pelican body (filled) with cubic curves + wing arc -->
  <g transform="translate(8, -4)">
    <path d="M 78 68 C 70 46, 98 34, 122 44 C 134 49, 138 64, 126 74 C 110 82, 84 80, 78 68 Z" fill="#111111"/>
    <!-- Pelican head & white eye cutout hole -->
    <circle cx="126" cy="34" r="12" fill="#111111"/>
    <circle cx="129" cy="32" r="3.5" fill="#ffffff"/>
    <!-- Iconic long pelican beak + pouch -->
    <path d="M 136 30 L 178 36 Q 160 54 134 42 Z" fill="#111111"/>
    <!-- Leg to pedal -->
    <path d="M 98 76 L 106 112 A 6 6 0 0 1 114 118" stroke="#000000" stroke-width="2" fill="none"/>
  </g>
  <text x="110" y="152" font-size="14" fill="#000000">PELICAN PCB</text>
</svg>
`;

describe('v28 PCB Silkscreen Engines & SVG Compiler', () => {
  test('1. Compiles Pelican-on-a-Bicycle SVG to Gerber-grade vector silkscreen (ssl_w clamp, white eye cutout hole, Bottom mirror, auto empty zone, preview PNG)', async () => {
    const scene = makeRichTestScene();
    const res = await compileSvgToSilkPatch(scene, {
      svg: PELICAN_ON_BICYCLE_SVG,
      side: 'bottom',
      mode: 'vector',
      tag: 'pelican_bike',
    });

    expect(res.side).toBe('bottom');
    expect(res.layer).toBe(4);
    expect(res.usedEmptyRect).toBeDefined();
    expect(res.stats.polylines).toBeGreaterThanOrEqual(8);
    expect(res.stats.fills).toBeGreaterThanOrEqual(2);
    expect(res.stats.texts).toBe(1);
    expect(res.stats.clampedThinStrokes).toBeGreaterThan(0);
    expect(res.collisions.padHits).toBe(0);
    expect(res.collisions.outOfBoard).toBe(false);

    // Every emitted polyline respects JLCPCB ssl_w >= 0.15 mm floor
    for (const pl of res.patch.addSilkPolylines ?? []) {
      expect(pl.layer).toBe(4);
      expect(pl.lineWidthMm).toBeGreaterThanOrEqual(0.15);
      expect(pl.pointsMm.length).toBeGreaterThanOrEqual(2);
    }
    // White eye circle inside dark pelican head becomes an opposite-winding cutout hole ring
    const headFillWithHole = (res.patch.addSilkFills ?? []).find((f) => f.polygonsMm.length >= 2);
    expect(headFillWithHole).toBeDefined();
    // Bottom text uses mirror=false (EasyEDA Pro Layer 4 natively mirrors bottom text) & >= 0.80 mm height
    const svgTxt = (res.patch.addSilkTexts ?? [])[0];
    expect(svgTxt.text).toBe('PELICAN PCB');
    expect(svgTxt.mirror).toBe(false);
    expect(svgTxt.fontSizeMm).toBeGreaterThanOrEqual(0.8);

    // Passes copper-immutable validation
    const val = validatePcbPatchOffline(scene, res.patch, { silkscreenOnly: true });
    expect(val.ok).toBe(true);

    // Preview PNG renders cleanly with 0 alerts
    const preview = await renderSilkscreenPreviewPng(scene, res.patch, { side: 'bottom' });
    const pngBuf = Buffer.from(preview.pngBase64, 'base64');
    expect(pngBuf.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(preview.counts.bottomGraphics).toBeGreaterThan(5);
    expect(preview.alerts.length).toBe(0);
  });

  test('2. Compiles Pelican SVG in color_image mode for JLCPCB color silkscreen (valid PNG data URI)', async () => {
    const scene = makeRichTestScene();
    const res = await compileSvgToSilkPatch(scene, {
      svg: PELICAN_ON_BICYCLE_SVG,
      side: 'top',
      mode: 'color_image',
      widthMm: 16,
      tag: 'pelican_color',
    });

    expect(res.mode).toBe('color_image');
    expect(res.stats.objects).toBe(1);
    const obj = (res.patch.addSilkObjects ?? [])[0];
    expect(obj).toBeDefined();
    expect(obj.layer).toBe(3);
    expect(obj.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    const val = validatePcbPatchOffline(scene, res.patch, { silkscreenOnly: true });
    expect(val.ok).toBe(true);
  });

  test('3. Industrial silk.auto_designators enforces Top/Bottom split, 0/90 deg, CENTER align, Bottom mirror, locked guard & assembly overflow', async () => {
    const scene = makeRichTestScene();
    // Add an ultra-cramped 3x3 cluster of 0402 capacitors surrounded by pads so overflow_policy triggers cleanly
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        scene.parts.push(
          makePart(`C9${r}${c}`, {
            x: 42 + c * 1.4,
            y: 6 + r * 1.0,
            w: 1.2,
            h: 0.7,
            layer: 1,
            name: 'C0402',
          }),
        );
      }
    }

    const res = buildAutoDesignatorsSilkPatch(scene, {
      overflowPolicy: 'move_to_assembly',
      icCenter: 'prefer',
    });

    const moves = res.patch.moveDesignators ?? [];
    expect(moves.length).toBeGreaterThan(0);

    // Locked component U_LOCK must NEVER be moved
    expect(moves.some((m) => m.ref === 'U_LOCK')).toBe(false);
    expect(res.stats.skippedLocked).toBe(1);

    // Every designator uses ONLY 0° or 90°, alignMode=5, and compliant JLC font/line width
    for (const m of moves) {
      expect(m.rotationDeg === 0 || m.rotationDeg === 90).toBe(true);
      expect(m.alignMode).toBe(5);
      expect(m.fontSizeMm).toBeGreaterThanOrEqual(0.8);
      expect(m.lineWidthMm).toBeGreaterThanOrEqual(0.15);
    }

    // Bottom-side part C_BOT1 automatically gets layer=4 and mirror=false (EasyEDA Layer 4 natively mirrors)
    const cBot = moves.find((m) => m.ref === 'C_BOT1');
    expect(cBot).toBeDefined();
    expect(cBot.layer).toBe(4);
    expect(cBot.mirror).toBe(false);

    // Large IC U1 placed cleanly (prefer centered on body)
    const u1 = moves.find((m) => m.ref === 'U1');
    expect(u1).toBeDefined();
    expect(res.stats.placedIcCenter).toBeGreaterThanOrEqual(1);

    // Ultra-cramped center capacitor gracefully moves to assembly layer (9) instead of colliding on silkscreen
    expect(res.stats.movedToAssembly).toBeGreaterThanOrEqual(1);
    const asmMoved = moves.filter((m) => m.layer === 9);
    expect(asmMoved.length).toBe(res.stats.movedToAssembly);

    // Preview PNG confirms 0 pad/text overlap alerts on silkscreen!
    const preview = await renderSilkscreenPreviewPng(scene, res.patch, { side: 'both' });
    expect(preview.alerts.length).toBe(0);
  });

  test('4. Semantic silk.auto_annotations generates smart pin labels, polarity, button/LED marks, and blank-zone nameplate', () => {
    expect(abbreviatePinNetForSilk('VCC_3V3_S5')).toBe('3V3');
    expect(abbreviatePinNetForSilk('UART0_DBG_TX')).toBe('TX');
    expect(abbreviatePinNetForSilk('UART0_DBG_RX')).toBe('RX');
    expect(abbreviatePinNetForSilk('SWDIO_MCU')).toBe('DIO');
    expect(abbreviatePinNetForSilk('MCU_NRST')).toBe('RST');

    const scene = makeRichTestScene();
    const res = buildAutoAnnotationsSilkPatch(scene, {
      boardTitle: 'NANO-KIT',
      revision: 'Rev 2.0',
      useReverseBars: true,
      replaceManagedTextIds: ['old_txt_1'],
    });

    const texts = res.patch.addSilkTexts ?? [];
    const labels = texts.map((t) => t.text);
    expect(labels).toContain('3V3');
    expect(labels).toContain('TX');
    expect(labels).toContain('RX');
    expect(labels).toContain('+5V');
    expect(labels).toContain('-');
    expect(labels).toContain('RST');
    expect(labels).toContain('NANO-KIT');
    expect(labels).toContain('Rev 2.0');
    expect(res.patch.deleteSilkTextIds).toEqual(['old_txt_1']);

    // Reverse bars automatically set Arial font (EasyEDA default vector font doesn't support reverse)
    const nameplate = texts.find((t) => t.text === 'NANO-KIT');
    expect(nameplate?.reverse).toBe(true);
    expect(nameplate?.fontFamily).toBe('Arial');
    expect(res.nameplateRect).toBeDefined();
  });

  test('5. Bottom silkscreen X-mirrors SVG/preview accurately, supports white-stroke silkscreen SVGs, and flags double-mirrored L4 text (mirror=true)', async () => {
    const scene = makeRichTestScene();
    // Add an existing double-mirrored Bottom L4 silkscreen text in scene.silk (mirror: true -> backwards in 3D!)
    scene.silk.push({
      id: 'silk_bad_bot',
      owner: '',
      type: 'String',
      layer: 4,
      locked: false,
      bounds: boxNm(20, 32, 28, 34),
      mirror: true,
      text: 'DOUBLE_MIRRORED',
      rotationDeg: 0,
    });

    // Simple asymmetric arrow SVG pointing RIGHT (+X in SVG)
    const arrowSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <line x1="10" y1="50" x2="90" y2="50" stroke="#000" stroke-width="4"/>
      <line x1="70" y1="30" x2="90" y2="50" stroke="#000" stroke-width="4"/>
    </svg>`;

    // On Bottom L4 with rotationDeg=0: SVG right tip (90,50) must map to LOWER board X (mirrored in Top-View)
    const bot0 = await compileSvgToSilkPatch(scene, {
      svg: arrowSvg,
      side: 'bottom',
      xMm: 45,
      yMm: 20,
      widthMm: 10,
      heightMm: 10,
      rotationDeg: 0,
    });
    const shaft0 = bot0.patch.addSilkPolylines[0].pointsMm;
    // Start (x=10) -> board X > 45; Tip (x=90) -> board X < 45
    expect(shaft0[0][0]).toBeGreaterThan(45);
    expect(shaft0[shaft0.length - 1][0]).toBeLessThan(45);

    // Pure white-on-transparent silkscreen SVG (`stroke="#fff"`, no dark shapes) compiles cleanly instead of empty patch!
    const whiteSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60">
      <rect x="4" y="4" width="92" height="52" fill="none" stroke="#fff" stroke-width="2"/>
      <circle cx="50" cy="30" r="8" fill="#ffffff"/>
    </svg>`;
    const whiteCompiled = await compileSvgToSilkPatch(scene, {
      svg: whiteSvg,
      side: 'bottom',
      xMm: 40,
      yMm: 25,
      widthMm: 16,
    });
    expect(whiteCompiled.stats.polylines).toBeGreaterThanOrEqual(1);
    expect(whiteCompiled.stats.fills).toBeGreaterThanOrEqual(1);

    // On Bottom L4 with rotationDeg=90 (90° CCW in bottom-face viewer frame): SVG right tip (90,50) points UP (+Y)!
    const bot90 = await compileSvgToSilkPatch(scene, {
      svg: arrowSvg,
      side: 'bottom',
      xMm: 45,
      yMm: 20,
      widthMm: 10,
      heightMm: 10,
      rotationDeg: 90,
    });
    const shaft90 = bot90.patch.addSilkPolylines[0].pointsMm;
    expect(shaft90[shaft90.length - 1][1]).toBeGreaterThan(shaft90[0][1]);

    // Preview on bottom MUST detect the double-mirrored existing scene.silk text (`bottom_mirror` alert)!
    const preview = await renderSilkscreenPreviewPng(scene, bot0.patch, { side: 'bottom' });
    expect(preview.alerts.some((a) => a.kind === 'bottom_mirror' && a.label.includes('DOUBLE_MIRRORED'))).toBe(true);
  });
});
