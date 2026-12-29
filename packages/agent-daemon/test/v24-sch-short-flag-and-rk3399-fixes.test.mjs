import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCircuitYaml } from '../../protocol/dist/index.js';
import { getComponentPins, getSchematicPageSummary } from '../dist/tools/edaInspectService.js';
import {
  clearDraftBlueprintCache,
  connectSchematicNets,
  editSchematicPrimitives,
  placeSchematicComponents,
  SHORT_CIRCUIT_FLAG_GEOMETRY,
} from '../dist/tools/edaSchematicWriteService.js';
import { compareBlueprintsWithNetlist } from '../dist/tools/eda-audit-tidy/snapshotAndDiff.js';
import {
  clearSchSandboxCache,
  commitSchBlockSandbox,
  sandboxSchBlock,
} from '../dist/tools/schBlockSandbox.js';
import { lockedInput, reviewed, schedule } from '../../agent-assets/extensions/eda-tools/schBlocks.ts';

function makeA3Sheet() {
  return {
    primitiveId: 'sheet_a3',
    componentType: 'sheet',
    x: 0,
    y: 0,
    otherProperty: { Size: 'A3', Width: 1655, Height: 1170 },
  };
}

function makeQ44Geometry() {
  return {
    symbolUuid: 'sym_lp3218',
    bodyBBox: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
    fullBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 },
    pins: [
      { pinNumber: '1', pinName: 'D', x: -30, y: 10, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: 'D', x: -30, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '3', pinName: 'G', x: -30, y: -10, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '4', pinName: 'S', x: 30, y: -10, rotation: 0, side: 'right', length: 10 },
      { pinNumber: '5', pinName: 'D', x: 30, y: 0, rotation: 0, side: 'right', length: 10 },
      { pinNumber: '6', pinName: 'D', x: 30, y: 10, rotation: 0, side: 'right', length: 10 },
      { pinNumber: '7', pinName: 'S', x: 0, y: -30, rotation: 270, side: 'bottom', length: 10 },
      { pinNumber: '8', pinName: 'D', x: 0, y: 30, rotation: 90, side: 'top', length: 10 },
    ],
  };
}

function makeResGeometry() {
  return {
    symbolUuid: 'sym_res',
    bodyBBox: { minX: -10, minY: -4, maxX: 10, maxY: 4 },
    fullBBox: { minX: -20, minY: -4, maxX: 20, maxY: 4 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
  };
}

function makeNpnGeometry() {
  return {
    symbolUuid: 'sym_npn',
    bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
    fullBBox: { minX: -20, minY: -20, maxX: 10, maxY: 20 },
    pins: [
      { pinNumber: '1', pinName: 'B', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: 'E', x: 0, y: -20, rotation: 270, side: 'bottom', length: 10 },
      { pinNumber: '3', pinName: 'C', x: 0, y: 20, rotation: 90, side: 'top', length: 10 },
    ],
  };
}

describe('v24: native short_flag (0R-style), RK3399 T1 coalescing, on_wire, sandbox & summary fixes', () => {
  test('1. short_flag end-to-end: schema -> preview -> sandbox (diamond) -> commit (createShortCircuitFlag) -> edit/tidy -> audit', async () => {
    clearDraftBlueprintCache();
    clearSchSandboxCache();

    // 1a. Protocol schema accepts short_flag: true and net_aliases
    const parsed = parseCircuitYaml(`
task_id: T1-power-input
module: 5V 输入与别名桥接
ports:
  - name: VBUS_TYPEC
    dir: power
  - name: VDD_5V
    dir: power
components:
  - ref: SH1
    short_flag: true
    note: VBUS_TYPEC 与 VDD_5V 原生零 BOM 短接标志
  - ref: R1
    value: 10k
    lcsc: C25741
    eda_device_uuid: dev_r1
    pkg: "0402"
nets:
  VBUS_TYPEC: ["SH1.1"]
  VDD_5V: ["SH1.2", "R1.1"]
  GND: ["R1.2"]
`);
    expect(parsed.components[0].short_flag).toBe(true);

    // 1b. Live mock EasyEDA Pro bridge tracking createShortCircuitFlag, wires, flags, and moves
    const liveComps = [makeA3Sheet()];
    const liveWires = [];
    let seq = 1;
    let createShortCalls = 0;
    let createPartCalls = 0;

    const bridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_t1', name: 'P1_Power_3V3_5V' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_t1', name: 'P1_Power_3V3_5V', parentSchematicName: 'Schematic1' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return {
              uuid: 'pg_t1',
              name: 'P1_Power_3V3_5V',
              showTitleBlock: false,
              titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } },
            };
          case 'lib_Device.getByLcscIds':
            return [
              {
                uuid: 'dev_r1',
                libraryUuid: '0819f05c4eef4c71ace90d822a990e87',
                supplierId: 'C25741',
                name: '10k',
                symbol: { uuid: 'sym_res' },
                otherProperty: { Value: '10k' },
              },
            ];
          case 'lib_Symbol.getGeometry':
            return makeResGeometry();
          case 'sch_PrimitiveComponent.getAll':
            return [...liveComps];
          case 'sch_PrimitiveComponent.get':
            return liveComps.find((x) => x.primitiveId === args[0]);
          case 'sch_PrimitiveAttribute.getAll':
          case 'sch_PrimitiveText.getAll':
          case 'sch_PrimitiveRectangle.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return [...liveWires];
          case 'sch_PrimitiveComponent.create': {
            createPartCalls++;
            const pid = `p_${seq++}`;
            const rec = {
              primitiveId: pid,
              componentType: 'part',
              designator: 'R?',
              x: args[1],
              y: args[2],
              rotation: (360 - Number(args[4] ?? 0)) % 360,
              mirror: Boolean(args[5]),
            };
            liveComps.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.createShortCircuitFlag': {
            createShortCalls++;
            const pid = `sf_${seq++}`;
            const rec = {
              primitiveId: pid,
              componentType: 'short_symbol',
              x: args[0],
              y: args[1],
              rotation: (360 - Number(args[2] ?? 0)) % 360,
              mirror: Boolean(args[3]),
            };
            liveComps.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.createNetFlag': {
            const pid = `nf_${seq++}`;
            const rec = {
              primitiveId: pid,
              componentType: 'netflag',
              net: args[1],
              name: args[1],
              x: args[2],
              y: args[3],
              rotation: (360 - Number(args[4] ?? 0)) % 360,
              mirror: Boolean(args[5]),
            };
            liveComps.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.modify': {
            const c = liveComps.find((x) => x.primitiveId === args[0]);
            if (!c) return undefined;
            if (c.componentType !== 'part') throw new Error('仅当器件类型为元件时允许使用该函数进行修改');
            Object.assign(c, args[1]);
            return c;
          }
          case 'sch_PrimitiveComponent.delete': {
            const ids = new Set(Array.isArray(args[0]) ? args[0] : [args[0]]);
            for (let i = liveComps.length - 1; i >= 0; i--) {
              if (ids.has(liveComps[i].primitiveId)) liveComps.splice(i, 1);
            }
            return true;
          }
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': {
            const c = liveComps.find((x) => x.primitiveId === args[0]);
            if (!c) return [];
            const g = c.componentType === 'short_symbol' ? SHORT_CIRCUIT_FLAG_GEOMETRY : makeResGeometry();
            const rot = Number(c.rotation ?? 0);
            const rad = (rot * Math.PI) / 180;
            const cos = Math.round(Math.cos(rad));
            const sin = Math.round(Math.sin(rad));
            return g.pins.map((p) => ({
              pinNumber: p.pinNumber,
              pinName: p.pinName,
              x: c.x + p.x * cos - p.y * sin,
              y: c.y + p.x * sin + p.y * cos,
              rotation: (p.rotation + rot) % 360,
            }));
          }
          case 'sch_PrimitiveWire.create': {
            const w = { primitiveId: `w_${seq++}`, line: args[0], net: args[1] ?? '' };
            liveWires.push(w);
            return w;
          }
          case 'sch_PrimitiveRectangle.create':
          case 'sch_PrimitiveText.create':
            return { primitiveId: `cos_${seq++}` };
          default:
            return undefined;
        }
      },
    };

    // Preview resolves SH1 locally with zero LCSC errors
    const prev = await placeSchematicComponents(bridge, {
      target_page: 'P1_Power_3V3_5V',
      preview_only: true,
      use_draft_prior: true,
      components: [
        { ref: 'SH1', short_flag: true },
        { ref: 'R1', lcsc: 'C25741', eda_device_uuid: 'dev_r1' },
      ],
      draft_nets: [
        { name: 'VBUS_TYPEC', pins: ['SH1.1'] },
        { name: 'VDD_5V', pins: ['SH1.2', 'R1.1'] },
        { name: 'GND', pins: ['R1.2'] },
      ],
    });
    expect(prev.ok).toBe(true);
    expect(prev.errors).toBeUndefined();

    // Sandbox renders SH1 (diamond) + R1 cleanly with upright flags
    const sb = await sandboxSchBlock({
      target_page: 'P1_Power_3V3_5V',
      block_id: 1,
      refs: ['SH1', 'R1'],
      overrides: [
        { ref: 'SH1', x: 300, y: 300, rotation: 0 },
        { ref: 'R1', x: 460, y: 300, rotation: 270 },
      ],
      work: [
        { name: 'VBUS_TYPEC', kind: 'flags', pins: ['SH1.1'] },
        { name: 'VDD_5V', kind: 'flags', pins: ['SH1.2', 'R1.1'] },
        { name: 'GND', kind: 'flags', pins: ['R1.2'] },
      ],
    });
    expect(sb.ok).toBe(true);
    expect(sb.clean).toBe(true);
    expect(sb.issues).toEqual([]);
    expect(sb.preview_png_base64?.length).toBeGreaterThan(100);

    // Commit calls createShortCircuitFlag for SH1 and create for R1
    const cm = await commitSchBlockSandbox(bridge, {
      target_page: 'P1_Power_3V3_5V',
      block_id: 1,
      draw_frame: false,
    });
    expect(cm.ok).toBe(true);
    expect(cm.committed_mode).toBe('exact_sandbox');
    expect(createShortCalls).toBe(1);
    expect(createPartCalls).toBe(1);

    // Verify calibrated ±10 live EasyEDA Pro pin span (pin 1 = -10, pin 2 = +10, len = 5)
    expect(SHORT_CIRCUIT_FLAG_GEOMETRY.pins[0].x).toBe(-10);
    expect(SHORT_CIRCUIT_FLAG_GEOMETRY.pins[1].x).toBe(10);
    expect(SHORT_CIRCUIT_FLAG_GEOMETRY.pins[0].length).toBe(5);

    // Edit(modify) moves short_symbol safely via recreate+delete AND remaps SH1 logical ref!
    const sfBefore = liveComps.find((c) => c.componentType === 'short_symbol');
    expect(sfBefore).toBeDefined();
    // Simulate EasyEDA Pro's inert boilerplate addIntoBom/addIntoPcb flags on raw short_symbol
    sfBefore.addIntoBom = true;
    sfBefore.addIntoPcb = true;

    // eda_component_pins must resolve SH1 by BOTH primitive_ids and logical designator SH1, reporting add_into_bom: false!
    const pinsById = await getComponentPins(bridge, {
      target_page: 'P1_Power_3V3_5V',
      primitive_ids: [sfBefore.primitiveId],
    });
    expect(pinsById.ok).toBe(true);
    expect(pinsById.components?.[0]?.designator).toBe('SH1');
    expect(pinsById.components?.[0]?.short_flag).toBe(true);
    expect(pinsById.components?.[0]?.add_into_bom).toBe(false);
    expect(pinsById.components?.[0]?.add_into_pcb).toBe(false);

    const editRes = await editSchematicPrimitives(bridge, {
      action: 'modify',
      target_page: 'P1_Power_3V3_5V',
      updates: [{ designator: 'SH1', x: 320, y: 320, rotation: 0 }],
    });
    expect(editRes.ok).toBe(true);
    expect(createShortCalls).toBe(2);
    const sfAfter = liveComps.find((c) => c.componentType === 'short_symbol');
    expect(sfAfter?.x).toBe(320);
    expect(sfAfter?.y).toBe(320);

    // After move (new primitiveId!), SH1 STILL resolves in eda_component_pins, summary, AND eda_sch_connect("SH1.1")!
    const pinsByDesAfter = await getComponentPins(bridge, {
      target_page: 'P1_Power_3V3_5V',
      designators: ['SH1'],
    });
    expect(pinsByDesAfter.ok).toBe(true);
    expect(pinsByDesAfter.components?.[0]?.primitiveId).toBe(sfAfter.primitiveId);

    const sumAfter = await getSchematicPageSummary(bridge, {
      target_page: 'P1_Power_3V3_5V',
      include_coords: true,
    });
    expect(sumAfter.short_flags?.[0]?.ref).toBe('SH1');
    expect(typeof sumAfter.short_flags_note).toBe('string');

    // Direct live eda_sch_connect by logical ref "SH1.1" MUST work (never "未找到起点 SH1.1")!
    const connDirect = await connectSchematicNets(bridge, {
      target_page: 'P1_Power_3V3_5V',
      flags: [{ net: 'VBUS_TYPEC', pin: 'SH1.1', type: 'VCC' }],
      use_draft_judge: false,
    });
    expect(connDirect.ok).toBe(true);
    expect(connDirect.errors).toBeUndefined();

    // Blueprint diff ignores SH1 as BOM part and allows VBUS_TYPEC/VDD_5V alias merge, while still catching VDD_5V+GND short
    const diffOk = compareBlueprintsWithNetlist(
      [{ taskId: 'T1-power-input', title: 'Power', circuit: parsed }],
      {
        components: [
          {
            uniqueId: 'r1',
            designator: 'R1',
            sheetIndex: 1,
            part: '10k',
            value: '10k',
            lcsc: 'C25741',
            footprint: '0402',
            manufacturer: '',
            description: '',
            datasheet: '',
            addIntoBom: true,
            addIntoPcb: true,
            dnp: false,
            isSimplePassive: true,
            pins: [
              { number: '1', name: '1', net: 'VBUS_TYPEC' },
              { number: '2', name: '2', net: 'GND' },
            ],
          },
        ],
        nets: new Map(),
      },
    );
    expect(diffOk.missing_components).toEqual([]);
    expect(diffOk.net_issues).toEqual([]);
  });

  test('2. schBlocks lockedInput + reviewed: cross-page short_flag alias equivalence passes T1 and downstream T21 while blocking real shorts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk3399-alias-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.eda-agent', 'modules', 'T1-power-input'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, '.eda-agent', 'modules', 'T21-usb-typec'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, '.eda-agent', 'modules', 'T1-power-input', 'circuit.yaml'),
        `task_id: T1-power-input
module: 5V 输入保护
ports:
  - name: VBUS_TYPEC
    dir: power
  - name: VDD_5V
    dir: power
  - name: GND
    dir: power
components:
  - ref: D36
    lcsc: C356816
    eda_device_uuid: dev_d36
  - ref: SH1
    short_flag: true
nets:
  VBUS_TYPEC: ["SH1.1"]
  VDD_5V: ["D36.1", "SH1.2"]
  GND: ["D36.2"]
`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, '.eda-agent', 'modules', 'T21-usb-typec', 'circuit.yaml'),
        `task_id: T21-usb-typec
module: Type-C 接口
ports:
  - name: VBUS_TYPEC
    dir: power
  - name: GND
    dir: power
components:
  - ref: J1
    lcsc: C165948
    eda_device_uuid: dev_j1
nets:
  VBUS_TYPEC: ["J1.1"]
  GND: ["J1.2"]
`,
        'utf8',
      );

      // T1 reads SH1 without requiring lcsc and extracts alias group [VBUS_TYPEC, VDD_5V]
      const lock1 = lockedInput(tmpDir, 'T1-power-input');
      expect(lock1.shortRefs).toEqual(['SH1']);
      expect(lock1.aliasGroups).toEqual([['VBUS_TYPEC', 'VDD_5V']]);

      const q1 = schedule(
        {
          ok: true,
          preview_only: true,
          draft_plan: {
            micro_blocks: [{ logical_block_id: 1, refs: ['D36', 'SH1'] }],
            wiring_guide: {
              power_flags: [
                { net: 'VBUS_TYPEC', pins: ['SH1.1'] },
                { net: 'VDD_5V', pins: ['D36.1', 'SH1.2'] },
                { net: 'GND', pins: ['D36.2'] },
              ],
              net_ports: [],
              direct_wires: [],
            },
          },
        },
        lock1.components,
        lock1.draft_nets,
        [],
        lock1,
      );
      expect(q1).toBeDefined();
      q1.progress.placed = ['D36', 'SH1'];

      // Missing short_symbol on canvas must fail review
      const failMissingShort = reviewed(
        q1,
        {
          ok: true,
          netlist_source: 'schematic',
          components: [{ designator: 'D36', page: 'P1_Power_3V3_5V', pins: [{ pin: '1', net: 'VBUS_TYPEC' }, { pin: '2', net: 'GND' }] }],
          physical: { name: 'P1_Power_3V3_5V', uuid: 'pg_1', refs: ['D36'], groups: { 'D36.1': 1, 'D36.2': 2 } },
        },
        'P1_Power_3V3_5V',
        'pg_1',
      );
      expect(failMissingShort).toBe(false);
      expect(q1.progress.issues?.some((s) => s.includes('缺少短接标志'))).toBe(true);

      // Real short (VDD_5V shorted to GND) MUST STILL FAIL even with alias enabled!
      const failRealShort = reviewed(
        q1,
        {
          ok: true,
          netlist_source: 'schematic',
          components: [{ designator: 'D36', page: 'P1_Power_3V3_5V', pins: [{ pin: '1', net: 'GND' }, { pin: '2', net: 'GND' }] }],
          physical: { name: 'P1_Power_3V3_5V', uuid: 'pg_1', refs: ['D36'], short_flags_count: 1, groups: { 'D36.1': 1, 'D36.2': 1 } },
        },
        'P1_Power_3V3_5V',
        'pg_1',
      );
      expect(failRealShort).toBe(false);
      expect(q1.progress.issues?.some((s) => s.includes('短接'))).toBe(true);

      // Valid merged alias (D36.1 reports VBUS_TYPEC + short_flags_count: 1) PASSES cleanly!
      const okT1 = reviewed(
        q1,
        {
          ok: true,
          netlist_source: 'schematic',
          components: [{ designator: 'D36', page: 'P1_Power_3V3_5V', pins: [{ pin: '1', net: 'VBUS_TYPEC' }, { pin: '2', net: 'GND' }] }],
          physical: { name: 'P1_Power_3V3_5V', uuid: 'pg_1', refs: ['D36'], short_flags_count: 1, groups: { 'D36.1': 1, 'D36.2': 2 } },
        },
        'P1_Power_3V3_5V',
        'pg_1',
      );
      expect(okT1).toBe(true);

      // Downstream T21 inherits [VBUS_TYPEC, VDD_5V] from sibling T1 and passes even when compiled netlist uses VDD_5V!
      const lock21 = lockedInput(tmpDir, 'T21-usb-typec');
      expect(lock21.aliasGroups).toEqual([['VBUS_TYPEC', 'VDD_5V']]);
      const q21 = schedule(
        {
          ok: true,
          preview_only: true,
          draft_plan: {
            micro_blocks: [{ logical_block_id: 1, refs: ['J1'] }],
            wiring_guide: {
              power_flags: [
                { net: 'VBUS_TYPEC', pins: ['J1.1'] },
                { net: 'GND', pins: ['J1.2'] },
              ],
              net_ports: [],
              direct_wires: [],
            },
          },
        },
        lock21.components,
        lock21.draft_nets,
        [],
        lock21,
      );
      q21.progress.placed = ['J1'];
      const okT21 = reviewed(
        q21,
        {
          ok: true,
          netlist_source: 'schematic',
          components: [{ designator: 'J1', page: 'P21_USB_TypeC', pins: [{ pin: '1', net: 'VDD_5V' }, { pin: '2', net: 'GND' }] }],
          physical: { name: 'P21_USB_TypeC', uuid: 'pg_21', refs: ['J1'], groups: { 'J1.1': 1, 'J1.2': 2 } },
        },
        'P21_USB_TypeC',
        'pg_21',
      );
      expect(okT21).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('3. Q44 multi-side same-component power coalescing & top-first VCC ordering eliminates 270° sideways flag on first sandbox pass', async () => {
    clearSchSandboxCache();
    const geomByRef = new Map([
      ['Q44', makeQ44Geometry()],
      ['Q46', makeNpnGeometry()],
      ['R518', makeResGeometry()],
      ['R469', makeResGeometry()],
    ]);
    const cached = {
      pageName: 'P1_Power_3V3_5V',
      pageUuid: 'pg_q44',
      safeArea: {
        has_sheet: true,
        page_size: 'A3',
        show_title_block: false,
        show_border: true,
        sheet_size: { width: 1655, height: 1170 },
        sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
        drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
        recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
      },
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] }, micro_blocks: [] },
      normalizedNets: [],
      slotByRef: new Map([
        ['Q44', { ref: 'Q44', x: 1090, y: 240, rotation: 0 }],
        ['Q46', { ref: 'Q46', x: 890, y: 230, rotation: 0 }],
        ['R518', { ref: 'R518', x: 760, y: 230, rotation: 0 }],
        ['R469', { ref: 'R469', x: 920, y: 300, rotation: 270 }],
      ]),
      geomByRef,
      deviceByRef: new Map(),
      specByRef: new Map([
        ['Q44', { ref: 'Q44', lcsc: 'C172437', value: 'LP3218DT1G' }],
        ['Q46', { ref: 'Q46', lcsc: 'C58011', value: 'MMBT3904WT1G' }],
        ['R518', { ref: 'R518', lcsc: 'C25900', value: '4.7k' }],
        ['R469', { ref: 'R469', lcsc: 'C25741', value: '100k' }],
      ]),
    };

    const sb = await sandboxSchBlock({
      target_page: 'P1_Power_3V3_5V',
      block_id: 2,
      refs: ['Q44', 'Q46', 'R518', 'R469'],
      cached_blueprint: cached,
      work: [
        // Exact order from RK3399 T1 where VDD_5V came BEFORE VCC_5V0_CORE!
        { name: 'VDD_5V', kind: 'flags', pins: ['Q44.4', 'Q44.7', 'R469.1'] },
        { name: 'VCC_5V0_CORE', kind: 'flags', pins: ['Q44.1', 'Q44.2', 'Q44.5', 'Q44.6', 'Q44.8'] },
        { name: 'Q44_GATE', kind: 'nets', pins: ['Q44.3', 'R469.2', 'Q46.3'] },
        { name: 'Q46_BASE', kind: 'nets', pins: ['R518.2', 'Q46.1'] },
        { name: 'PMIC_EXT_EN', kind: 'ports', pins: ['R518.1'], dir: 'IN' },
        { name: 'GND', kind: 'flags', pins: ['Q46.2'] },
      ],
    });

    expect(sb.ok).toBe(true);
    expect(sb.issues.filter((i) => i.includes('竖排电源符') || i.includes('倒置电源符'))).toEqual([]);
    expect(sb.clean).toBe(true);
  });

  test('4. on_wire vertical wire routes clean side L-branch on 10-grid instead of piercing T-bar at off-grid y=875', async () => {
    const wires = [{ primitiveId: 'w_vert', line: [610, 810, 610, 940], net: '' }];
    const flags = [];
    const createdWires = [];
    let seq = 1;
    const bridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_1', name: 'P1' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_1', name: 'P1' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_1', name: 'P1', showTitleBlock: false };
          case 'sch_PrimitiveComponent.getAll':
            return [makeA3Sheet(), ...flags];
          case 'sch_PrimitiveAttribute.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return [...wires, ...createdWires];
          case 'sch_PrimitiveWire.create': {
            const rec = { primitiveId: `nw_${seq++}`, line: args[0], net: args[1] ?? '' };
            createdWires.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.createNetFlag': {
            const rec = {
              primitiveId: `nf_${seq++}`,
              componentType: 'netflag',
              net: args[1],
              x: args[2],
              y: args[3],
              rotation: (360 - Number(args[4] ?? 0)) % 360,
            };
            flags.push(rec);
            return rec;
          }
          default:
            return undefined;
        }
      },
    };

    const res = await connectSchematicNets(bridge, {
      target_page: 'P1',
      flags: [{ net: 'VCC_5V0_SYS', type: 'VCC', on_wire: 'w_vert', orientation: 'up' }],
      use_draft_judge: false,
    });
    expect(res.ok).toBe(true);
    expect(flags.length).toBe(1);
    // Snapped strictly to 10-grid, stepped off x=610 so the vertical wire NEVER pierces the power T-bar!
    expect(flags[0].x).not.toBe(610);
    expect(flags[0].x % 10).toBe(0);
    expect(flags[0].y % 10).toBe(0);
    expect(flags[0].rotation).toBe(0);
    expect(createdWires.length).toBeGreaterThanOrEqual(1);
  });

  test('5. sandbox avoids false A3->A2 enlargement on low minY and commit retries transient RPC timeout', async () => {
    clearSchSandboxCache();
    const geomByRef = new Map([['R1', makeResGeometry()]]);
    const cached = {
      pageName: 'P1_Low',
      pageUuid: 'pg_low',
      safeArea: {
        has_sheet: true,
        page_size: 'A3',
        show_title_block: false,
        show_border: true,
        sheet_size: { width: 1655, height: 1170 },
        sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
        drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
        recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
      },
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] }, micro_blocks: [] },
      normalizedNets: [],
      // Intentionally low Y=40 so frame padding would dip below drawBBox.minY=25 without bottom-left clamp
      slotByRef: new Map([['R1', { ref: 'R1', x: 200, y: 40, rotation: 0 }]]),
      geomByRef,
      deviceByRef: new Map([['R1', { uuid: 'dev_r1', libraryUuid: 'lib1', name: '10k', geometry: makeResGeometry() }]]),
      specByRef: new Map([['R1', { ref: 'R1', lcsc: 'C25741', eda_device_uuid: 'dev_r1' }]]),
    };

    const sb = await sandboxSchBlock({
      target_page: 'P1_Low',
      block_id: 1,
      refs: ['R1'],
      cached_blueprint: cached,
      work: [
        { name: 'PMIC_EXT_EN', kind: 'ports', pins: ['R1.1'], dir: 'IN' },
        { name: 'GND', kind: 'flags', pins: ['R1.2'] },
      ],
    });
    expect(sb.ok).toBe(true);
    expect(sb.exceeds_current_sheet).toBe(false);
    expect(sb.suggested_sheet_size).toBeUndefined();

    // Commit with 1 transient timeout on createNetPort must recover cleanly on retry!
    let portAttempts = 0;
    const liveComps = [makeA3Sheet()];
    let seq = 1;
    const commitBridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_low', name: 'P1_Low' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_low', name: 'P1_Low' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_low', name: 'P1_Low', showTitleBlock: false };
          case 'lib_Device.getByLcscIds':
            return [{ uuid: 'dev_r1', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', supplierId: 'C25741', name: '10k', symbol: { uuid: 'sym_res' } }];
          case 'lib_Symbol.getGeometry':
            return makeResGeometry();
          case 'sch_PrimitiveComponent.getAll':
            return [...liveComps];
          case 'sch_PrimitiveComponent.get':
            return liveComps.find((x) => x.primitiveId === args[0]);
          case 'sch_PrimitiveAttribute.getAll':
          case 'sch_PrimitiveWire.getAll':
            return [];
          case 'sch_PrimitiveComponent.create': {
            const rec = { primitiveId: `p_${seq++}`, componentType: 'part', designator: 'R1', x: args[1], y: args[2], rotation: (360 - Number(args[4] ?? 0)) % 360, mirror: false };
            liveComps.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.modify':
            return liveComps.find((c) => c.primitiveId === args[0]);
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': {
            const c = liveComps.find((x) => x.primitiveId === args[0]);
            if (!c) return [];
            return makeResGeometry().pins.map((p) => ({ pinNumber: p.pinNumber, pinName: p.pinName, x: c.x + p.x, y: c.y + p.y, rotation: p.rotation }));
          }
          case 'sch_PrimitiveWire.create':
            return { primitiveId: `w_${seq++}` };
          case 'sch_PrimitiveComponent.createNetFlag':
            return { primitiveId: `nf_${seq++}`, rotation: (360 - Number(args[4] ?? 0)) % 360 };
          case 'sch_PrimitiveComponent.createNetPort':
            portAttempts++;
            if (portAttempts === 1) throw new Error('[REQUEST_TIMEOUT] invoke timed out after 7750ms');
            return { primitiveId: `np_${seq++}`, rotation: (360 - Number(args[4] ?? 0)) % 360 };
          default:
            return undefined;
        }
      },
    };
    const cm = await commitSchBlockSandbox(commitBridge, {
      target_page: 'P1_Low',
      block_id: 1,
      draw_frame: false,
    });
    expect(cm.ok).toBe(true);
    expect(portAttempts).toBe(2);
    expect(cm.ports_created).toBe(1);
    expect(cm.auto_enlarged_sheet).toBeUndefined();
  });

  test('6. eda_schematic_summary preserves true parts_total and reports parts_matched & short_flags when filtered', async () => {
    const bridge = {
      async callEda(method) {
        switch (method) {
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_s', name: 'P1_Power', parentSchematicName: 'Schematic1' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_s', name: 'P1_Power', parentSchematicName: 'Schematic1', showTitleBlock: false };
          case 'sch_PrimitiveComponent.getAll':
            return [
              makeA3Sheet(),
              { primitiveId: 'p1', componentType: 'part', designator: 'Q44', x: 500, y: 300, rotation: 0 },
              { primitiveId: 'p2', componentType: 'part', designator: 'Q46', x: 400, y: 300, rotation: 0 },
              { primitiveId: 'p3', componentType: 'part', designator: 'R518', x: 300, y: 300, rotation: 0 },
              { primitiveId: 'sf1', componentType: 'short_symbol', x: 600, y: 300, rotation: 0 },
            ];
          case 'sch_PrimitiveText.getAll':
          case 'sch_PrimitiveWire.getAll':
          case 'sch_PrimitiveRectangle.getAll':
            return [];
          default:
            return undefined;
        }
      },
    };

    const res = await getSchematicPageSummary(bridge, { target_page: 'P1_Power', filter: 'Q44', include_coords: true });
    expect(res.ok).toBe(true);
    expect(res.counts.parts_total).toBe(3);
    expect(res.counts.parts_matched).toBe(1);
    expect(res.counts.parts_returned).toBe(1);
    expect(res.counts.short_flags).toBe(1);
    expect(res.short_flags?.[0]?.primitiveId).toBe('sf1');
  });

  test('7. Multi-pin IC (RK808-D 69-pin) coalesces non-adjacent same-side VCC/GND into crisp vertical rails inside NetPort column', async () => {
    clearSchSandboxCache();
    const leftNames = [
      'VCC10', 'VLDO6', 'VLDO3', 'VCC7', 'VLDO7', 'VPPOTP', 'VSWOUT1', 'VCC8', 'VCCRTC', 'VCC12',
      'VSWOUT2', 'VLDO4', 'VCC9', 'VLDO5', 'VLDO8', 'VCC11', 'VDDIO', 'SDA', 'SCL', 'NRESPWRON',
      'DVS2', 'DVS1', 'VCC2', 'VCC2', 'SW2', 'SW2', 'GND2', 'GND2', 'VFB2', 'AGND',
      'VLDO1', 'VCC6', 'VLDO2', 'VDC',
    ];
    const rightNames = [
      'EP', 'CLK32KOUT1', 'CLK32KOUT2', 'OSC32KOUT', 'OSC32KIN', 'REFGND', 'VFB4', 'GND4', 'SW4', 'VCC4',
      'VCC3', 'SW3', 'GND3', 'VFB3', 'EXT_EN', 'DVSOK', 'BOOT1', 'BOOT0', 'PWRON', 'SLEEP',
      'INT', 'NC', 'NC', 'GND5', 'VCC1', 'VCC1', 'SW1', 'SW1', 'GND1', 'GND1',
      'VFB1', 'DGND', 'VREF', 'VCCA', 'VLDOA',
    ];
    const rkPins = [];
    for (let i = 0; i < 34; i++) {
      rkPins.push({ pinNumber: String(i + 1), pinName: leftNames[i], x: -100, y: 170 - i * 10, rotation: 180, pinLength: 20 });
    }
    for (let i = 0; i < 35; i++) {
      rkPins.push({ pinNumber: String(69 - i), pinName: rightNames[i], x: 100, y: 170 - i * 10, rotation: 0, pinLength: 20 });
    }
    const rkGeom = {
      pins: rkPins,
      bodyBBox: { minX: -80, minY: -180, maxX: 80, maxY: 180 },
      fullBBox: { minX: -100, minY: -180, maxX: 100, maxY: 180 },
      width: 200,
      height: 360,
    };
    const cached = {
      pageName: 'P2_PMIC_RK808D',
      pageUuid: 'pg_rk808',
      safeArea: {
        has_sheet: true,
        page_size: 'A3',
        show_title_block: false,
        show_border: true,
        sheet_size: { width: 1655, height: 1170 },
        sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
        drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
        recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
      },
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] }, micro_blocks: [] },
      normalizedNets: [],
      slotByRef: new Map([
        ['U8', { ref: 'U8', x: 700, y: 550, rotation: 0 }],
        ['R100', { ref: 'R100', x: 430, y: 390, rotation: 270 }],
        ['R86', { ref: 'R86', x: 430, y: 310, rotation: 270 }],
        ['R80', { ref: 'R80', x: 1020, y: 500, rotation: 270 }],
        ['R79', { ref: 'R79', x: 1020, y: 420, rotation: 270 }],
      ]),
      geomByRef: new Map([
        ['U8', rkGeom],
        ['R100', makeResGeometry()],
        ['R86', makeResGeometry()],
        ['R80', makeResGeometry()],
        ['R79', makeResGeometry()],
      ]),
      deviceByRef: new Map(),
      specByRef: new Map([
        ['U8', { ref: 'U8', lcsc: 'C22364187', value: 'RK808-D' }],
        ['R100', { ref: 'R100', lcsc: 'C25744', value: '10k' }],
        ['R86', { ref: 'R86', lcsc: 'C25777', value: '300k' }],
        ['R80', { ref: 'R80', lcsc: 'C25741', value: '100k' }],
        ['R79', { ref: 'R79', lcsc: 'C25768', value: '220k' }],
      ]),
    };

    const sb = await sandboxSchBlock({
      target_page: 'P2_PMIC_RK808D',
      block_id: 1,
      refs: ['U8', 'R100', 'R86', 'R80', 'R79'],
      cached_blueprint: cached,
      work: [
        { name: 'VCC_3V3_SYS', kind: 'flags', pins: ['U8.1', 'U8.4', 'U8.8', 'U8.10', 'U8.13', 'U8.16', 'U8.32'] },
        { name: 'VCC_3V0', kind: 'flags', pins: ['U8.15', 'U8.17'] },
        { name: 'VCC_5V0_CORE', kind: 'flags', pins: ['U8.23', 'U8.24', 'U8.44', 'U8.45', 'U8.59', 'U8.60'] },
        { name: 'VCC_3V3_S5', kind: 'flags', pins: ['U8.35', 'U8.36', 'U8.52', 'U8.53'] },
        { name: 'VCC_1V8', kind: 'flags', pins: ['U8.63'] },
        { name: 'VCC_SDIO', kind: 'flags', pins: ['U8.12'] },
        { name: 'VDD_CPU_L', kind: 'flags', pins: ['U8.29'] },
        { name: 'VCC_1V8_CAM', kind: 'flags', pins: ['U8.31'] },
        { name: 'VDD_CENTER', kind: 'flags', pins: ['U8.39'] },
        { name: 'GND', kind: 'flags', pins: ['U8.21', 'U8.22', 'U8.27', 'U8.28', 'U8.30', 'U8.38', 'U8.40', 'U8.41', 'U8.46', 'U8.57', 'U8.62', 'U8.64', 'U8.69', 'R86.2', 'R79.2'] },
        { name: 'RESET_IN_H', kind: 'ports', pins: ['U8.6'], dir: 'IN' },
        { name: 'I2C_SDA_PMIC', kind: 'ports', pins: ['U8.18'], dir: 'BI' },
        { name: 'I2C_SCL_PMIC', kind: 'ports', pins: ['U8.19'], dir: 'IN' },
        { name: 'RESET_L', kind: 'ports', pins: ['U8.20'], dir: 'OUT' },
        { name: 'RTC_CLKO_SOC', kind: 'ports', pins: ['U8.68'], dir: 'OUT' },
        { name: 'RTC_CLKO_WIFI', kind: 'ports', pins: ['U8.67'], dir: 'OUT' },
        { name: 'PMIC_EXT_EN', kind: 'ports', pins: ['U8.55'], dir: 'OUT' },
        { name: 'PMIC_SLEEP_H', kind: 'ports', pins: ['U8.50'], dir: 'IN' },
        { name: 'PMIC_INT_L', kind: 'ports', pins: ['U8.49'], dir: 'OUT' },
        { name: 'VDC', kind: 'nets', pins: ['U8.34', 'R100.2', 'R86.1'] },
        { name: 'VCC_DDR_FB', kind: 'nets', pins: ['U8.56', 'R80.2', 'R79.1'] },
        { name: 'VCC_DDR', kind: 'flags', pins: ['R80.1'] },
      ],
    });

    expect(sb.ok).toBe(true);
    expect(sb.clean).toBe(true);
    expect(sb.issues).toEqual([]);
    // 7 left VCC_3V3_SYS + 2 VCC_3V0 + 6 VCC_5V0_CORE + 4 VCC_3V3_S5 + 13 U8 GND collapse from 32 pins -> 7 vertical rails
    // + 6 single-pin flags + 2 resistor GNDs = 15 total flags (vs 30+ exploding flags before)!
    expect(sb.counts.flags).toBe(15);
    expect(sb.counts.ports).toBe(9);
  });

  test('8. 56-pin SoC side peels lone top-corner GND (gap >= 20), runs 1 vertical GND rail inside NetPorts, and drops D5V in open NC gap', async () => {
    const pins = [];
    for (let pinNum = 112; pinNum >= 57; pinNum--) {
      const idx = 112 - pinNum;
      pins.push({
        primitiveId: `p_${pinNum}`,
        pinNumber: String(pinNum),
        pinName: [112, 89, 84, 83, 82, 75, 57].includes(pinNum) ? 'GND' : [81, 80, 79].includes(pinNum) ? 'D5V' : `IO_${pinNum}`,
        x: 580,
        y: 830 - idx * 10,
        rotation: 0,
      });
    }
    const createdWires = [];
    const createdFlags = [];
    const createdPorts = [];
    let seq = 1;
    const bridge = {
      async callEda(method, args = []) {
        switch (method) {
          case 'dmt_SelectControl.getCurrentDocumentInfo':
            return { documentType: 1, uuid: 'pg_soc', name: 'P_SoC' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg_soc', name: 'P_SoC' }];
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg_soc', name: 'P_SoC', showTitleBlock: false };
          case 'sch_PrimitiveComponent.getAll':
            return [
              makeA3Sheet(),
              { primitiveId: 'u14', componentType: 'part', designator: 'U14', x: 500, y: 550, rotation: 0 },
              ...createdFlags,
              ...createdPorts,
            ];
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId':
            return args[0] === 'u14' ? pins : [];
          case 'sch_PrimitiveAttribute.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return [...createdWires];
          case 'sch_PrimitiveWire.create': {
            const rec = { primitiveId: `w_${seq++}`, line: args[0], net: args[1] ?? '' };
            createdWires.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.createNetFlag': {
            const rec = {
              primitiveId: `f_${seq++}`,
              componentType: 'netflag',
              net: args[1],
              x: args[2],
              y: args[3],
              rotation: (360 - Number(args[4] ?? 0)) % 360,
            };
            createdFlags.push(rec);
            return rec;
          }
          case 'sch_PrimitiveComponent.createNetPort': {
            const rec = {
              primitiveId: `np_${seq++}`,
              componentType: 'netport',
              name: args[0],
              net: args[1],
              x: args[2],
              y: args[3],
              rotation: (360 - Number(args[4] ?? 0)) % 360,
            };
            createdPorts.push(rec);
            return rec;
          }
          case 'sch_PrimitivePin.modify':
            return true;
          default:
            return undefined;
        }
      },
    };

    const sigPorts = [
      [111, 'GPS_TX', 'OUT'], [110, 'GPS_RX', 'IN'], [90, 'ADC_SCL', 'OUT'],
      [74, 'SYS_RST', 'IN'], [73, 'DBG_RX', 'IN'], [72, 'DBG_TX', 'OUT'],
      [62, 'TP_RST', 'OUT'], [58, 'GPS_1PPS', 'IN'],
    ];

    const res = await connectSchematicNets(bridge, {
      target_page: 'P_SoC',
      use_draft_judge: false,
      flags: [
        { net: 'GND', pins: ['U14.112', 'U14.89', 'U14.84', 'U14.83', 'U14.82', 'U14.75', 'U14.57'] },
        { net: 'VCC_5V', pins: ['U14.81', 'U14.80', 'U14.79'] },
      ],
      ports: sigPorts.map(([pinNum, net, dir]) => ({ pin: `U14.${pinNum}`, net, dir })),
      no_connect: ['U14.88', 'U14.87', 'U14.86', 'U14.85', 'U14.69', 'U14.68', 'U14.64', 'U14.63'],
    });

    expect(res.ok).toBe(true);
    const gndFlags = createdFlags.filter((f) => f.net === 'GND');
    const vccFlags = createdFlags.filter((f) => f.net === 'VCC_5V');
    // 1 top-corner pin 112 GND (escaped upward > 830) + 1 bottom trunk GND (below pin 57 at 280)
    expect(gndFlags.length).toBe(2);
    expect(gndFlags.some((f) => f.y > 830)).toBe(true);
    expect(gndFlags.some((f) => f.y < 280 && f.rotation === 0)).toBe(true);
    // VCC_5V (81, 80, 79) sits cleanly upright right in the open gap above pin 81 (y=520..560), NOT forced to top sky 860!
    expect(vccFlags.length).toBe(1);
    expect(vccFlags[0].rotation).toBe(0);
    expect(vccFlags[0].y).toBeGreaterThan(520);
    expect(vccFlags[0].y).toBeLessThan(600);
    // All signal NetPorts align in ONE crisp column strictly outside the inner GND trunk (x >= 580 + 50 = 630)!
    const uniquePortXs = Array.from(new Set(createdPorts.map((p) => p.x)));
    expect(uniquePortXs.length).toBe(1);
    expect(uniquePortXs[0]).toBeGreaterThanOrEqual(630);
  });
});
