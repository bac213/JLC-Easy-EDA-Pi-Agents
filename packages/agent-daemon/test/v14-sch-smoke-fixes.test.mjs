import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifySchNetCanonical,
  classifyPowerOrGroundNet,
  isLocalSeriesRailNet,
} from '../dist/tools/schNetClassifier.js';
import {
  classifySchNet,
  evaluateLiveDraftJudgeFeedback,
} from '../dist/tools/schNeuralAdvisor.js';
import {
  configureSchematicPageProperties,
  fetchAllSchematicComponents,
} from '../dist/tools/edaInspectService.js';
import {
  checkHardPlacementCollisions,
  computeSheetSafeArea,
  extractEsymSubPartNames,
  resolveSubPartShorthand,
  segmentsFormUnintendedJunction,
} from '../dist/tools/edaGeometry.js';
import {
  computeSuggestedPreviewStart,
  connectSchematicNets,
  editSchematicPrimitives,
  extractRawWireSegments,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  auditSchematic,
  tidySchematic,
} from '../dist/tools/edaAuditTidyService.js';
import { LessonSkillStore } from '../dist/tools/lessonSkillStore.js';

test('1. Unified schematic net classifier: single source of truth without legacy ad-hoc wrappers', () => {
  // Ground domains
  assert.equal(classifyPowerOrGroundNet('GND'), 'GND');
  assert.equal(classifyPowerOrGroundNet('DAC_AGND'), 'AGND');
  assert.equal(classifyPowerOrGroundNet('AGND_ANA'), 'AGND');
  assert.equal(classifyPowerOrGroundNet('PWR_PGND'), 'PGND');

  // Positive rails
  assert.equal(classifyPowerOrGroundNet('AVDD_5V'), 'VCC');
  assert.equal(classifyPowerOrGroundNet('DVDD_1V8'), 'VCC');
  assert.equal(classifyPowerOrGroundNet('DAC_DVDD'), 'VCC');
  assert.equal(classifyPowerOrGroundNet('+3V3'), 'VCC');

  // Negative rails explicitly flagged isNegRail=true
  for (const neg of ['VEE_5V', 'VNEG_5V', '-5V', '-5V_ANA', 'AVEE', '-VCC']) {
    const c = classifySchNetCanonical(neg);
    assert.equal(c.isPower, true, `${neg} should be power`);
    assert.equal(c.isNegRail, true, `${neg} should be negative rail`);
    assert.equal(c.railKind, 'VCC', `${neg} railKind should be VCC`);
    assert.deepEqual(classifySchNet(neg), { isPower: true, isGnd: false, isNegRail: true });
  }

  // Control / sense signals excluded
  for (const sig of ['VBAT_SENSE', 'VBUS_DET', 'AVDD_EN', 'LBO_N', 'USB_DP', 'I2C_SDA']) {
    assert.equal(classifyPowerOrGroundNet(sig), null, `${sig} must not classify as power/ground`);
    assert.deepEqual(classifySchNet(sig), { isPower: false, isGnd: false, isNegRail: false });
  }

  // No ad-hoc legacy regex wrappers for non-contract names (enforced upstream by naming contract)
  for (const nonContract of ['VA_5V_PRE', 'VAN_5V_CHP', 'V1V8']) {
    assert.equal(classifyPowerOrGroundNet(nonContract), null, `${nonContract} should not have hacky wrapper`);
    assert.equal(classifySchNet(nonContract).isPower, false, `classifySchNet must agree 1:1 on ${nonContract}`);
  }

  // Local series / filter midpoints
  assert.equal(isLocalSeriesRailNet('AVDD_5V_MID'), true);
  assert.equal(isLocalSeriesRailNet('BUCK_SW'), true);
  assert.equal(isLocalSeriesRailNet('AVDD_5V'), false);
});

test('2. fetchAllSchematicComponents falls back to getAllPrimitiveId + batched get on getAll timeout', async () => {
  const expected = [
    { primitiveId: 'e1', componentType: 'part', designator: 'U1', x: 300, y: 500 },
    { primitiveId: 'e2', componentType: 'part', designator: 'R1', x: 400, y: 500 },
    { primitiveId: 'e3', componentType: 'netflag', net: 'GND', x: 400, y: 460 },
  ];
  let getAllCalls = 0;
  let idFallbackCalls = 0;
  let getCalls = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'sch_PrimitiveComponent.getAll') {
        getAllCalls++;
        throw new Error('[REQUEST_TIMEOUT] invoke timed out after 25000ms');
      }
      if (method === 'sch_PrimitiveComponent.getAllPrimitiveId') {
        idFallbackCalls++;
        const typeFilter = args?.[0];
        if (!typeFilter) return expected.map((c) => c.primitiveId);
        return expected.filter((c) => c.componentType === typeFilter).map((c) => c.primitiveId);
      }
      if (method === 'sch_PrimitiveComponent.get') {
        getCalls++;
        const id = Array.isArray(args?.[0]) ? args[0][0] : args?.[0];
        return expected.find((c) => c.primitiveId === id) ?? null;
      }
      return [];
    },
  };

  const comps = await fetchAllSchematicComponents(mockBridge);
  assert.equal(getAllCalls, 1);
  assert.ok(idFallbackCalls >= 1, 'should invoke getAllPrimitiveId fallback');
  assert.equal(getCalls, 3, 'should fetch each primitive via batched get');
  assert.deepEqual(
    comps.map((c) => c.primitiveId).sort(),
    ['e1', 'e2', 'e3'],
  );
});

test('3. Multi-part sub_part extraction, shorthand resolution, U8.1:4 addressing & independent local flags', async () => {
  const fakeEsym = [
    '{"type":"PART","id":"OPA1662AIDR.1"}||{}|',
    '{"type":"PART","id":"OPA1662AIDR.2"}||{}|',
  ].join('\n');
  const subParts = extractEsymSubPartNames(fakeEsym);
  assert.deepEqual(subParts, ['OPA1662AIDR.1', 'OPA1662AIDR.2']);
  assert.equal(resolveSubPartShorthand('1', subParts), 'OPA1662AIDR.1');
  assert.equal(resolveSubPartShorthand('2', subParts), 'OPA1662AIDR.2');
  assert.equal(resolveSubPartShorthand('A', subParts), 'OPA1662AIDR.1');
  assert.equal(resolveSubPartShorthand('B', subParts), 'OPA1662AIDR.2');
  assert.equal(resolveSubPartShorthand('.2', subParts), 'OPA1662AIDR.2');

  // Two sub-units sharing designator U8 far apart (Y=700 vs Y=300), both having pin 8 (V+) and pin 4 (V-)
  const createdWires = [];
  const createdFlags = [];
  let seq = 0;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-mp', name: 'P3_DAC', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cU8_1', componentType: 'part', designator: 'U8', subPartName: 'OPA1662AIDR.1', x: 500, y: 700, rotation: 0 },
          { primitiveId: 'cU8_2', componentType: 'part', designator: 'U8', subPartName: 'OPA1662AIDR.2', x: 500, y: 300, rotation: 0 },
          { primitiveId: 'cR1', componentType: 'part', designator: 'R1', x: 360, y: 310, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cU8_1') {
          return [
            { pinNumber: '1', pinName: 'OUTA', x: 540, y: 700, rotation: 0 },
            { pinNumber: '8', pinName: 'V+', x: 500, y: 730, rotation: 90 },
            { pinNumber: '4', pinName: 'V-', x: 500, y: 670, rotation: 270 },
          ];
        }
        if (args[0] === 'cU8_2') {
          return [
            { pinNumber: '5', pinName: 'INB+', x: 460, y: 310, rotation: 180 },
            { pinNumber: '8', pinName: 'V+', x: 500, y: 330, rotation: 90 },
            { pinNumber: '4', pinName: 'V-', x: 500, y: 270, rotation: 270 },
          ];
        }
        if (args[0] === 'cR1') {
          return [
            { pinNumber: '1', pinName: '1', x: 340, y: 310, rotation: 180 },
            { pinNumber: '2', pinName: '2', x: 380, y: 310, rotation: 0 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const [ident, net, x, y, rot] = args;
        const f = { primitiveId: `f${++seq}`, ident, net, x, y, rot };
        createdFlags.push(f);
        return f;
      }
      return true;
    },
  };

  const res = await connectSchematicNets(mockBridge, {
    wires: [{ from: 'R1.2', to: 'U8.2:5' }],
    flags: [
      { pin: 'U8.8', net: 'AVDD_5V' },
      { pin: 'U8.4', net: 'VEE_5V' },
    ],
  });
  assert.equal(res.ok, true, `connect failed: ${JSON.stringify(res.errors)}`);

  // U8.2:5 connected cleanly to R1.2 at y=310
  assert.ok(createdWires.some((w) => Array.isArray(w.line) && w.line[1] === 310 && w.line[3] === 310));

  // U8.8 and U8.4 expanded to 2 independent local flags EACH (4 total), with ZERO 400-unit cross-unit vertical power wire!
  const vccFlags = createdFlags.filter((f) => f.net === 'AVDD_5V');
  const veeFlags = createdFlags.filter((f) => f.net === 'VEE_5V');
  assert.equal(vccFlags.length, 2, `expected 2 local AVDD_5V flags (one per sub-unit), got ${JSON.stringify(vccFlags)}`);
  assert.equal(veeFlags.length, 2, `expected 2 local VEE_5V flags (one per sub-unit), got ${JSON.stringify(veeFlags)}`);
  const hugeSpanWire = createdWires.some((w) => {
    const l = w.line;
    return Array.isArray(l) && typeof l[0] === 'number' && Math.hypot(l[2] - l[0], l[3] - l[1]) > 200;
  });
  assert.equal(hugeSpanWire, false, `must not draw cross-unit vertical bridge wire: ${JSON.stringify(createdWires)}`);
});

test('4. Shared horizontal power/filter rail coalesces horizontal feeder + vertical cap row + TP into 1 rail + 1 flag', async () => {
  const createdWires = [];
  const createdFlags = [];
  let seq = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-rail', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cL2', componentType: 'part', designator: 'L2', x: 300, y: 600, rotation: 0 },
          { primitiveId: 'cC9', componentType: 'part', designator: 'C9', x: 420, y: 560, rotation: 270 },
          { primitiveId: 'cC10', componentType: 'part', designator: 'C10', x: 480, y: 560, rotation: 270 },
          { primitiveId: 'cC11', componentType: 'part', designator: 'C11', x: 540, y: 560, rotation: 270 },
          { primitiveId: 'cTP4', componentType: 'part', designator: 'TP4', x: 600, y: 560, rotation: 270 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const map = {
          cL2: [
            { pinNumber: '1', pinName: '1', x: 280, y: 600, rotation: 180 },
            { pinNumber: '2', pinName: '2', x: 320, y: 600, rotation: 0 },
          ],
          cC9: [
            { pinNumber: '1', pinName: '1', x: 420, y: 580, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 420, y: 540, rotation: 270 },
          ],
          cC10: [
            { pinNumber: '1', pinName: '1', x: 480, y: 580, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 480, y: 540, rotation: 270 },
          ],
          cC11: [
            { pinNumber: '1', pinName: '1', x: 540, y: 580, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 540, y: 540, rotation: 270 },
          ],
          cTP4: [{ pinNumber: '1', pinName: '1', x: 600, y: 580, rotation: 90 }],
        };
        return map[args[0]] ?? [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const [ident, net, x, y, rot] = args;
        const f = { primitiveId: `f${++seq}`, ident, net, x, y, rot };
        createdFlags.push(f);
        return f;
      }
      return true;
    },
  };

  const res = await connectSchematicNets(mockBridge, {
    flags: [{ pins: ['L2.2', 'C9.1', 'C10.1', 'C11.1', 'TP4.1'], net: 'AVDD_5V' }],
  });
  assert.equal(res.ok, true, `rail connect failed: ${JSON.stringify(res.errors)}`);

  // Exactly ONE AVDD_5V power flag on the outer end (x=600) + ONE continuous horizontal trunk at y=600 from x=320 to x=600!
  const pwrFlags = createdFlags.filter((f) => f.net === 'AVDD_5V');
  assert.equal(pwrFlags.length, 1, `expected single AVDD_5V flag for whole filter rail, got ${JSON.stringify(pwrFlags)}`);
  assert.equal(pwrFlags[0].x, 600, `expected single flag at outer end x=600, got ${JSON.stringify(pwrFlags[0])}`);
  assert.ok(
    createdWires.some((w) => Array.isArray(w.line) && w.line[0] === 320 && w.line[1] === 600 && w.line[2] === 600 && w.line[3] === 600),
    `expected continuous horizontal rail wire [320,600,600,600], got ${JSON.stringify(createdWires)}`,
  );
});

test('5. Anti-U-loop guard does NOT falsely skip coord-to-pin corridor wires (T2 TP12 regression)', async () => {
  const createdWires = [
    // The original fixture runs directly over both endpoints. Reject the short first.
    { primitiveId: 'w_other', line: [380, 420, 460, 420], net: 'OTHER_NET' },
  ];
  let seq = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-tp12', name: 'P2_BT', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cR16', componentType: 'part', designator: 'R16', x: 460, y: 420, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: '1', x: 440, y: 420, rotation: 180 },
          { pinNumber: '2', pinName: '2', x: 480, y: 420, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      return true;
    },
  };

  const corridor = { wires: [{ from: '400,420', to: 'R16.1', net: 'BT_SIG' }] };
  const blocked = await connectSchematicNets(mockBridge, corridor);
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors.join(' '), /短接/);
  assert.equal(createdWires.length, 1);
  createdWires[0].line = [380, 440, 460, 440];
  const res = await connectSchematicNets(mockBridge, corridor);
  assert.equal(res.ok, true);
  assert.ok(!(res.style_corrections ?? []).some((s) => s.includes('防自环跳过')), 'coord->pin corridor must not be skipped');
  assert.equal(res.created.wires, 1, 'coord->pin wire must actually be created');
});

test('6. Dangling blind wire stub detection in both connectSchematicNets and auditSchematic', async () => {
  const createdWires = [];
  let seq = 0;
  const comps = [
    { primitiveId: 'cQ3', componentType: 'part', designator: 'Q3', x: 700, y: 600, rotation: 0 },
    { primitiveId: 'cR7', componentType: 'part', designator: 'R7', x: 820, y: 650, rotation: 270 },
  ];

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-stub', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cQ3') return [{ pinNumber: '1', pinName: 'B', x: 740, y: 600, rotation: 0 }];
        if (args[0] === 'cR7') {
          return [
            { pinNumber: '1', pinName: '1', x: 820, y: 670, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 820, y: 630, rotation: 270 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (
        method === 'sch_PrimitiveRectangle.getAll' ||
        method === 'sch_PrimitiveText.getAll' ||
        method === 'sch_PrimitivePolygon.getAll' ||
        method === 'sch_PrimitiveAttribute.getAll'
      ) {
        return [];
      }
      return true;
    },
  };

  // Exact T1 Q3.1 -> (880,600) with R7.2 tapping at (820,600), leaving (820,600)->(880,600) blind dangling stub!
  const connRes = await connectSchematicNets(mockBridge, {
    wires: [
      { from: 'Q3.1', to: '880,600' },
      { from: 'R7.2', to: '820,600' },
    ],
  });
  assert.equal(connRes.ok, true);
  assert.ok(
    (connRes.style_warnings ?? []).some((w) => w.includes('悬空线尾告警') && w.includes('880,600')),
    `expected 悬空线尾告警 for (880,600), got ${JSON.stringify(connRes.style_warnings)}`,
  );

  // auditSchematic also surfaces dangling_wire_stubs in summary and page geometry report
  const auditRes = await auditSchematic(mockBridge, { compare_blueprints: false, run_drc: false });
  assert.equal(auditRes.ok, true);
  assert.ok(
    auditRes.summary.dangling_wire_stubs >= 1,
    `expected summary.dangling_wire_stubs >= 1, got ${JSON.stringify(auditRes.summary)}`,
  );
  const pageStubs = (auditRes.pages ?? []).flatMap((p) => p.geometry?.dangling_wire_stubs ?? []);
  assert.ok(
    pageStubs.some((s) => s.x === 880 && s.y === 600),
    `expected (880,600) in page geometry dangling_wire_stubs, got ${JSON.stringify(pageStubs)}`,
  );
});

test('7. eda_sch_edit(action="modify") reports explicit 参数误用 error when given top-level primitive_ids', async () => {
  const mockBridge = {
    async callEda(method) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-mod', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      return [];
    },
  };

  const res = await editSchematicPrimitives(mockBridge, {
    action: 'modify',
    primitive_ids: ['f123'],
  });
  assert.equal(res.ok, false, 'modify with top-level primitive_ids must fail with explicit error');
  assert.ok(
    (res.errors ?? []).some((e) => e.includes('参数误用') && e.includes("action='delete'")),
    `expected actionable 参数误用 error, got ${JSON.stringify(res)}`,
  );
});

test('8. Draft-Judge allows horizontal power/GND flags, downward negative rails, and unwired parts mid-build', async () => {
  // Horizontal power/GND flags + downward VEE_5V negative rail on IC bottom + an unwired IC mid-build
  const page = {
    components: [
      {
        ref: 'U1', value: 'OPA1662', libId: 'OPAMP', x: 300, y: 500,
        bodyBBox: { minX: 270, minY: 470, maxX: 330, maxY: 530 },
        fullBBox: { minX: 250, minY: 450, maxX: 350, maxY: 550 },
        pins: [
          { designator: 'U1', pinNumber: '1', x: 260, y: 510, rotation: 180 },
          { designator: 'U1', pinNumber: '4', x: 300, y: 460, rotation: 270 },
          { designator: 'U1', pinNumber: '8', x: 300, y: 540, rotation: 90 },
        ],
      },
      {
        ref: 'R1', value: '10k', libId: 'R', x: 180, y: 510,
        bodyBBox: { minX: 165, minY: 505, maxX: 195, maxY: 515 },
        fullBBox: { minX: 160, minY: 500, maxX: 200, maxY: 520 },
        pins: [
          { designator: 'R1', pinNumber: '1', x: 160, y: 510, rotation: 180 },
          { designator: 'R1', pinNumber: '2', x: 200, y: 510, rotation: 0 },
        ],
      },
      {
        // Unwired component mid-construction (no wires attached yet)
        ref: 'U2', value: 'LDO', libId: 'LDO', x: 600, y: 500,
        bodyBBox: { minX: 570, minY: 470, maxX: 630, maxY: 530 },
        fullBBox: { minX: 550, minY: 450, maxX: 650, maxY: 550 },
        pins: [
          { designator: 'U2', pinNumber: '1', x: 560, y: 510, rotation: 180 },
          { designator: 'U2', pinNumber: '2', x: 560, y: 490, rotation: 180 },
        ],
      },
    ],
    wires: [
      { segments: [[{ x: 200, y: 510 }, { x: 260, y: 510 }]] },
      { segments: [[{ x: 160, y: 510 }, { x: 140, y: 510 }]] },
      { segments: [[{ x: 300, y: 460 }, { x: 300, y: 440 }]] },
      { segments: [[{ x: 300, y: 540 }, { x: 300, y: 560 }]] },
    ],
    flagsAndPorts: [
      // Horizontal sideways GND (rot=270°) off R1.1, downward negative rail VEE_5V (rot=180°) off U1.4, upward AVDD_5V off U1.8
      { kind: 'netflag', net: 'GND', x: 140, y: 510, rotation: 270, componentName: 'GND' },
      { kind: 'netflag', net: 'VEE_5V', x: 300, y: 440, rotation: 180, componentName: 'VCC' },
      { kind: 'netflag', net: 'AVDD_5V', x: 300, y: 560, rotation: 0, componentName: 'VCC' },
    ],
  };

  const fb = await evaluateLiveDraftJudgeFeedback(page, { alertThreshold: 0.45 });
  assert.ok(fb, 'should return feedback object');
  assert.equal(
    fb.alerts.some((a) => a.defect === 'power_gnd_inverted'),
    false,
    `horizontal GND and downward negative rail must NOT emit power_gnd_inverted, got ${JSON.stringify(fb.alerts)}`,
  );
  assert.equal(
    fb.alerts.some((a) => a.ref === 'U2' && a.defect === 'symmetry_or_alignment_broken'),
    false,
    `unwired U2 mid-construction must NOT emit symmetry_or_alignment_broken, got ${JSON.stringify(fb.alerts)}`,
  );
});

test('9. Unrecognized flag net fallback to NET warns explicitly AND avoids vertical short through component below', async () => {
  const createdWires = [];
  let seq = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-netfb', name: 'P3_DAC', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A3' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cR21', componentType: 'part', designator: 'R21', x: 500, y: 600, rotation: 270 },
          // Capacitor placed directly below R21.2 at y=550 (distance 30 units below R21.2@(500,580)!)
          { primitiveId: 'cC36', componentType: 'part', designator: 'C36', x: 500, y: 530, rotation: 270 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cR21') {
          return [
            { pinNumber: '1', pinName: '1', x: 500, y: 620, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 500, y: 580, rotation: 270 },
          ];
        }
        if (args[0] === 'cC36') {
          return [
            { pinNumber: '1', pinName: '1', x: 500, y: 550, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 500, y: 510, rotation: 270 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      return true;
    },
  };

  // Unrecognized net passed in flags without type -> must warn explicitly AND shorten stub so it NEVER reaches C36.1@(500,550)!
  const res = await connectSchematicNets(mockBridge, {
    flags: [{ pin: 'R21.2', net: 'CUSTOM_MYSTERY_RAIL' }],
  });
  assert.equal(res.ok, true);
  assert.ok(
    (res.style_warnings ?? []).some((w) => w.includes('CUSTOM_MYSTERY_RAIL') && w.includes('未命中标准电源/地命名规范')),
    `expected explicit fallback warning for unrecognized flag net, got ${JSON.stringify(res.style_warnings)}`,
  );
  const shortsC36 = createdWires.some((w) => {
    const l = w.line;
    if (!Array.isArray(l) || typeof l[0] !== 'number') return false;
    return l[0] === 500 && l[2] === 500 && Math.min(l[1], l[3]) <= 550;
  });
  assert.equal(shortsC36, false, `NET fallback stub must not blast vertically into C36.1@(500,550), got ${JSON.stringify(createdWires)}`);
});

test('10. Pin-exit gate guard prevents USB-C J1 B7/A6/A7/B6 interleaved D+/D- four-pin short (Round 2 T1 regression)', async () => {
  const createdWires = [];
  let seq = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-usbc', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A2' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cJ1', componentType: 'part', designator: 'J1', x: 1105, y: 955, rotation: 0 },
          { primitiveId: 'cD1', componentType: 'part', designator: 'D1', x: 820, y: 950, rotation: 180 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cJ1') {
          return [
            { pinNumber: 'B7', pinName: 'Dn2', x: 1070, y: 970, rotation: 180 },
            { pinNumber: 'A6', pinName: 'Dp1', x: 1070, y: 960, rotation: 180 },
            { pinNumber: 'A7', pinName: 'Dn1', x: 1070, y: 950, rotation: 180 },
            { pinNumber: 'B6', pinName: 'Dp2', x: 1070, y: 940, rotation: 180 },
          ];
        }
        if (args[0] === 'cD1') {
          return [
            { pinNumber: '1', pinName: 'IO1', x: 860, y: 940, rotation: 0 },
            { pinNumber: '2', pinName: 'GND', x: 860, y: 950, rotation: 0 },
            { pinNumber: '3', pinName: 'IO2', x: 860, y: 960, rotation: 0 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      return true;
    },
  };

  // Exact L33 T1-power call: 4 unnamed interleaved USB-C D+/D- wires!
  const res = await connectSchematicNets(mockBridge, {
    wires: [
      { from: 'D1.1', to: 'J1.B6' },
      { from: 'D1.3', to: 'J1.B7' },
      { from: 'J1.A6', to: 'J1.B6' },
      { from: 'J1.A7', to: 'J1.B7' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(
    (res.style_warnings ?? []).some((w) => w.includes('物理短路告警')),
    false,
    `interleaved USB-C D+/D- must route cleanly without short warning: ${JSON.stringify(res.style_warnings)}`,
  );

  // Verify graph connectivity: D1.1/J1.A6/J1.B6 MUST NOT physically touch D1.3/J1.A7/J1.B7!
  const allSegs = createdWires.flatMap((w) => extractRawWireSegments(w.line));
  const bfsReach = (seed) => {
    const seen = new Set();
    const q = [];
    for (let i = 0; i < allSegs.length; i++) {
      const [a, b] = allSegs[i];
      if (
        (Math.abs(a.x - seed.x) <= 0.5 && Math.abs(a.y - seed.y) <= 0.5) ||
        (Math.abs(b.x - seed.x) <= 0.5 && Math.abs(b.y - seed.y) <= 0.5)
      ) {
        seen.add(i);
        q.push(i);
      }
    }
    while (q.length > 0) {
      const cur = allSegs[q.shift()];
      for (let j = 0; j < allSegs.length; j++) {
        if (seen.has(j)) continue;
        if (segmentsFormUnintendedJunction(cur[0], cur[1], allSegs[j][0], allSegs[j][1], 0.5)) {
          seen.add(j);
          q.push(j);
        }
      }
    }
    return seen;
  };
  const dpReach = bfsReach({ x: 860, y: 940 }); // D1.1
  const dnReach = bfsReach({ x: 860, y: 960 }); // D1.3
  const overlap = [...dpReach].filter((i) => dnReach.has(i));
  assert.equal(overlap.length, 0, `D+ and D- wires must NOT physically short! segs=${JSON.stringify(allSegs)}`);
});

test('11. Manual direct foreign-wire overlap is rejected before writing', async () => {
  const createdWires = [{ primitiveId: 'w_ivrn', line: [560, 750, 560, 960], net: '' }];
  let seq = 0;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-short', name: 'P3_DAC', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A2' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      return true;
    },
  };

  // Collinear overlap on x=560 (T3-dac L130 exact regression!)
  const res = await connectSchematicNets(mockBridge, {
    wires: [{ from: '560,920', to: '560,900', style: 'direct' }],
  });
  // Wait: because both endpoints lie on w_ivrn, collectConnectedWireIndices treats it as touching w_ivrn;
  // test a wire whose INTERIOR hits foreign wire [560,750,560,960] from outside!
  const res2 = await connectSchematicNets(mockBridge, {
    wires: [{ from: '540,920', to: '560,920', style: 'direct' }, { from: '540,800', to: '580,800', style: 'direct' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res2.ok, true);

  // Clean interior collinear hit: start at (560, 700) [not on w_ivrn] -> end at (560, 980) [not on w_ivrn], overlapping [560,750..960]
  const before = createdWires.length;
  const res3 = await connectSchematicNets(mockBridge, {
    wires: [{ from: '560,700', to: '560,980', style: 'direct' }],
  });
  assert.equal(res3.ok, false);
  assert.match(res3.errors.join(' '), /短路拦截/);
  assert.equal(createdWires.length, before);
});

test('12. Delete netflag cleans dedicated stub wire (preserving shared rails) AND bend_y staggers adjacent pins without shorting', async () => {
  const comps = [
    { primitiveId: 'cU8', componentType: 'part', designator: 'U8', x: 1300, y: 900, rotation: 0 },
    { primitiveId: 'cC1', componentType: 'part', designator: 'C1', x: 500, y: 500, rotation: 270 },
    { primitiveId: 'cC2', componentType: 'part', designator: 'C2', x: 560, y: 500, rotation: 270 },
    { primitiveId: 'fDel1', componentType: 'netflag', net: 'AVDD_3V3', x: 1215, y: 900, rotation: 90 },
    { primitiveId: 'fShared', componentType: 'netflag', net: 'VDD_3V3', x: 560, y: 540, rotation: 0 },
  ];
  let wires = [
    // Dedicated 1-pin stub wire for fDel1 -> MUST be auto-deleted when fDel1 is deleted!
    { primitiveId: 'wStub1', line: [1235, 900, 1215, 900], net: '' },
    // Shared rail between C1.1 and C2.1 + fShared -> MUST be preserved when fShared is deleted!
    { primitiveId: 'wShared', line: [500, 520, 560, 520, 560, 520, 560, 540], net: '' },
  ];
  const deletedWireBatches = [];
  let seq = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-u8', name: 'P3_DAC', titleBlockData: { Symbol: { value: 'Sheet-Symbol_A2' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cU8') {
          return [
            { pinNumber: '10', pinName: 'AVCC', x: 1235, y: 900, rotation: 180 },
            { pinNumber: '11', pinName: 'AGND', x: 1235, y: 890, rotation: 180 },
            { pinNumber: '12', pinName: 'AVCC2', x: 1235, y: 880, rotation: 180 },
            { pinNumber: '13', pinName: 'DVCC', x: 1235, y: 870, rotation: 180 },
            { pinNumber: '14', pinName: 'DGND', x: 1235, y: 860, rotation: 180 },
          ];
        }
        if (args[0] === 'cC1') return [{ pinNumber: '1', pinName: '1', x: 500, y: 520, rotation: 90 }];
        if (args[0] === 'cC2') return [{ pinNumber: '1', pinName: '1', x: 560, y: 520, rotation: 90 }];
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return wires;
      if (method === 'sch_PrimitiveWire.delete') {
        const ids = args[0] ?? [];
        deletedWireBatches.push(...ids);
        wires = wires.filter((w) => !ids.includes(w.primitiveId));
        return true;
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        const ids = args[0] ?? [];
        for (let i = comps.length - 1; i >= 0; i--) {
          if (ids.includes(comps[i].primitiveId)) comps.splice(i, 1);
        }
        return true;
      }
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++seq}`, line: args[0], net: args[1] ?? '' };
        wires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const [ident, net, x, y, rot] = args;
        const f = { primitiveId: `f${++seq}`, componentType: 'netflag', ident, net, x, y, rot };
        comps.push(f);
        return f;
      }
      return true;
    },
  };

  // 1. Delete fDel1 & fShared -> wStub1 must be auto-cleaned, wShared MUST remain!
  const delRes = await editSchematicPrimitives(mockBridge, {
    action: 'delete',
    primitive_ids: ['fDel1', 'fShared'],
  });
  assert.equal(delRes.ok, true);
  assert.ok(deletedWireBatches.includes('wStub1'), `dedicated flag stub wStub1 must be auto-cleaned, deleted=${JSON.stringify(deletedWireBatches)}`);
  assert.equal(deletedWireBatches.includes('wShared'), false, 'shared 2-pin rail wShared must NOT be deleted');

  // 2. Place 4 adjacent different-net bend_y flags on U8.10..13 (exact T3-dac L168 regression!):
  //    MUST stagger vertical columns (never merge AVDD_3V3 & GND & VDD_3V3 onto one x=1215 vertical bus!)
  const bendRes = await connectSchematicNets(mockBridge, {
    flags: [
      { pin: 'U8.10', net: 'AVDD_3V3', stub: 20, bend_y: 80 },
      { pin: 'U8.11', net: 'GND', stub: 20, bend_y: -80 },
      { pin: 'U8.12', net: 'AVDD_3V3', stub: 20, bend_y: 60 },
      { pin: 'U8.13', net: 'VDD_3V3', stub: 20, bend_y: -60 },
    ],
  });
  assert.equal(bendRes.ok, true, `staggered bend_y failed: ${JSON.stringify(bendRes.errors)}`);
  const gndFlag = (bendRes.created_flags ?? []).find((f) => f.net === 'GND');
  const vddFlag = (bendRes.created_flags ?? []).find((f) => f.net === 'VDD_3V3');
  assert.ok(gndFlag && vddFlag, `expected both GND and VDD_3V3 flags created, got ${JSON.stringify(bendRes.created_flags)}`);
  assert.notEqual(gndFlag.x, vddFlag.x, `GND and VDD_3V3 downward bend_y flags must stagger to different X columns instead of shorting at x=${gndFlag.x}`);
});

test('13. configureSchematicPageProperties does not corrupt visible Border when show_border=true is re-sent', async () => {
  const sentTbPayloads = [];
  const pageState = {
    uuid: 'pg-p3',
    name: 'P3_DAC',
    showTitleBlock: false,
    titleBlockData: {
      Size: { showTitle: null, showValue: null, value: 'A3' },
      Width: { showTitle: null, showValue: null, value: 1655 },
      Height: { showTitle: null, showValue: null, value: 1170 },
      Border: { showTitle: null, showValue: null, value: '1' },
      'Title Block': { showTitle: null, showValue: null, value: '0' },
    },
  };
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo' || method === 'dmt_Schematic.getSchematicPageInfo') {
        return pageState;
      }
      if (method === 'dmt_Schematic.modifySchematicPageTitleBlock') {
        const [showTb, data] = args;
        sentTbPayloads.push(data ?? {});
        if (typeof showTb === 'boolean') pageState.showTitleBlock = showTb;
        if (data?.Width) pageState.titleBlockData.Width.value = data.Width.value;
        if (data?.Height) pageState.titleBlockData.Height.value = data.Height.value;
        if (data?.Size) pageState.titleBlockData.Size.value = data.Size.value;
        if (data?.Border) {
          // Simulate EasyEDA Pro's quirk: sending { showValue: false, value: '1' } turns Border OFF!
          pageState.titleBlockData.Border.value = data.Border.showValue === false ? '0' : String(data.Border.value);
        }
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      return true;
    },
  };

  const res = await configureSchematicPageProperties(mockBridge, 'P3_DAC', {
    page_size: 'A2',
    show_title_block: false,
    show_border: true,
  }, { skipPageSwitch: true });
  assert.equal(res.ok, true);
  assert.equal(res.show_border, true, 'show_border must remain true and never flip to false');
  assert.equal(sentTbPayloads[0]?.Border, undefined, 'must skip redundant Border write when Border is already enabled');
});

test('14. Top-40% canvas release, wall-free right/top draft desk, and tidySchematic auto-enlarge + sub-cluster reflow', async () => {
  // 1. Top 40% released on >10 part A2 page: y >= 1250 instead of old 950!
  const safeA2 = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, otherProperty: { Width: 2335, Height: 1650 } }],
    { showTitleBlock: false, titleBlockData: { Width: { value: 2335 }, Height: { value: 1650 } } },
  );
  const startA2Large = computeSuggestedPreviewStart(safeA2, undefined, 50);
  assert.ok(startA2Large.y >= 1250, `expected A2 >10-part startY >= 1250 (top 40% released), got ${startA2Large.y}`);

  // 2. Wall-free right/top draft desk: placing beyond maxX / maxY is NOT hard-blocked, while minX < 25 still blocks!
  const safeA4 = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } }],
    { showTitleBlock: false },
  );
  const rightDraftBlockers = checkHardPlacementCollisions(
    [],
    [{
      ref: 'U1', primitiveId: 'c1', x: 1500, y: 500, pinCount: 8,
      bodyBBox: { minX: 1460, minY: 460, maxX: 1540, maxY: 540 },
      fullBBox: { minX: 1440, minY: 440, maxX: 1560, maxY: 560 },
    }],
    safeA4,
  );
  assert.equal(rightDraftBlockers.length, 0, `right draft desk placement must NOT hard-block, got ${JSON.stringify(rightDraftBlockers)}`);

  // 3. tidySchematic(operations=['reflow_modules']) splits 2 independent blocks drawn way past A4 right wall
  //    and auto-enlarges A4 -> A3 while shifting both cleanly inside A3!
  const pageState = {
    uuid: 'pg-reflow',
    name: 'P1_Power',
    showTitleBlock: false,
    titleBlockData: {
      Size: { value: 'A4' },
      Width: { value: 1170 },
      Height: { value: 825 },
      Border: { value: '1' },
      'Title Block': { value: '0' },
    },
  };
  const comps = [
    { primitiveId: 'cJ1', componentType: 'part', designator: 'J1', x: 200, y: 500, rotation: 0 },
    { primitiveId: 'cU2', componentType: 'part', designator: 'U2', x: 1600, y: 500, rotation: 0 }, // outside A4 maxX=1170!
  ];
  const pinsByComp = {
    cJ1: [
      { pinNumber: '1', pinName: 'VBUS', x: 180, y: 500, rotation: 180 },
      { pinNumber: '2', pinName: 'GND', x: 220, y: 500, rotation: 0 },
    ],
    cU2: [
      { pinNumber: '1', pinName: 'VIN', x: 1580, y: 500, rotation: 180 },
      { pinNumber: '2', pinName: 'VOUT', x: 1620, y: 500, rotation: 0 },
    ],
  };
  // Give each block a 580x420 L-shape -> 2 blocks cannot fit side-by-side (580*2+150 > A4 width 1120)
  // NOR stacked vertically (420*2+150 > A4 height 775) -> genuinely triggers auto-enlarge A4 -> A3!
  const wires = [
    { primitiveId: 'w1', line: [[180, 500, 760, 500], [180, 500, 180, 80]], net: '' },
    { primitiveId: 'w2', line: [[1580, 500, 2160, 500], [1580, 500, 1580, 80]], net: '' },
  ];

  const tidyBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo' || method === 'dmt_Schematic.getSchematicPageInfo') {
        return pageState;
      }
      if (method === 'dmt_Schematic.modifySchematicPageTitleBlock') {
        const [, data] = args;
        if (data?.Width) pageState.titleBlockData.Width.value = data.Width.value;
        if (data?.Height) pageState.titleBlockData.Height.value = data.Height.value;
        if (data?.Size) pageState.titleBlockData.Size.value = data.Size.value;
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByComp[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return wires;
      if (
        method === 'sch_PrimitiveRectangle.getAll' ||
        method === 'sch_PrimitiveText.getAll' ||
        method === 'sch_PrimitivePolygon.getAll' ||
        method === 'sch_PrimitiveAttribute.getAll'
      ) {
        return [];
      }
      return true;
    },
  };

  const dryRes = await tidySchematic(tidyBridge, {
    operations: ['reflow_modules'],
    dry_run: true,
    verify_netlist: false,
    use_draft_judge: false,
  });
  assert.equal(dryRes.ok, true, `reflow_modules dry_run failed: ${JSON.stringify(dryRes)}`);
  assert.equal(dryRes.would_enlarge_sheet_to, 'A3', `expected auto-enlarge A4 -> A3, got ${JSON.stringify(dryRes)}`);
  assert.ok((dryRes.planned_moves?.length ?? 0) >= 1, 'expected rigid cluster reflow moves');
});

test('15. LessonSkillStore refreshes cached built-in lesson when seed file is newer (mtime sync)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-lesson-sync-'));
  try {
    const seedDir = path.join(tmpRoot, 'seed');
    const memDir = path.join(tmpRoot, 'mem');
    const lessonsDir = path.join(memDir, 'lessons');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(lessonsDir, { recursive: true });

    const oldMd = `---\nlesson_id: test-sync-spec\nkind: guideline\ntitle: "Old Title"\nstages: ["script"]\nseverity: caution\ntrust_level: verified\npinned: true\nstale: false\ntags: ["test"]\n---\n\nOld Body\n`;
    const newMd = `---\nlesson_id: test-sync-spec\nkind: guideline\ntitle: "New Title"\nstages: ["script"]\nseverity: caution\ntrust_level: verified\npinned: true\nstale: false\ntags: ["test"]\n---\n\nUpdated Fresh Body\n`;

    const dstPath = path.join(lessonsDir, 'test-sync-spec.md');
    const srcPath = path.join(seedDir, 'test-sync-spec.md');
    fs.writeFileSync(dstPath, oldMd, 'utf8');
    fs.writeFileSync(srcPath, newMd, 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(dstPath, past, past);

    const store = new LessonSkillStore({
      dbPath: path.join(memDir, 'lessons.db'),
      lessonsDir,
      seedDir,
    });
    const rec = store.getLesson('test-sync-spec');
    store.close();

    assert.ok(rec, 'expected synced lesson record');
    assert.equal(rec.title, 'New Title');
    assert.ok(rec.body.includes('Updated Fresh Body'), `expected refreshed body, got: ${rec.body}`);
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Windows SQLite WAL handle may linger briefly after close()
    }
  }
});


