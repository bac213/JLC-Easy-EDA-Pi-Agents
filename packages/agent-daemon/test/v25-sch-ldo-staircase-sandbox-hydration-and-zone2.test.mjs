import { describe, test, expect } from 'bun:test';
import {
  clearSymbolGeometryCache,
  getSymbolGeometry,
  resolveComponentTextLabels,
} from '../dist/tools/edaGeometry.js';
import {
  clearDraftBlueprintCache,
  editSchematicPrimitives,
  placeSchematicComponents,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  clearSchSandboxCache,
  sandboxSchBlock,
} from '../dist/tools/schBlockSandbox.js';
import {
  planOrthogonalSlotsFromDraft,
  runDraftAdvisor,
} from '../dist/tools/schNeuralAdvisor.js';

function makeA2SafeArea() {
  return {
    has_sheet: true,
    page_size: 'A2',
    show_title_block: false,
    show_border: true,
    sheet_size: { width: 2335, height: 1650 },
    sheet_bbox: { minX: 0, minY: 0, maxX: 2335, maxY: 1650 },
    drawable_bbox: { minX: 25, minY: 25, maxX: 2310, maxY: 1625 },
    recommended_main_area: { minX: 40, minY: 40, maxX: 2295, maxY: 1610 },
  };
}

function makeA2Sheet() {
  return {
    primitiveId: 'sheet_a2',
    componentType: 'sheet',
    x: 0,
    y: 0,
    otherProperty: { Size: 'A2', Width: 2335, Height: 1650 },
  };
}

function makeVertical2PinGeom(symId) {
  return {
    symbolUuid: symId,
    bodyBBox: { minX: -5, minY: -10, maxX: 5, maxY: 10 },
    fullBBox: { minX: -5, minY: -20, maxX: 5, maxY: 20 },
    pins: [
      { pinNumber: '1', pinName: '1', x: 0, y: 20, rotation: 90, side: 'top', length: 10 },
      { pinNumber: '2', pinName: '2', x: 0, y: -20, rotation: 270, side: 'bottom', length: 10 },
    ],
    twoPinOrientation: 'vertical',
  };
}

function makeHorizontal2PinGeom(symId) {
  return {
    symbolUuid: symId,
    bodyBBox: { minX: -10, minY: -5, maxX: 10, maxY: 5 },
    fullBBox: { minX: -20, minY: -5, maxX: 20, maxY: 5 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
    twoPinOrientation: 'horizontal',
  };
}

function makeRk808dGeom() {
  const leftPinNames = [
    'VCC10', 'VLDO6', 'VLDO3', 'VCC7', 'VLDO7', 'VPPOTP', 'VSWOUT1', 'VCC8', 'VCCRTC', 'VCC12',
    'VSWOUT2', 'VLDO4', 'VCC9', 'VLDO5', 'VLDO8', 'VCC11', 'VDDIO', 'SDA', 'SCL', 'NRESPWRON',
    'DVS2', 'DVS1', 'VCC2', 'VCC2', 'SW2', 'SW2', 'GND2', 'GND2', 'VFB2', 'AGND',
    'VLDO1', 'VCC8', 'VLDO2', 'VDC',
  ];
  const rightPinNames = [
    'EP', 'CLK32KOUT1', 'CLK32KOUT2', 'OSC32KOUT', 'OSC32KIN', 'REFGND', 'VFB4', 'GND4', 'SW4', 'VCC4',
    'VCC3', 'SW3', 'GND3', 'VFB3', 'EXT_EN', 'DVSOK', 'BOOT1', 'BOOT0', 'PWRON', 'SLEEP',
    'INT', 'NC', 'NC', 'GND5', 'VCC1', 'VCC1', 'SW1', 'SW1', 'GND1', 'GND1',
    'VFB1', 'DGND', 'VREF', 'VCCA', 'VLDOA',
  ];
  const pins = [];
  for (let i = 0; i < leftPinNames.length; i++) {
    pins.push({
      pinNumber: String(i + 1),
      pinName: leftPinNames[i],
      x: -80,
      y: 160 - i * 10,
      rotation: 180,
      side: 'left',
      length: 10,
    });
  }
  for (let i = 0; i < rightPinNames.length; i++) {
    pins.push({
      pinNumber: String(69 - i),
      pinName: rightPinNames[i],
      x: 80,
      y: 170 - i * 10,
      rotation: 0,
      side: 'right',
      length: 10,
    });
  }
  return {
    symbolUuid: 'sym_rk808d',
    bodyBBox: { minX: -70, minY: -180, maxX: 70, maxY: 180 },
    fullBBox: { minX: -80, minY: -180, maxX: 80, maxY: 180 },
    pins,
  };
}

describe('v25: crowded single-pin LDO staircase, sandbox flag_overrides/live hydration, Zone 2 pull-out & label fidelity', () => {
  test('1. 69-pin RK808-D Block 3 with all 10 single-pin LDOs + multi-pin rails runs CLEAN (0 sideways flags) on first sandbox pass', async () => {
    clearSchSandboxCache();
    clearDraftBlueprintCache();

    const u8Geom = makeRk808dGeom();
    const rVert = makeVertical2PinGeom('sym_r_v');
    const cVert = makeVertical2PinGeom('sym_c_v');
    const dHoriz = makeHorizontal2PinGeom('sym_d_h');

    const slotByRef = new Map([
      ['U8', { ref: 'U8', x: 960, y: 860, rotation: 0, block_id: 3 }],
      ['R100', { ref: 'R100', x: 520, y: 720, rotation: 0, block_id: 3 }],
      ['R86', { ref: 'R86', x: 520, y: 650, rotation: 0, block_id: 3 }],
      ['R80', { ref: 'R80', x: 1420, y: 920, rotation: 0, block_id: 3 }],
      ['R79', { ref: 'R79', x: 1420, y: 850, rotation: 0, block_id: 3 }],
      ['C201', { ref: 'C201', x: 1480, y: 920, rotation: 0, block_id: 3 }],
      ['R82', { ref: 'R82', x: 1360, y: 600, rotation: 0, block_id: 3 }],
      ['D2', { ref: 'D2', x: 1460, y: 540, rotation: 180, block_id: 3 }],
    ]);
    const geomByRef = new Map([
      ['U8', u8Geom],
      ['R100', rVert],
      ['R86', rVert],
      ['R80', rVert],
      ['R79', rVert],
      ['C201', cVert],
      ['R82', rVert],
      ['D2', dHoriz],
    ]);
    const deviceByRef = new Map([
      ['U8', { uuid: 'u8', libraryUuid: 'sys', name: 'RK808-D', geometry: u8Geom }],
      ['R100', { uuid: 'r100', libraryUuid: 'sys', name: '10kΩ', defaultValue: '10kΩ', geometry: rVert }],
      ['R86', { uuid: 'r86', libraryUuid: 'sys', name: '300kΩ', defaultValue: '300kΩ', geometry: rVert }],
      ['R80', { uuid: 'r80', libraryUuid: 'sys', name: '100kΩ', defaultValue: '100kΩ', geometry: rVert }],
      ['R79', { uuid: 'r79', libraryUuid: 'sys', name: '220kΩ', defaultValue: '220kΩ', geometry: rVert }],
      ['C201', { uuid: 'c201', libraryUuid: 'sys', name: '47pF', defaultValue: '47pF', geometry: cVert }],
      ['R82', { uuid: 'r82', libraryUuid: 'sys', name: '10kΩ', defaultValue: '10kΩ', geometry: rVert }],
      ['D2', { uuid: 'd2', libraryUuid: 'sys', name: '1N4148WT_C7502052', geometry: dHoriz }],
    ]);
    const specByRef = new Map(Array.from(slotByRef.keys()).map((r) => [r, { ref: r }]));

    const sb = await sandboxSchBlock({
      target_page: 'P2_PMIC_RK808D_V25',
      block_id: 3,
      refs: ['U8', 'R100', 'R86', 'R80', 'R79', 'C201', 'R82', 'D2'],
      block_title: 'RK808-D 主控与反馈',
      block_description: 'RK808-D 主 PMIC | VCC_DDR 分压 | VDC 检测 | PWRON 上拉',
      auto_orient_2pin: false,
      cached_blueprint: {
        pageName: 'P2_PMIC_RK808D_V25',
        pageUuid: 'pg_rk808d_v25',
        safeArea: makeA2SafeArea(),
        blueprint: { blocks: [], wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
        slotByRef,
        geomByRef,
        specByRef,
        deviceByRef,
        normalizedNets: [],
        createdAt: Date.now(),
      },
      work: [
        // Multi-pin vertical power & GND rails
        { name: 'VCC_3V3_SYS', kind: 'flags', pins: ['U8.1', 'U8.4', 'U8.8', 'U8.10', 'U8.13', 'U8.16', 'U8.32'] },
        { name: 'VCC_3V0', kind: 'flags', pins: ['U8.15', 'U8.17'] },
        { name: 'VCC_5V0_CORE', kind: 'flags', pins: ['U8.23', 'U8.24', 'U8.44', 'U8.45', 'U8.59', 'U8.60'] },
        { name: 'VCC_3V3_S5', kind: 'flags', pins: ['U8.35', 'U8.36', 'U8.52', 'U8.53', 'R82.1'] },
        { name: 'GND', kind: 'flags', pins: ['U8.21', 'U8.22', 'U8.27', 'U8.28', 'U8.30', 'U8.38', 'U8.40', 'U8.41', 'U8.46', 'U8.57', 'U8.62', 'U8.64', 'U8.69', 'R86.2', 'R79.2'] },
        // ALL 10 distinct single-pin LDO outputs on U8 left side + 2 single-pin flags on right side!
        { name: 'VCC_1V5', kind: 'flags', pins: ['U8.2'] },
        { name: 'VCC_1V8_PMUPLL', kind: 'flags', pins: ['U8.3'] },
        { name: 'AVDD_1V8_CODEC', kind: 'flags', pins: ['U8.5'] },
        { name: 'VCC_3V3_S3', kind: 'flags', pins: ['U8.7'] },
        { name: 'VCC_RTC', kind: 'flags', pins: ['U8.9'] },
        { name: 'VCC_3V3_S0', kind: 'flags', pins: ['U8.11'] },
        { name: 'VCC_SDIO', kind: 'flags', pins: ['U8.12'] },
        { name: 'AVDD_3V0_CODEC', kind: 'flags', pins: ['U8.14'] },
        { name: 'VDD_CPU_L', kind: 'flags', pins: ['U8.29'] },
        { name: 'VCC_1V8_CAM', kind: 'flags', pins: ['U8.31'] },
        { name: 'VCC_3V0_TOUCH', kind: 'flags', pins: ['U8.33'] },
        { name: 'VCC_1V8', kind: 'flags', pins: ['U8.63'] },
        { name: 'VDD_CENTER', kind: 'flags', pins: ['U8.39'] },
        { name: 'VCC_DDR', kind: 'flags', pins: ['R80.1', 'C201.1'] },
        // All 10 NetPorts
        { name: 'RESET_IN_H', kind: 'ports', pins: ['U8.6'], dir: 'IN' },
        { name: 'I2C_SDA_PMIC', kind: 'ports', pins: ['U8.18'], dir: 'BI' },
        { name: 'I2C_SCL_PMIC', kind: 'ports', pins: ['U8.19'], dir: 'IN' },
        { name: 'RESET_L', kind: 'ports', pins: ['U8.20'], dir: 'OUT' },
        { name: 'RTC_CLKO_SOC', kind: 'ports', pins: ['U8.68'], dir: 'OUT' },
        { name: 'RTC_CLKO_WIFI', kind: 'ports', pins: ['U8.67'], dir: 'OUT' },
        { name: 'PMIC_EXT_EN', kind: 'ports', pins: ['U8.55'], dir: 'OUT' },
        { name: 'PMIC_SLEEP_H', kind: 'ports', pins: ['U8.50'], dir: 'IN' },
        { name: 'PMIC_INT_L', kind: 'ports', pins: ['U8.49'], dir: 'OUT' },
        { name: 'PWR_KEY_L', kind: 'ports', pins: ['D2.1'], dir: 'IN' },
        // Pulled-out straight-line divider nets (VFB3 ~ 380 units straight horizontal, VDC ~ 360 units!)
        { name: 'VDC', kind: 'nets', pins: ['U8.34', 'R100.2', 'R86.1'] },
        { name: 'VCC_DDR_FB', kind: 'nets', pins: ['U8.56', 'R80.2', 'R79.1', 'C201.2'] },
      ],
    });

    expect(sb.ok).toBe(true);
    // Zero sideways 90°/270° power flags AND zero false "绕线过长" on straight horizontal VFB3/VDC pull-outs!
    const badFlagIssues = sb.issues.filter((i) => i.includes('竖排电源符') || i.includes('倒置电源符') || i.includes('横躺地符'));
    expect(badFlagIssues).toEqual([]);
    const detourIssues = sb.issues.filter((i) => i.includes('绕线过长'));
    expect(detourIssues).toEqual([]);
    expect(sb.clean).toBe(true);
    // Non-passive display value strips `_C7502052` suffix (`1N4148WT_C7502052` -> `1N4148WT`)
    const d2Placement = sb.placements.find((p) => p.ref === 'D2');
    expect(d2Placement?.value).toBe('1N4148WT');
  });

  test('2. sandbox flag_overrides lets agent explicitly tune flag orientation/stub/bend_y inside sandbox', async () => {
    clearSchSandboxCache();
    const u8Geom = makeRk808dGeom();
    const slotByRef = new Map([['U8', { ref: 'U8', x: 960, y: 860, rotation: 0, block_id: 1 }]]);
    const geomByRef = new Map([['U8', u8Geom]]);
    const deviceByRef = new Map([['U8', { uuid: 'u8', libraryUuid: 'sys', name: 'RK808-D', geometry: u8Geom }]]);
    const specByRef = new Map([['U8', { ref: 'U8' }]]);

    const sb = await sandboxSchBlock({
      target_page: 'P_FLAG_OV',
      block_id: 1,
      refs: ['U8'],
      cached_blueprint: {
        pageName: 'P_FLAG_OV',
        pageUuid: 'pg_flag_ov',
        safeArea: makeA2SafeArea(),
        blueprint: { blocks: [], wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
        slotByRef,
        geomByRef,
        specByRef,
        deviceByRef,
        normalizedNets: [],
        createdAt: Date.now(),
      },
      work: [
        { name: 'VCC_3V3_S3', kind: 'flags', pins: ['U8.7'] },
      ],
      flag_overrides: [
        { net: 'VCC_3V3_S3', pin: 'U8.7', orientation: 'up', stub: 260, bend_y: 140 },
      ],
    });

    expect(sb.ok).toBe(true);
    expect(sb.clean).toBe(true);
    expect(sb.counts.flags).toBe(1);
    // U8.7 is at (880, 960); stub=260 left -> x=620, bend_y=140 up -> y=1100
    expect(sb.bbox[0]).toBeLessThanOrEqual(620);
    expect(sb.bbox[3]).toBeGreaterThanOrEqual(1100);
  });

  test('3. sandboxSchBlock auto-hydrates live-canvas anchors, wires, flags & ports when prior block used legacy place+connect', async () => {
    clearSchSandboxCache();
    const u8Geom = makeRk808dGeom();
    const rVert = makeVertical2PinGeom('sym_r_v');
    const lHoriz = makeHorizontal2PinGeom('sym_l_h');

    // Mock live canvas where U8 was placed via legacy `place` (NOT in committedComponentsByPage!),
    // with an existing horizontal VCC_SDIO wire at y=910 (`640..880`) and an existing NetPort PWR_KEY_L at (1420, 540).
    const u8WorldPins = u8Geom.pins.map((p) => ({
      primitiveId: `u8_p_${p.pinNumber}`,
      pinNumber: p.pinNumber,
      pinName: p.pinName,
      x: 960 + p.x,
      y: 860 + p.y,
      rotation: p.rotation,
    }));
    const liveBridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_live_hyd', name: 'P_LIVE_HYD' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_live_hyd', name: 'P_LIVE_HYD' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_live_hyd', name: 'P_LIVE_HYD', showTitleBlock: false };
          case 'sch_PrimitiveComponent.getAll':
            return [
              makeA2Sheet(),
              { primitiveId: 'live_u8', componentType: 'part', designator: 'U8', name: 'RK808-D', x: 960, y: 860, rotation: 0 },
              { primitiveId: 'live_port_pwrkey', componentType: 'netport', name: 'NetPort-IN', net: 'PWR_KEY_L', x: 1420, y: 540, rotation: 180 },
            ];
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId':
            return args[0] === 'live_u8' ? u8WorldPins : [];
          case 'sch_PrimitiveAttribute.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return [
              { primitiveId: 'w_sdio', line: [640, 1170, 640, 910, 640, 910, 880, 910], net: '' },
            ];
          default:
            return undefined;
        }
      },
    };

    const cachedBlueprint = {
      pageName: 'P_LIVE_HYD',
      pageUuid: 'pg_live_hyd',
      safeArea: makeA2SafeArea(),
      blueprint: { blocks: [], wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
      slotByRef: new Map([
        ['U8', { ref: 'U8', x: 960, y: 860, rotation: 0, block_id: 3 }],
        ['L63', { ref: 'L63', x: 1180, y: 760, rotation: 0, block_id: 4 }],
        ['R81', { ref: 'R81', x: 680, y: 920, rotation: 0, block_id: 4 }], // collides with live y=910 wire across bottom pin lead!
        ['R95', { ref: 'R95', x: 1450, y: 540, rotation: 90, block_id: 4 }], // collides with live PWR_KEY_L port!
      ]),
      geomByRef: new Map([['U8', u8Geom], ['L63', lHoriz], ['R81', rVert], ['R95', rVert]]),
      specByRef: new Map([['U8', { ref: 'U8' }], ['L63', { ref: 'L63' }], ['R81', { ref: 'R81' }], ['R95', { ref: 'R95' }]]),
      deviceByRef: new Map([
        ['U8', { uuid: 'u8', libraryUuid: 'sys', name: 'RK808-D', geometry: u8Geom }],
        ['L63', { uuid: 'l63', libraryUuid: 'sys', name: '1uH', defaultValue: '1uH', geometry: lHoriz }],
        ['R81', { uuid: 'r81', libraryUuid: 'sys', name: '10kΩ', defaultValue: '10kΩ', geometry: rVert }],
        ['R95', { uuid: 'r95', libraryUuid: 'sys', name: '100Ω', defaultValue: '100Ω', geometry: rVert }],
      ]),
      normalizedNets: [],
      createdAt: Date.now(),
    };

    // 3a. Initial sandbox catches BOTH the existing wire hit on R81 AND existing port hit on R95,
    //     while hydrating U8 seamlessly with ZERO "外部跨块锚点缺失" errors!
    const sbDirty = await sandboxSchBlock(
      {
        target_page: 'P_LIVE_HYD',
        block_id: 4,
        refs: ['L63', 'R81', 'R95'],
        auto_orient_2pin: false,
        cached_blueprint: cachedBlueprint,
        work: [
          { name: 'VDD_CENTER_SW', kind: 'nets', pins: ['U8.42', 'U8.43', 'L63.1'] },
          { name: 'VDD_CENTER', kind: 'flags', pins: ['L63.2'] },
          { name: 'VCC_1V8', kind: 'flags', pins: ['R81.1'] },
          { name: 'RESET_L', kind: 'ports', pins: ['R81.2'], dir: 'OUT' },
          { name: 'PWR_KEY', kind: 'ports', pins: ['R95.1'], dir: 'IN' },
        ],
      },
      liveBridge,
    );

    expect(sbDirty.ok).toBe(true);
    expect(sbDirty.issues.some((i) => i.includes('外部跨块锚点缺失'))).toBe(false);
    expect(sbDirty.external_anchors).toContain('U8');
    expect(sbDirty.issues.some((i) => i.includes('R81') && i.includes('压住已有导线'))).toBe(true);
    expect(sbDirty.issues.some((i) => i.includes('R95') && i.includes('压住已有端口'))).toBe(true);

    // 3b. Moving R81 & R95 to clear open space inside the SAME sandbox clears all collisions -> clean=true!
    const sbClean = await sandboxSchBlock(
      {
        target_page: 'P_LIVE_HYD',
        block_id: 4,
        refs: ['L63', 'R81', 'R95'],
        auto_orient_2pin: false,
        cached_blueprint: cachedBlueprint,
        overrides: [
          { ref: 'R81', x: 460, y: 1120, rotation: 0 },
          { ref: 'R95', x: 1640, y: 540, rotation: 90 },
        ],
        work: [
          { name: 'VDD_CENTER_SW', kind: 'nets', pins: ['U8.42', 'U8.43', 'L63.1'] },
          { name: 'VDD_CENTER', kind: 'flags', pins: ['L63.2'] },
          { name: 'VCC_1V8', kind: 'flags', pins: ['R81.1'] },
          { name: 'RESET_L', kind: 'ports', pins: ['R81.2'], dir: 'OUT' },
          { name: 'PWR_KEY', kind: 'ports', pins: ['R95.1'], dir: 'IN' },
        ],
      },
      liveBridge,
    );

    expect(sbClean.ok).toBe(true);
    expect(sbClean.clean).toBe(true);
    expect(sbClean.issues).toEqual([]);
  });

  test('4. slotPlanner pulls multi-component IC branches (VFB3 divider R80+R79+C201) out into Zone 2 past inner power/port corridor', async () => {
    const u8Geom = makeRk808dGeom();
    const rVert = makeVertical2PinGeom('sym_r_v');
    const cVert = makeVertical2PinGeom('sym_c_v');

    const draftComps = [
      { ref: 'U8', value: 'RK808-D', libId: 'RK808-D', geometry: u8Geom },
      { ref: 'R80', value: '100kΩ', libId: '100kΩ', geometry: rVert },
      { ref: 'R79', value: '220kΩ', libId: '220kΩ', geometry: rVert },
      { ref: 'C201', value: '47pF', libId: '47pF', geometry: cVert },
    ];
    const draftNets = [
      { name: 'VCC_5V0_CORE', pins: ['U8.23', 'U8.24', 'U8.44', 'U8.45', 'U8.59', 'U8.60'] },
      { name: 'VCC_3V3_S5', pins: ['U8.35', 'U8.36', 'U8.52', 'U8.53'] },
      { name: 'GND', pins: ['U8.38', 'U8.40', 'U8.41', 'U8.46', 'U8.57', 'U8.62', 'U8.64', 'U8.69', 'R79.2'] },
      { name: 'VCC_DDR', pins: ['R80.1', 'C201.1'] },
      { name: 'VCC_DDR_FB', pins: ['U8.56', 'R80.2', 'R79.1', 'C201.2'] },
      { name: 'PMIC_EXT_EN', pins: ['U8.55'] },
      { name: 'PMIC_SLEEP_H', pins: ['U8.50'] },
      { name: 'PMIC_INT_L', pins: ['U8.49'] },
      { name: 'RTC_CLKO_SOC', pins: ['U8.68'] },
    ];

    const prior = await runDraftAdvisor(draftComps, draftNets);
    expect(prior).toBeTruthy();
    const geomByRef = new Map([['U8', u8Geom], ['R80', rVert], ['R79', rVert], ['C201', cVert]]);
    const slots = planOrthogonalSlotsFromDraft(prior, makeA2SafeArea(), [], undefined, geomByRef, {
      components: draftComps,
      nets: draftNets,
    });
    const u8Slot = slots.find((s) => s.ref === 'U8');
    const r80Slot = slots.find((s) => s.ref === 'R80');
    const r79Slot = slots.find((s) => s.ref === 'R79');
    expect(u8Slot).toBeTruthy();
    expect(r80Slot).toBeTruthy();
    expect(r79Slot).toBeTruthy();
    // U8 right pin edge is u8Slot.x + 80; Zone 2 divider (R80+R79+C201) MUST pull cleanly outside
    // the full Zone 1 power-rail + NetPort corridor (>= 280 units beyond right pin edge, NOT cramped at 170)!
    const u8RightPinX = u8Slot.x + 80;
    expect(r80Slot.x - u8RightPinX).toBeGreaterThanOrEqual(280);
    expect(r79Slot.x).toBe(r80Slot.x);
  });

  test('5. placeService blocks wire-over-pin-lead & port overlaps; editService warns when modify lands on foreign wire or port', async () => {
    const rVert = makeVertical2PinGeom('sym_r_v');
    const compsOnCanvas = [
      makeA2Sheet(),
      { primitiveId: 'live_port_1', componentType: 'netport', name: 'NetPort-IN', net: 'PWR_KEY_L', x: 1420, y: 540, rotation: 180 },
    ];
    const wiresOnCanvas = [
      { primitiveId: 'w_sdio', line: [640, 1170, 640, 910, 640, 910, 880, 910], net: '' },
    ];
    let createdCount = 0;
    const bridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_guard', name: 'P_GUARD' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_guard', name: 'P_GUARD' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_guard', name: 'P_GUARD', showTitleBlock: false };
          case 'sch_PrimitiveComponent.getAll':
            return compsOnCanvas;
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': {
            const c = compsOnCanvas.find((x) => x.primitiveId === args[0]);
            if (!c || c.componentType !== 'part') return [];
            return rVert.pins.map((p) => ({
              pinNumber: p.pinNumber,
              pinName: p.pinName,
              x: c.x + p.x,
              y: c.y + p.y,
              rotation: p.rotation,
            }));
          }
          case 'sch_PrimitiveAttribute.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return wiresOnCanvas;
          case 'lib_Device.getByLcscIds':
            return [{
              uuid: 'dev_r10k',
              libraryUuid: 'sys',
              supplierId: 'C25744',
              name: '10kΩ',
              symbolUuid: 'sym_r_v',
              otherProperty: { Value: '10kΩ' },
            }];
          case 'lib_Symbol.getGeometry':
            return rVert;
          case 'sch_PrimitiveComponent.create':
            createdCount++;
            return { primitiveId: `c_${createdCount}` };
          case 'sch_PrimitiveComponent.modify': {
            const c = compsOnCanvas.find((x) => x.primitiveId === args[0]);
            if (c && args[1]) Object.assign(c, args[1]);
            return true;
          }
          default:
            return undefined;
        }
      },
    };

    // 5a. place blocks R81 at (680, 920) because y=910 slices right through its bottom pin lead [900..940]!
    const resWire = await placeSchematicComponents(bridge, {
      target_page: 'P_GUARD',
      use_draft_prior: false,
      components: [{ ref: 'R81', lcsc: 'C25744', x: 680, y: 920, rotation: 0 }],
    });
    expect(resWire.ok).toBe(false);
    expect(resWire.blocked_by_collision).toBe(true);
    expect(resWire.collisions.some((c) => c.includes('压在已有导线上') && c.includes('R81'))).toBe(true);
    expect(createdCount).toBe(0);

    // 5b. place blocks R95 at (1450, 540) overlapping existing PWR_KEY_L NetPort!
    const resPort = await placeSchematicComponents(bridge, {
      target_page: 'P_GUARD',
      use_draft_prior: false,
      components: [{ ref: 'R95', lcsc: 'C25744', x: 1450, y: 540, rotation: 0 }],
    });
    expect(resPort.ok).toBe(false);
    expect(resPort.blocked_by_collision).toBe(true);
    expect(resPort.collisions.some((c) => c.includes('压在已有端口') && c.includes('R95'))).toBe(true);
    expect(createdCount).toBe(0);

    // 5c. editService(modify) warns immediately when moving an existing component onto a foreign wire or port!
    compsOnCanvas.push({
      primitiveId: 'p_l63',
      componentType: 'part',
      designator: 'L63',
      name: '1uH',
      x: 1200,
      y: 400,
      rotation: 0,
    });
    const modRes = await editSchematicPrimitives(bridge, {
      action: 'modify',
      target_page: 'P_GUARD',
      cleanup_wires: false,
      use_draft_judge: false,
      updates: [{ designator: 'L63', x: 680, y: 920 }],
    });
    expect(modRes.ok).toBe(true);
    expect(modRes.layout_warnings.some((w) => w.includes('移动后压住导线') && w.includes('L63'))).toBe(true);
  });

  test('6. DN1 displays BAT54CW (not BAT54CW_C7528908), 2-pin header RTC-BAT left-aligns labels, and getSymbolGeometry enriches textAnchors from .esym', async () => {
    clearSchSandboxCache();
    clearSymbolGeometryCache();

    // 6a. Same-side 2-pin header (RTC-BAT PZ254V-11-02P: both pins on left side, rot=180) MUST left-align Designator & Name
    const hdrLabels = resolveComponentTextLabels(
      { minX: 300, minY: 765, maxX: 320, maxY: 785 },
      { minX: 290, minY: 765, maxX: 320, maxY: 785 },
      2,
      'RTC-BAT',
      'PZ254V-11-02P',
      {
        originX: 310,
        originY: 775,
        rotation: 0,
        pins: [
          { x: 290, y: 780, rotation: 180 },
          { x: 290, y: 770, rotation: 180 },
        ],
      },
    );
    const desLbl = hdrLabels.find((l) => l.key === 'Designator');
    const nameLbl = hdrLabels.find((l) => l.key === 'Name');
    expect(desLbl?.alignHorizontal).toBe('left');
    expect(desLbl?.x).toBe(300);
    expect(nameLbl?.alignHorizontal).toBe('left');
    expect(nameLbl?.x).toBe(300);

    // 6b. Sandbox DN1 with LCSC suffix device name + Manufacturer Part property resolves to clean "BAT54CW"
    const dn1Geom = {
      symbolUuid: 'sym_bat54cw',
      bodyBBox: { minX: -10, minY: -17.5, maxX: 10, maxY: 17.5 },
      fullBBox: { minX: -20, minY: -17.5, maxX: 20, maxY: 17.5 },
      pins: [
        { pinNumber: '1', pinName: 'A', x: 20, y: -10, rotation: 0, side: 'right', length: 10 },
        { pinNumber: '2', pinName: 'A', x: 20, y: 10, rotation: 0, side: 'right', length: 10 },
        { pinNumber: '3', pinName: 'W', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      ],
    };
    const sbDn1 = await sandboxSchBlock({
      target_page: 'P_DN1_TEST',
      block_id: 1,
      refs: ['DN1'],
      cached_blueprint: {
        pageName: 'P_DN1_TEST',
        pageUuid: 'pg_dn1',
        safeArea: makeA2SafeArea(),
        blueprint: { blocks: [], wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
        slotByRef: new Map([['DN1', { ref: 'DN1', x: 180, y: 840, rotation: 0, block_id: 1 }]]),
        geomByRef: new Map([['DN1', dn1Geom]]),
        specByRef: new Map([['DN1', { ref: 'DN1', lcsc: 'C7528908' }]]),
        deviceByRef: new Map([
          [
            'DN1',
            {
              uuid: 'dev_dn1',
              libraryUuid: 'sys',
              name: 'BAT54CW_C7528908',
              otherProperty: { 'Manufacturer Part': 'BAT54CW' },
              geometry: dn1Geom,
            },
          ],
        ]),
        normalizedNets: [],
        createdAt: Date.now(),
      },
      work: [
        { name: 'VCC_3V3_S5', kind: 'flags', pins: ['DN1.2'] },
        { name: 'VCC_RTC', kind: 'flags', pins: ['DN1.3'] },
      ],
    });
    expect(sbDn1.ok).toBe(true);
    expect(sbDn1.placements[0].value).toBe('BAT54CW');

    // 6c. getSymbolGeometry enriches missing textAnchors from .esym when native getGeometry omits them
    const mockEsym = [
      '["FONTSTYLE","st1",null,null,null,10,null,null,null,null,2,0]',
      '["PART","PZ254V-11-02P.1",{"BBOX":[-10,-10,10,10]}]',
      '["PIN","p1",1,1,-20,5,10,0,null,0,0]',
      '["PIN","p2",1,1,-20,-5,10,0,null,0,0]',
      '["ATTR","a1","","Designator","J?",0,1,-10,12,0,"st1",0]',
      '["ATTR","a2","","Name","PZ254V-11-02P",0,1,-10,-12,0,"st1",0]',
    ].join('\n');
    const symBridge = {
      async callEda(method) {
        if (method === 'lib_Symbol.getGeometry') {
          return {
            bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
            fullBBox: { minX: -20, minY: -10, maxX: 10, maxY: 10 },
            pins: [
              { pinNumber: '1', pinName: '1', x: -20, y: 5, rotation: 180, side: 'left', length: 10 },
              { pinNumber: '2', pinName: '2', x: -20, y: -5, rotation: 180, side: 'left', length: 10 },
            ],
          };
        }
        if (method === 'lib_Symbol.getDocumentSource') return mockEsym;
        return undefined;
      },
    };
    const enriched = await getSymbolGeometry(symBridge, 'sym_pz254_v25', 'sys');
    expect(enriched?.textAnchors?.length).toBe(2);
    expect(enriched?.textAnchors?.find((a) => a.key === 'Name')).toMatchObject({
      x: -10,
      y: -12,
      alignHorizontal: 'left',
      alignVertical: 'bottom',
    });
  });
});
