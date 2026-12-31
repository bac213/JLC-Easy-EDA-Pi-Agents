import { afterEach, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { applyDirectNetsToCurrentBlock } from '../../agent-assets/extensions/eda-tools/schBlocks.ts';
import { registerSchScript } from '../../agent-assets/extensions/eda-tools/schScriptAgent.ts';
import { buildDraftWiringGuide } from '../dist/tools/sch-neural/draftJudge.js';
import { buildDraftTensors } from '../dist/tools/sch-neural/draftTensors.js';
import { bboxesOverlap } from '../dist/tools/edaGeometry.js';
import {
  detectSheetBorderPixelRect,
  overlaySchematicGridOnPng,
} from '../dist/tools/eda-inspect/renderImage.js';
import {
  clearSchSandboxCache,
  commitSchBlockSandbox,
  sandboxSchBlock,
} from '../dist/tools/schBlockSandbox.js';
import {
  clearDraftBlueprintCache,
  storeCachedDraftBlueprint,
} from '../dist/tools/sch-write/blueprintCache.js';
import { connectSchematicNets } from '../dist/tools/sch-write/connectService.js';
import {
  detectObjectiveVisualOverlaps,
  estimateFlagBBox,
  estimatePortBBox,
} from '../dist/tools/sch-write/wireNormalize.js';

const require = createRequire(import.meta.url);

afterEach(() => {
  clearDraftBlueprintCache();
  clearSchSandboxCache();
});

function make2PinGeom(symId) {
  return {
    symbolUuid: symId,
    bodyBBox: { minX: -10, minY: -6, maxX: 10, maxY: 6 },
    fullBBox: { minX: -20, minY: -6, maxX: 20, maxY: 6 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
  };
}

function make1PinTpGeom(symId) {
  return {
    symbolUuid: symId,
    bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
    fullBBox: { minX: -20, minY: -10, maxX: 10, maxY: 10 },
    pins: [{ pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 }],
  };
}

describe('v31 SCH overlap gating, port text-cut guard, passive bus direct_nets & render grid overlay', () => {
  test('1. Vertical NetPorts 10 units apart collide (±6.5), horizontal stay clear (±4.5), and detectObjectiveVisualOverlaps catches Flag-Flag, Flag-Port & Wire-Port', () => {
    // Vertical ports at x=760 and x=770 (C27.1 vs R13.2) MUST overlap
    const vPortA = estimatePortBBox(90, 760, 350, 'NFC_AC0');
    const vPortB = estimatePortBBox(90, 770, 380, 'NFC_AC1');
    expect(bboxesOverlap(vPortA, vPortB, false)).toBe(true);

    // Parallel horizontal ports 10 units apart (I2C_SDA@310 vs I2C_SCL@300) stay clean
    const hPortA = estimatePortBBox(180, 360, 310, 'I2C_SDA');
    const hPortB = estimatePortBBox(180, 360, 300, 'I2C_SCL');
    expect(bboxesOverlap(hPortA, hPortB, false)).toBe(false);

    const f1 = estimateFlagBBox('VCC', 250, 250, 0, 'VSYS_3V0');
    const f2 = estimateFlagBBox('VCC', 290, 250, 0, 'VSYS_3V0');
    const f3 = estimateFlagBBox('VCC', 330, 250, 0, 'VSYS_3V0');
    const pFd = estimatePortBBox(180, 360, 270, 'NFC_FD');
    const pAc0 = estimatePortBBox(0, 510, 290, 'NFC_AC0');

    const warnings = detectObjectiveVisualOverlaps({
      obstacles: [],
      createdFlags: [
        { label: 'C21.1(VSYS_3V0)', anchor: { x: 250, y: 250 }, box: f1 },
        { label: 'C22.1(VSYS_3V0)', anchor: { x: 290, y: 250 }, box: f2 },
        { label: 'C23.1(VSYS_3V0)', anchor: { x: 330, y: 250 }, box: f3 },
      ],
      allFlags: [
        { label: 'C21.1(VSYS_3V0)', anchor: { x: 250, y: 250 }, box: f1 },
        { label: 'C22.1(VSYS_3V0)', anchor: { x: 290, y: 250 }, box: f2 },
        { label: 'C23.1(VSYS_3V0)', anchor: { x: 330, y: 250 }, box: f3 },
      ],
      createdPorts: [
        { net: 'NFC_FD', anchor: { x: 360, y: 270 }, box: pFd },
        { net: 'NFC_AC0', anchor: { x: 510, y: 290 }, box: pAc0 },
      ],
      allPorts: [
        { net: 'NFC_FD', anchor: { x: 360, y: 270 }, box: pFd },
        { net: 'NFC_AC0', anchor: { x: 510, y: 290 }, box: pAc0 },
      ],
      createdWireSegs: [
        // C24.1 downward wire slicing straight through U4.4 NFC_AC0 text
        { a: { x: 590, y: 325 }, b: { x: 590, y: 250 }, ownerCompIds: new Set() },
      ],
    });

    expect(warnings.some((w) => w.includes('相邻旗标'))).toBe(true);
    expect(warnings.some((w) => w.includes("端口 'NFC_FD'") && w.includes('重叠'))).toBe(true);
    expect(warnings.some((w) => w.includes("端口 'NFC_AC0'") && w.includes('导线穿字提示'))).toBe(true);
  });

  test('2. sandboxSchBlock NEVER reports fake CLEAN on colliding R13/C27 & TP8/TP7 labels or crowded flags, and blocks commit until spaced', async () => {
    const pageName = 'P4_NFC_TEST';
    const r13Geom = make2PinGeom('sym-R13');
    const c27Geom = make2PinGeom('sym-C27');
    const tp7Geom = make1PinTpGeom('sym-TP7');
    const tp8Geom = make1PinTpGeom('sym-TP8');

    const safeArea = {
      has_sheet: true,
      page_size: 'A3',
      show_title_block: false,
      show_border: true,
      sheet_size: { width: 1655, height: 1170 },
      sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
      drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
      recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
    };

    storeCachedDraftBlueprint(
      pageName.toLowerCase(),
      {
        model: 'Draft',
        version: 'test',
        provider: 'test',
        latency_ms: 1,
        micro_blocks: [],
        suggested_slots: [
          { ref: 'R13', x: 500, y: 350, rotation: 180, block_id: 1 },
          { ref: 'C27', x: 500, y: 320, rotation: 0, block_id: 1 },
          { ref: 'TP8', x: 600, y: 350, rotation: 0, block_id: 1 },
          { ref: 'TP7', x: 600, y: 320, rotation: 0, block_id: 1 },
        ],
        wiring_guide: {
          power_flags: [],
          direct_wires: [
            { net: 'NFC_ANT2', pins: ['R13.1', 'TP8.1'], confidence: 0.9 },
            { net: 'NFC_ANT1', pins: ['C27.2', 'TP7.1'], confidence: 0.9 },
          ],
          net_ports: [
            { net: 'NFC_AC1', pins: ['R13.2'], confidence: 0.9 },
            { net: 'NFC_AC0', pins: ['C27.1'], confidence: 0.9 },
          ],
        },
      },
      [],
      {
        pageName,
        pageUuid: 'page-p4-test',
        safeArea,
        geomByRef: new Map([
          ['R13', r13Geom],
          ['C27', c27Geom],
          ['TP7', tp7Geom],
          ['TP8', tp8Geom],
        ]),
        specByRef: new Map([
          ['R13', { ref: 'R13', value: '0R', lcsc: 'C17168' }],
          ['C27', { ref: 'C27', value: '1nF', lcsc: 'C76947' }],
          ['TP7', { ref: 'TP7', value: 'RH-5015', lcsc: 'C5199798' }],
          ['TP8', { ref: 'TP8', value: 'RH-5015', lcsc: 'C5199798' }],
        ]),
        deviceByRef: new Map([
          ['R13', { ref: 'R13', lcsc: 'C17168', displayName: '0R' }],
          ['C27', { ref: 'C27', lcsc: 'C76947', displayName: '1nF' }],
          ['TP7', { ref: 'TP7', lcsc: 'C5199798', displayName: 'RH-5015' }],
          ['TP8', { ref: 'TP8', lcsc: 'C5199798', displayName: 'RH-5015' }],
        ]),
      },
    );

    // Tight Y=350 / Y=320 causes R13 "0R" over C27 and TP8 "RH-5015" over TP7 -> MUST fail clean!
    const badRes = await sandboxSchBlock({
      target_page: pageName,
      block_id: 1,
      refs: ['R13', 'C27', 'TP7', 'TP8'],
    });
    expect(badRes.ok).toBe(true);
    expect(badRes.clean).toBe(false);
    expect(badRes.issues.some((m) => m.includes('器件文字重叠') && (m.includes('R13') || m.includes('TP8')))).toBe(true);

    // Commit MUST be blocked while sandbox is dirty
    const mockBridge = {
      callEda: async (method) => {
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
          return { uuid: 'page-p4-test', name: pageName, parentSchematicName: 'Schematic1' };
        }
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
          return [{ uuid: 'page-p4-test', name: pageName, parentSchematicName: 'Schematic1' }];
        }
        return [];
      },
    };
    const blockedCommit = await commitSchBlockSandbox(mockBridge, {
      target_page: pageName,
      block_id: 1,
      refs: ['R13', 'C27', 'TP7', 'TP8'],
    });
    expect(blockedCommit.ok).toBe(false);
    expect(blockedCommit.blocked_by_sandbox).toBe(true);

    // Widening Y spacing to 390 / 320 eliminates all label collisions -> CLEAN!
    const goodRes = await sandboxSchBlock({
      target_page: pageName,
      block_id: 1,
      refs: ['R13', 'C27', 'TP7', 'TP8'],
      overrides: [
        { ref: 'R13', x: 500, y: 390, rotation: 180 },
        { ref: 'C27', x: 500, y: 320, rotation: 0 },
        { ref: 'TP8', x: 600, y: 390, rotation: 0 },
        { ref: 'TP7', x: 600, y: 320, rotation: 0 },
      ],
    });
    expect(goodRes.ok).toBe(true);
    expect(goodRes.clean).toBe(true);
    expect(goodRes.issues).toEqual([]);
  });

  test('3. portPlacer avoids slicing through an existing horizontal NetPort text zone when routing a downward vertical pin port', async () => {
    const createdWires = [];
    const createdPorts = [];
    let seq = 1;

    const components = [
      {
        primitiveId: 'comp_U4',
        componentType: 'part',
        designator: 'U4',
        x: 450,
        y: 280,
        rotation: 180,
        mirror: false,
      },
      {
        primitiveId: 'comp_C24',
        componentType: 'part',
        designator: 'C24',
        x: 590,
        y: 345,
        rotation: 90,
        mirror: false,
      },
    ];
    const pinsByComp = {
      comp_U4: [
        { primitiveId: 'p_u4_4', pinNumber: '4', pinName: 'AC0', x: 510, y: 290, rotation: 0 },
        { primitiveId: 'p_u4_1', pinNumber: '1', pinName: 'LPD', x: 510, y: 260, rotation: 0 },
      ],
      comp_C24: [
        { primitiveId: 'p_c24_1', pinNumber: '1', pinName: '1', x: 590, y: 325, rotation: 270 },
        { primitiveId: 'p_c24_2', pinNumber: '2', pinName: '2', x: 590, y: 365, rotation: 90 },
      ],
    };

    const bridge = {
      callEda: async (method, args = []) => {
        switch (method) {
          case 'dmt_Schematic.getCurrentSchematicPageInfo':
            return { uuid: 'pg1', name: 'P4_NFC_Antenna', parentSchematicName: 'Schematic1' };
          case 'dmt_Schematic.getAllSchematicPagesInfo':
            return [{ uuid: 'pg1', name: 'P4_NFC_Antenna', parentSchematicName: 'Schematic1' }];
          case 'sch_Document.getCurrentPageInfo':
            return { uuid: 'pg1', name: 'P4_NFC_Antenna', sheetSize: { width: 1655, height: 1170 } };
          case 'sch_PrimitiveComponent.getAll':
            return [
              {
                primitiveId: 'sheet_1',
                componentType: 'drawing_symbol',
                x: 0,
                y: 0,
                rotation: 0,
                titleBlockData: { Width: { value: 1655 }, Height: { value: 1170 }, Size: { value: 'A3' } },
              },
              ...components,
              ...createdPorts,
            ];
          case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId':
            return pinsByComp[String(args[0])] ?? [];
          case 'sch_PrimitiveAttribute.getAll':
            return [];
          case 'sch_PrimitiveWire.getAll':
            return createdWires;
          case 'sch_PrimitiveWire.create': {
            const flat = Array.isArray(args[0][0]) ? args[0].flat() : args[0];
            const w = { primitiveId: `w_${seq++}`, line: flat, net: args[1] ?? '' };
            createdWires.push(w);
            return w;
          }
          case 'sch_PrimitiveComponent.createNetPort': {
            const [dir, net, x, y, edaRot] = args;
            const storedRot = ((360 - Number(edaRot ?? 0)) % 360 + 360) % 360;
            const p = {
              primitiveId: `port_${seq++}`,
              componentType: 'netport',
              component: { name: dir },
              net,
              name: net,
              x,
              y,
              rotation: storedRot,
            };
            createdPorts.push(p);
            return p;
          }
          case 'lib_Device.search':
            return [];
          default:
            return null;
        }
      },
    };

    const res = await connectSchematicNets(bridge, {
      target_page: 'P4_NFC_Antenna',
      use_draft_judge: false,
      ports: [
        { pin: 'U4.4', net: 'NFC_AC0', dir: 'BI' },
        { pin: 'U4.1', net: 'NFC_LPD', dir: 'IN' },
        // Downward pin directly above U4.4's horizontal NFC_AC0 port text (x=510..625, y=290)
        { pin: 'C24.1', net: 'SIG_TEST', dir: 'BI' },
      ],
    });

    expect(res.ok).toBe(true);
    const sigPort = createdPorts.find((p) => p.net === 'SIG_TEST');
    expect(sigPort).toBeDefined();
    // Must NOT drop a downward straight wire right through U4.4 NFC_AC0's text box at y=290!
    const ac0Port = createdPorts.find((p) => p.net === 'NFC_AC0');
    const ac0Box = estimatePortBBox(0, ac0Port.x, ac0Port.y, 'NFC_AC0');
    const slicesAc0 = createdWires.some((w) => {
      for (let i = 0; i + 3 < w.line.length; i += 4) {
        const [x1, y1, x2, y2] = w.line.slice(i, i + 4);
        if (Math.abs(x1 - ac0Port.x) <= 0.5 && Math.abs(y1 - ac0Port.y) <= 0.5) continue;
        if (Math.abs(x2 - ac0Port.x) <= 0.5 && Math.abs(y2 - ac0Port.y) <= 0.5) continue;
        const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
        if (maxX > ac0Box.minX + 2 && minX < ac0Box.maxX - 2 && maxY > ac0Box.minY + 2 && minY < ac0Box.maxY - 2) {
          return true;
        }
      }
      return false;
    });
    expect(slicesAc0).toBe(false);
  });

  test('4. buildDraftWiringGuide keeps intra-block parallel passive buses (NFC_AC0/AC1) as direct_wires, and sandbox/commit applies direct_nets live', async () => {
    // 4a. Single-block 6-comp NFC tuning network (1 IC + 5 two-pin passives) -> MUST stay direct_wires!
    const compSpecs = [
      { ref: 'U4', value: 'ST25DV04K', pins: [
        { number: '1', name: 'LPD', side: 'right' },
        { number: '4', name: 'AC0', side: 'right' },
        { number: '5', name: 'AC1', side: 'right' },
        { number: '6', name: 'VSS', side: 'right' },
        { number: '7', name: 'SDA', side: 'left' },
        { number: '12', name: 'VCC', side: 'left' },
      ]},
      ...['C24', 'C25', 'C26', 'C28', 'C27', 'R13'].map((ref) => ({
        ref,
        value: ref.startsWith('R') ? '0R' : '10pF',
        pins: [
          { number: '1', name: '1', side: 'left' },
          { number: '2', name: '2', side: 'right' },
        ],
      })),
    ];
    const geomByRef = new Map(
      compSpecs.map((c) => [
        c.ref,
        {
          symbolUuid: `sym-${c.ref}`,
          bodyBBox: c.pins.length > 2 ? { minX: -50, minY: -40, maxX: 50, maxY: 40 } : { minX: -10, minY: -6, maxX: 10, maxY: 6 },
          fullBBox: c.pins.length > 2 ? { minX: -60, minY: -40, maxX: 60, maxY: 40 } : { minX: -20, minY: -6, maxX: 20, maxY: 6 },
          pins: c.pins.map((p, idx) => ({
            pinNumber: p.number,
            pinName: p.name,
            x: p.side === 'left' ? -20 : 20,
            y: idx * 10,
            rotation: p.side === 'left' ? 180 : 0,
            side: p.side,
            length: 10,
          })),
        },
      ]),
    );
    const built = buildDraftTensors(
      compSpecs.map((c) => ({
        ref: c.ref,
        value: c.value,
        geometry: geomByRef.get(c.ref),
        pins: c.pins,
      })),
      [
        { name: 'NFC_AC0', pins: ['U4.4', 'C24.1', 'C25.1', 'C26.1', 'C28.1', 'C27.1'] },
        { name: 'NFC_AC1', pins: ['U4.5', 'C24.2', 'C25.2', 'C26.2', 'C28.2', 'R13.2'] },
        { name: 'I2C_SDA', pins: ['U4.7'] },
      ],
    );
    const slots = compSpecs.map((c, idx) => ({
      ref: c.ref,
      x: 400 + idx * 50,
      y: 300,
      rotation: 0,
      block_id: 0,
    }));
    const prior = {
      components: slots.map((s) => ({ ref: s.ref, x_norm: 0.5, y_norm: 0.5, rotation: 0, block_id: 0 })),
      blocks: [{ id: 0, refs: compSpecs.map((c) => c.ref) }],
      nets: [
        { net: 'NFC_AC0', policy: 'net_label', confidence: 0.9 },
        { net: 'NFC_AC1', policy: 'net_label', confidence: 0.9 },
      ],
    };
    const guide = buildDraftWiringGuide(prior, built, slots);
    expect(guide.direct_wires.map((d) => d.net)).toContain('NFC_AC0');
    expect(guide.direct_wires.map((d) => d.net)).toContain('NFC_AC1');
    expect(guide.net_ports.map((p) => p.net)).toContain('I2C_SDA');
    expect(guide.net_ports.map((p) => p.net)).not.toContain('NFC_AC0');
    expect(guide.net_ports.map((p) => p.net)).not.toContain('NFC_AC1');

    // 4b. applyDirectNetsToCurrentBlock promotes intra-block ports, rejects cross-logical-block, preserves 1-pin ports
    const q = {
      plan: {
        parts: [{ ref: 'U4' }, { ref: 'C24' }, { ref: 'C25' }, { ref: 'U5' }],
        batches: [
          {
            refs: ['U4', 'C24', 'C25'],
            logicalBlockId: 0,
            deferred: [],
            work: [
              { name: 'NFC_AC0', kind: 'ports', pins: ['U4.4', 'C24.1', 'C25.1'], dir: 'BI' },
              { name: 'I2C_SDA', kind: 'ports', pins: ['U4.7'], dir: 'BI' },
              { name: 'CROSS_SIG', kind: 'ports', pins: ['U4.1'], dir: 'OUT' },
            ],
          },
          {
            refs: ['U5'],
            logicalBlockId: 1,
            deferred: [],
            work: [{ name: 'CROSS_SIG', kind: 'ports', pins: ['U5.1'], dir: 'IN' }],
          },
        ],
      },
      progress: { index: 0, placed: [], touched: [] },
    };
    const dnRes = applyDirectNetsToCurrentBlock(q, ['NFC_AC0', 'I2C_SDA', 'CROSS_SIG']);
    expect(dnRes.promoted).toEqual(['NFC_AC0']);
    expect(dnRes.rejectedCrossBlock).toEqual(['CROSS_SIG']);
    expect(q.plan.batches[0].work.find((w) => w.name === 'NFC_AC0')?.kind).toBe('nets');
    expect(q.plan.batches[0].work.find((w) => w.name === 'I2C_SDA')?.kind).toBe('ports');
    expect(q.plan.batches[0].work.find((w) => w.name === 'CROSS_SIG')?.kind).toBe('ports');

    // 4c. schScriptAgent live sandbox applies direct_nets AND allows 0-placed preview_only rebuild with direct_nets
    const posted = [];
    const handlers = new Map();
    const fakePi = { on: (ev, fn) => handlers.set(ev, fn), appendEntry: () => {} };
    const ctl = registerSchScript(fakePi, async (endpoint, body) => {
      posted.push({ endpoint, body });
      if (endpoint === '/api/eda/sch/place' && body.preview_only) {
        return {
          ok: true,
          preview_only: true,
          draft_plan: {
            micro_blocks: [{ logical_block_id: 0, refs: ['U4', 'C24', 'C25'] }],
            wiring_guide: {
              power_flags: [],
              direct_wires: [],
              net_ports: [{ net: 'NFC_AC0', pins: ['U4.4', 'C24.1', 'C25.1'] }],
            },
          },
        };
      }
      if (endpoint === '/api/eda/sch/block-sandbox') {
        return { ok: true, clean: true, issues: [], refs: body.refs };
      }
      return { ok: true };
    });
    const fakeParts = [
      { ref: 'U4', lcsc: 'C1' },
      { ref: 'C24', lcsc: 'C2' },
      { ref: 'C25', lcsc: 'C3' },
    ];
    const fakeNets = [{ name: 'NFC_AC0', pins: ['U4.4', 'C24.1', 'C25.1'] }];
    const p1 = await ctl.place(
      { preview_only: true, components: fakeParts, draft_nets: fakeNets },
      { cwd: process.cwd(), page: 'P4_NFC_Antenna' },
    );
    expect(p1.ok).toBe(true);
    // Re-running preview_only with direct_nets when 0 parts are placed MUST succeed
    const p2 = await ctl.place(
      { preview_only: true, components: fakeParts, draft_nets: fakeNets, direct_nets: ['NFC_AC0'] },
      { cwd: process.cwd(), page: 'P4_NFC_Antenna' },
    );
    expect(p2.ok).toBe(true);
    // Sandbox call with direct_nets MUST send kind='nets' in work
    const sb = await ctl.place(
      { block_action: 'sandbox', block_id: 1, direct_nets: ['NFC_AC0'] },
      { cwd: process.cwd(), page: 'P4_NFC_Antenna' },
    );
    expect(sb.ok).toBe(true);
    const sbCall = posted.find((c) => c.endpoint === '/api/eda/sch/block-sandbox');
    expect(sbCall.body.work.find((w) => w.name === 'NFC_AC0')?.kind).toBe('nets');
  });

  test('5. overlaySchematicGridOnPng adds calibrated 10mil grid & rulers to both region and full-page schematic PNGs', async () => {
    const { createCanvas, loadImage } = require('@napi-rs/canvas');

    // 5a. Region mode: 350x340 units rendered at 1400x1360 px (4.0 px/unit -> minor=10, major=50)
    const regCanvas = createCanvas(700, 680);
    const rCtx = regCanvas.getContext('2d');
    rCtx.fillStyle = '#FFFFFF';
    rCtx.fillRect(0, 0, 700, 680);
    rCtx.strokeStyle = '#008000';
    rCtx.lineWidth = 4;
    rCtx.beginPath();
    rCtx.moveTo(100, 200);
    rCtx.lineTo(500, 200);
    rCtx.stroke();
    const regRaw = regCanvas.toBuffer('image/png');

    const regOut = await overlaySchematicGridOnPng(regRaw, {
      mode: 'region',
      coordBox: { minX: 650, minY: 160, maxX: 1000, maxY: 500 },
      detectSheetBorder: false,
    });
    expect(regOut.meta.applied).toBe(true);
    expect(regOut.meta.minor_step).toBe(10);
    expect(regOut.meta.major_step).toBe(50);
    const regImg = await loadImage(regOut.buf);
    expect(regImg.width).toBe(700 + 58 + 18);
    expect(regImg.height).toBe(680 + 30 + 30);

    // 5b. Full-page mode with maroon EasyEDA A3 border + right-side overflow (like P2_MCU_Core.png)
    const fw = 1200;
    const fh = 825;
    const fullCanvas = createCanvas(fw, fh);
    const fCtx = fullCanvas.getContext('2d');
    fCtx.fillStyle = '#FFFFFF';
    fCtx.fillRect(0, 0, fw, fh);
    // Maroon sheet border at [10..1142, 12..812] -> rw=1132, rh=800 -> aspect=1.415 == A3 1655/1170!
    fCtx.strokeStyle = '#800000';
    fCtx.lineWidth = 2;
    fCtx.strokeRect(10, 12, 1132, 800);
    // Stray blue dashed frame extending past right border to x=1185 (must NOT fool border detector!)
    fCtx.strokeStyle = '#2563EB';
    fCtx.strokeRect(1100, 200, 85, 250);
    const fullRaw = fullCanvas.toBuffer('image/png');

    const probeImg = await loadImage(fullRaw);
    const probeC = createCanvas(fw, fh);
    probeC.getContext('2d').drawImage(probeImg, 0, 0);
    const border = detectSheetBorderPixelRect(
      probeC.getContext('2d').getImageData(0, 0, fw, fh).data,
      fw,
      fh,
      1655 / 1170,
    );
    expect(border).not.toBeNull();
    expect(Math.abs(border.x - 10)).toBeLessThanOrEqual(2);
    expect(Math.abs(border.w - 1132)).toBeLessThanOrEqual(4);

    const fullOut = await overlaySchematicGridOnPng(fullRaw, {
      mode: 'full',
      coordBox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
      detectSheetBorder: true,
    });
    expect(fullOut.meta.applied).toBe(true);
    expect(fullOut.meta.major_step).toBeGreaterThanOrEqual(100);
    const fullOutImg = await loadImage(fullOut.buf);
    expect(fullOutImg.width).toBe(fw + 58 + 18);
    expect(fullOutImg.height).toBe(fh + 30 + 30);
  });
});
