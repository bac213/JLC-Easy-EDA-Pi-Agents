import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCustomDevice,
  expandCustomFootprintPads,
  inspectLibraryItem,
  MM_TO_MIL,
  planFunctionalSymbolLayout,
  readCustomLibraryManifestSync,
  validateEvidenceRequirement,
  validateFootprintManufacturing,
  validatePinPadMapping,
} from '../dist/tools/edaLibraryBuildService.js';
import {
  completeModuleLibraryBuild,
  inspectModuleLibraryStatus,
  readModuleArtifactSummary,
  validateCircuitDesign,
} from '../dist/tools/workflowService.js';
import { canonicalizeRole, ROLE_PROFILES } from '../dist/runtime/agentIdentity.js';
import { parseCircuitYaml } from '@eda-pi/protocol';

const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createMockBridge(options = {}) {
  const calls = [];
  const evalCalls = [];
  const projectLib = options.projectLib ?? 'lib-project-001';
  const systemLib = options.systemLib ?? 'lib-system-001';
  const personalLib = options.personalLib ?? 'lib-personal-001';
  const existingDevices = options.existingDevices ? [...options.existingDevices] : [];
  let seq = 1;

  const defaultFpGeom = (padCount = 4) => ({
    uuid: 'fp-mock',
    bodyBBox: { minX: -200, minY: -200, maxX: 200, maxY: 200 },
    fullBBox: { minX: -200, minY: -200, maxX: 200, maxY: 200 },
    pads: Array.from({ length: padCount }, (_, idx) => {
      const xMil = (-1.5 + idx) * 2.54 * MM_TO_MIL;
      const dMil = 1.6 * MM_TO_MIL;
      const holeMil = 1.0 * MM_TO_MIL;
      return {
        padId: `pad-${idx + 1}`,
        padNumber: String(idx + 1),
        shape: idx === 0 ? 'RECT' : 'ELLIPSE',
        type: 'NORMAL',
        plated: true,
        holeType: 'ROUND',
        x: xMil,
        y: 0,
        rotation: 0,
        width: dMil,
        height: dMil,
        layerIds: [1, 2, 12],
        holeDiameter: holeMil,
        bbox: {
          minX: xMil - dMil / 2,
          maxX: xMil + dMil / 2,
          minY: -dMil / 2,
          maxY: dMil / 2,
        },
      };
    }),
  });

  const bridge = {
    calls,
    evalCalls,
    async callEda(methodPath, args = []) {
      calls.push({ methodPath, args });
      if (methodPath === 'lib_LibrariesList.getProjectLibraryUuid') return projectLib;
      if (methodPath === 'lib_LibrariesList.getSystemLibraryUuid') return systemLib;
      if (methodPath === 'lib_LibrariesList.getPersonalLibraryUuid') return personalLib;
      if (methodPath === 'lib_Device.search') return existingDevices;
      if (methodPath === 'lib_Footprint.get') return { uuid: args[0], name: 'QFN-16-EP_4x4' };
      if (methodPath === 'lib_Footprint.create') return `fp-new-${seq++}`;
      if (methodPath === 'lib_Footprint.openInEditor') return `tab-fp-${args[0]}`;
      if (methodPath === 'lib_Footprint.generateFootprintByWizard') {
        return options.wizardReturn ?? true;
      }
      if (methodPath === 'lib_Footprint.getGeometry') {
        if (options.fpGeomOverride) return options.fpGeomOverride(args[0], args[1]);
        return defaultFpGeom(options.padCount ?? 4);
      }
      if (methodPath === 'lib_Footprint.delete') return true;
      if (methodPath === 'lib_Symbol.create') return `sym-new-${seq++}`;
      if (methodPath === 'lib_Symbol.openInEditor') return `tab-sym-${args[0]}`;
      if (methodPath === 'lib_Symbol.getGeometry') {
        if (options.symGeomOverride) return options.symGeomOverride(args[0], args[1]);
        return {
          uuid: args[0],
          bodyBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 },
          fullBBox: { minX: -60, minY: -50, maxX: 60, maxY: 50 },
          pins: Array.from({ length: options.padCount ?? 4 }, (_, idx) => ({
            pinId: `pin-${idx + 1}`,
            pinNumber: String(idx + 1),
            pinName: `P${idx + 1}`,
            x: -60,
            y: 20 - idx * 10,
            rotation: 180,
            side: 'left',
            length: 20,
            direction: 'IN',
          })),
        };
      }
      if (methodPath === 'lib_Symbol.getDocumentSource') {
        if (options.symDocSourceOverride) return options.symDocSourceOverride(args[0], args[1]);
        return '{"type":"DOCHEAD"}|\n{"type":"PART"}|';
      }
      if (methodPath === 'lib_Symbol.delete') return true;
      if (methodPath === 'lib_Device.create') {
        const uuid = `dev-new-${seq++}`;
        const assoc = args[3] && typeof args[3] === 'object' ? args[3] : {};
        existingDevices.push({
          uuid,
          name: args[1],
          libraryUuid: options.concreteProjectUuid ?? args[0],
          symbolUuid: assoc.symbol?.uuid,
          footprintUuid: assoc.footprint?.uuid,
        });
        return uuid;
      }
      if (methodPath === 'dmt_Project.getCurrentProjectInfo') {
        return { uuid: options.concreteProjectUuid ?? 'proj-concrete-uuid-001', friendlyName: 'MockProj' };
      }
      if (methodPath === 'lib_Device.get') {
        throw new Error('v4.1 project lib_Device.get throws');
      }
      if (methodPath === 'lib_Device.copy') return `dev-personal-${seq++}`;
      if (methodPath === 'lib_Device.delete') return true;
      if (methodPath === 'lib_Symbol.getRenderImage' || methodPath === 'lib_Footprint.getRenderImage') {
        return { __edaBlob: true, mimeType: 'image/png', size: 68, base64: PNG_1X1_B64 };
      }
      if (
        methodPath === 'dmt_EditorControl.activateDocument' ||
        methodPath === 'dmt_EditorControl.waitForDocumentReady' ||
        methodPath === 'dmt_EditorControl.closeDocument' ||
        methodPath === 'pcb_Document.save' ||
        methodPath === 'sch_Document.save'
      ) {
        return true;
      }
      throw new Error(`Unexpected mock callEda: ${methodPath}`);
    },
    async evalScript(code, args = {}) {
      evalCalls.push({ code, args });
      if (code.includes('getSplitScreenTree')) {
        return { activeTabId: 'tab-original-sch-page-1' };
      }
      return { ok: true };
    },
  };
  return bridge;
}

test('planFunctionalSymbolLayout snaps all pins and body strictly to 10-mil grid with outward orientation', () => {
  const plan = planFunctionalSymbolLayout({
    name: 'TPS61023',
    pins: [
      { number: '1', name: 'VIN', electrical_type: 'Power' },
      { number: '2', name: 'EN', electrical_type: 'IN', group: 'ctrl' },
      { number: '3', name: 'FB', electrical_type: 'IN', group: 'sense' },
      { number: '4', name: 'SW', electrical_type: 'OUT' },
      { number: '5', name: 'VOUT', electrical_type: 'OUT' },
      { number: '6', name: 'GND', electrical_type: 'Ground' },
    ],
  });

  // Grid alignment check
  assert.equal(Math.abs(plan.bodyBBox.minX % 10), 0);
  assert.equal(Math.abs(plan.bodyBBox.maxX % 10), 0);
  assert.equal(Math.abs(plan.bodyBBox.minY % 10), 0);
  assert.equal(Math.abs(plan.bodyBBox.maxY % 10), 0);
  assert.equal(plan.rect.topLeftX, plan.bodyBBox.minX);
  assert.equal(plan.rect.topLeftY, plan.bodyBBox.maxY);

  const byNum = new Map(plan.pins.map((p) => [p.number, p]));
  assert.equal(byNum.get('1').side, 'top');
  assert.equal(byNum.get('1').createRotation, 90);
  assert.equal(byNum.get('1').outwardRotation, 90);
  assert.equal(byNum.get('6').side, 'bottom');
  assert.equal(byNum.get('6').createRotation, 270);
  assert.equal(byNum.get('6').outwardRotation, 270);
  assert.equal(byNum.get('2').side, 'left');
  assert.equal(byNum.get('2').createRotation, 180);
  assert.equal(byNum.get('4').side, 'right');
  assert.equal(byNum.get('4').createRotation, 0);

  // Group gap between EN (ctrl) and FB (sense): spacing 10 + gap 10 = 20
  assert.equal(Math.abs(byNum.get('2').y - byNum.get('3').y), 20);

  for (const pin of plan.pins) {
    assert.equal(Math.abs(pin.x % 10), 0, `Pin ${pin.number} X not on 10-grid: ${pin.x}`);
    assert.equal(Math.abs(pin.y % 10), 0, `Pin ${pin.number} Y not on 10-grid: ${pin.y}`);
  }
});

test('validateEvidenceRequirement enforces Class A Datasheet & Class B module policies', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-lib-ev-'));
  try {
    const dsPath = path.join(tmpDir, '.eda-agent', 'datasheets', 'TPS61023.pdf');
    await fs.mkdir(path.dirname(dsPath), { recursive: true });
    await fs.writeFile(dsPath, '%PDF-1.4\n', 'utf8');

    const baseInput = {
      device_name: 'TPS61023',
      symbol: { pins: [{ number: '1', name: 'VIN' }] },
      footprint: { mode: 'reuse', footprint_uuid: 'fp-1' },
      evidence: { category: 'ic' },
    };

    // Missing datasheet -> hard error
    const rMissing = validateEvidenceRequirement(baseInput, tmpDir);
    assert.ok(rMissing.issues.some((i) => i.code === 'datasheet_required'));

    // Class A Tier 1 with valid datasheet & pinout page -> passes, no human review required
    const rTier1 = validateEvidenceRequirement(
      {
        ...baseInput,
        evidence: {
          category: 'ic',
          datasheet_path: '.eda-agent/datasheets/TPS61023.pdf',
          pinout_page: 4,
        },
      },
      tmpDir,
    );
    assert.equal(rTier1.issues.filter((i) => i.severity === 'error').length, 0);
    assert.equal(rTier1.requiresHumanReview, false);

    // Class A Tier 2 without land_pattern_page -> hard error
    const rTier2NoLand = validateEvidenceRequirement(
      {
        ...baseInput,
        footprint: { mode: 'wizard', wizard_params: { type: 'QFN' } },
        evidence: {
          category: 'ic',
          datasheet_path: '.eda-agent/datasheets/TPS61023.pdf',
          pinout_page: 4,
        },
      },
      tmpDir,
    );
    assert.ok(rTier2NoLand.issues.some((i) => i.code === 'land_pattern_page_required'));

    // Class B Taobao module with source_note -> passes, requires human review
    const rModule = validateEvidenceRequirement(
      {
        ...baseInput,
        footprint: { mode: 'custom', custom: {} },
        evidence: {
          category: 'module',
          source_note: '0.96寸 SSD1306 OLED I2C 4Pin 2.54mm 排针 27x27mm（Gemini Grounding 富摘要）',
        },
      },
      tmpDir,
    );
    assert.equal(rModule.issues.filter((i) => i.severity === 'error').length, 0);
    assert.equal(rModule.requiresHumanReview, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('validateFootprintManufacturing blocks pad overlap, <0.127mm clearance, and thin annular rings', () => {
  // Clean 4-pin 2.54mm OLED header + 4x M2 NPTH mounting holes
  const clean = expandCustomFootprintPads({
    header_array: { count: 4, pitch_mm: 2.54, pad_diameter_mm: 1.7, drill_mm: 1.0 },
    mounting_holes: [
      { x_mm: -11, y_mm: -11, drill_mm: 2.2, plated: false },
      { x_mm: 11, y_mm: -11, drill_mm: 2.2, plated: false },
      { x_mm: -11, y_mm: 11, drill_mm: 2.2, plated: false },
      { x_mm: 11, y_mm: 11, drill_mm: 2.2, plated: false },
    ],
  });
  const cleanReport = validateFootprintManufacturing(clean.normalized);
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.electrical_pad_count, 4);
  assert.equal(cleanReport.mechanical_hole_count, 4);
  assert.ok(cleanReport.min_clearance_mm >= 0.8);

  // Tight SMD pads (gap = 0.08mm < 0.127mm)
  const tight = expandCustomFootprintPads({
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x_mm: -0.29, y_mm: 0, width_mm: 0.5, height_mm: 0.8 },
      { number: '2', type: 'smd', shape: 'rect', x_mm: 0.29, y_mm: 0, width_mm: 0.5, height_mm: 0.8 },
    ],
  });
  const tightReport = validateFootprintManufacturing(tight.normalized);
  assert.equal(tightReport.ok, false);
  assert.ok(tightReport.errors.some((e) => e.code === 'pad_clearance_violation'));

  // Overlapping pads
  const overlap = expandCustomFootprintPads({
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x_mm: 0, y_mm: 0, width_mm: 1.0, height_mm: 1.0 },
      { number: '2', type: 'smd', shape: 'rect', x_mm: 0.5, y_mm: 0, width_mm: 1.0, height_mm: 1.0 },
    ],
  });
  const overlapReport = validateFootprintManufacturing(overlap.normalized);
  assert.equal(overlapReport.ok, false);
  assert.ok(overlapReport.errors.some((e) => e.code === 'pad_overlap'));

  // Thin PTH annular ring (outer=1.1, drill=1.0 -> ring=0.05 < 0.127mm)
  const thinRing = expandCustomFootprintPads({
    pads: [
      { number: '1', type: 'pth', shape: 'round', x_mm: 0, y_mm: 0, width_mm: 1.1, height_mm: 1.1, hole_diameter_mm: 1.0 },
    ],
  });
  const ringReport = validateFootprintManufacturing(thinRing.normalized);
  assert.equal(ringReport.ok, false);
  assert.ok(ringReport.errors.some((e) => e.code === 'annular_ring_violation'));
});

test('validatePinPadMapping enforces 1:1 pin-to-pad consistency while respecting NC and NPTH holes', () => {
  const { normalized } = expandCustomFootprintPads({
    header_array: { count: 4, pitch_mm: 2.54 },
    mounting_holes: [{ x_mm: 10, y_mm: 10, drill_mm: 2.2, plated: false }],
  });

  const okIssues = validatePinPadMapping(
    [
      { pinNumber: '1', pinName: 'GND' },
      { pinNumber: '2', pinName: 'VCC' },
      { pinNumber: '3', pinName: 'SCL' },
      { pinNumber: '4', pinName: 'SDA' },
      { pinNumber: '5', pinName: 'NC', nc: true },
    ],
    normalized,
  );
  assert.equal(okIssues.filter((i) => i.severity === 'error').length, 0);

  const missingIssues = validatePinPadMapping(
    [
      { pinNumber: '1', pinName: 'GND' },
      { pinNumber: '5', pinName: 'RST' },
    ],
    normalized,
  );
  assert.ok(missingIssues.some((i) => i.code === 'symbol_pin_missing_in_footprint'));
});

test('buildCustomDevice (Tier 1/2/3), rollback, manifest, and completeModuleLibraryBuild workflow gate', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-lib-e2e-'));
  try {
    const dsRel = '.eda-agent/datasheets/DEMO_IC.pdf';
    const dsAbs = path.join(tmpDir, dsRel);
    await fs.mkdir(path.dirname(dsAbs), { recursive: true });
    await fs.writeFile(dsAbs, '%PDF-1.4\n', 'utf8');

    // 1. Tier 1 reuse + tab restore + render PNG + manifest + idempotency
    const bridge1 = createMockBridge({ padCount: 4 });
    const res1 = await buildCustomDevice(bridge1, tmpDir, {
      device_name: 'DEMO_IC_T1',
      mpn: 'DEMO-IC-1',
      designator_prefix: 'U',
      task_id: 'T1-demo',
      ref: 'U1',
      evidence: { category: 'ic', datasheet_path: dsRel, pinout_page: 3 },
      symbol: {
        pins: [
          { number: '1', name: 'VCC', electrical_type: 'Power' },
          { number: '2', name: 'IN', electrical_type: 'IN' },
          { number: '3', name: 'OUT', electrical_type: 'OUT' },
          { number: '4', name: 'GND', electrical_type: 'Ground' },
        ],
      },
      footprint: {
        mode: 'reuse',
        footprint_uuid: 'sys-fp-qfn',
        footprint_library_uuid: 'lib-system-001',
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.tier, 1);
    assert.equal(res1.library_uuid, 'lib-project-001');
    assert.equal(res1.footprint_library_uuid, 'lib-system-001');
    assert.equal(res1.requires_human_review, false);
    assert.ok(res1.render_symbol_path && (await fs.stat(res1.render_symbol_path)).size > 0);
    assert.ok(res1.render_footprint_path && (await fs.stat(res1.render_footprint_path)).size > 0);
    // Verify EasyEDA Pro v4.1 singular { symbol, footprint } association with concrete project UUID
    const createCall1 = bridge1.calls.find((c) => c.methodPath === 'lib_Device.create');
    assert.ok(createCall1);
    assert.equal(createCall1.args[3]?.symbol?.uuid, res1.symbol_uuid);
    assert.equal(createCall1.args[3]?.symbol?.libraryUuid, 'proj-concrete-uuid-001');
    assert.equal(createCall1.args[3]?.footprint?.uuid, 'sys-fp-qfn');
    assert.equal(createCall1.args[3]?.footprint?.libraryUuid, 'lib-system-001');
    // Verify inspectLibraryItem falls back to lib_Device.search when lib_Device.get throws on project library
    const insp1 = await inspectLibraryItem(bridge1, {
      kind: 'device',
      uuid: res1.device_uuid,
      library_uuid: 'project',
    });
    assert.equal(insp1.ok, true);
    assert.equal(insp1.symbol_geometry?.pins?.length, 4);
    // Verify original tab was restored in finally
    assert.ok(
      bridge1.calls.some(
        (c) => c.methodPath === 'dmt_EditorControl.activateDocument' && c.args[0] === 'tab-original-sch-page-1',
      ),
    );

    // Idempotent second call reuses existing without re-creating
    const res1Dup = await buildCustomDevice(bridge1, tmpDir, {
      device_name: 'DEMO_IC_T1',
      evidence: { category: 'ic', datasheet_path: dsRel, pinout_page: 3 },
      symbol: { pins: [{ number: '1', name: 'VCC' }] },
      footprint: { mode: 'reuse', footprint_uuid: 'sys-fp-qfn' },
    });
    assert.equal(res1Dup.ok, true);
    assert.equal(res1Dup.reused_existing, true);
    assert.equal(res1Dup.device_uuid, res1.device_uuid);

    // 2. Tier 3 OLED module + also_copy_to_personal
    const bridge3 = createMockBridge({ padCount: 4 });
    const res3 = await buildCustomDevice(bridge3, tmpDir, {
      device_name: 'OLED_096_I2C_4P',
      designator_prefix: 'M',
      task_id: 'T1-demo',
      ref: 'M1',
      also_copy_to_personal: true,
      evidence: {
        category: 'module',
        source_note: '0.96寸 OLED I2C 4Pin 2.54mm (GND/VCC/SCL/SDA), 27.3x27.8mm',
      },
      symbol: {
        pins: [
          { number: '1', name: 'GND', electrical_type: 'Ground' },
          { number: '2', name: 'VCC', electrical_type: 'Power' },
          { number: '3', name: 'SCL', electrical_type: 'IN' },
          { number: '4', name: 'SDA', electrical_type: 'BI' },
        ],
      },
      footprint: {
        mode: 'custom',
        custom: {
          header_array: { count: 4, pitch_mm: 2.54, pad_diameter_mm: 1.7, drill_mm: 1.0 },
          silkscreen_outline: { width_mm: 27.3, height_mm: 27.8, center_y_mm: -12 },
          allow_offcenter_origin: true,
        },
      },
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.tier, 3);
    assert.equal(res3.requires_human_review, true);
    assert.ok(res3.personal_device_uuid);

    // 3. Rollback on post-wizard manufacturing violation
    const bridgeBad = createMockBridge({
      fpGeomOverride: () => ({
        uuid: 'fp-bad',
        pads: [
          {
            padId: 'p1',
            padNumber: '1',
            shape: 'RECT',
            type: 'NORMAL',
            plated: true,
            x: 0,
            y: 0,
            rotation: 0,
            width: 40,
            height: 40,
            layerIds: [1],
            bbox: { minX: -20, maxX: 20, minY: -20, maxY: 20 },
          },
          {
            padId: 'p2',
            padNumber: '2',
            shape: 'RECT',
            type: 'NORMAL',
            plated: true,
            x: 10,
            y: 0,
            rotation: 0,
            width: 40,
            height: 40,
            layerIds: [1],
            bbox: { minX: -10, maxX: 30, minY: -20, maxY: 20 },
          },
        ],
      }),
    });
    const resBad = await buildCustomDevice(bridgeBad, tmpDir, {
      device_name: 'BAD_WIZ_IC',
      evidence: { category: 'ic', datasheet_path: dsRel, pinout_page: 2, land_pattern_page: 18 },
      symbol: {
        pins: [
          { number: '1', name: 'A' },
          { number: '2', name: 'B' },
        ],
      },
      footprint: { mode: 'wizard', wizard_params: { type: 'DFN-4', bodyLength: 2, bodyWidth: 2 } },
    });
    assert.equal(resBad.ok, false);
    assert.ok(bridgeBad.calls.some((c) => c.methodPath === 'lib_Footprint.delete'));

    // 4. Workflow contract: needs_build -> completeModuleLibraryBuild -> custom_built
    const modDir = path.join(tmpDir, '.eda-agent', 'modules', 'T1-demo');
    await fs.mkdir(modDir, { recursive: true });
    const yamlText = [
      'task_id: T1-demo',
      'module: Demo Custom Module',
      'ports:',
      '  - name: VDD_3V3',
      '    dir: power',
      '  - name: GND',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: DEMO-IC-1',
      '    pkg: QFN-16',
      '    library_status: needs_build',
      '    custom_device_spec:',
      '      category: ic',
      '      mpn: DEMO-IC-1',
      `      datasheet_path: ${dsRel}`,
      '      pinout_page: 3',
      '    pins:',
      '      "1": VCC',
      '      "2": IN',
      '      "3": OUT',
      '      "4": GND',
      '  - ref: M1',
      '    part: OLED_096_I2C_4P',
      '    pkg: MODULE-4P',
      '    library_status: needs_build',
      '    custom_device_spec:',
      '      category: module',
      '      source_note: 0.96 OLED I2C',
      '    pins:',
      '      "1": GND',
      '      "2": VCC',
      '      "3": SCL',
      '      "4": SDA',
      'nets:',
      '  VDD_3V3: ["U1.1", "M1.2"]',
      '  GND: ["U1.4", "M1.1"]',
      '  SIG_A: ["U1.2", "M1.3"]',
      '  SIG_B: ["U1.3", "M1.4"]',
      '',
    ].join('\n');
    await fs.writeFile(path.join(modDir, 'circuit.yaml'), yamlText, 'utf8');

    const parsedBefore = parseCircuitYaml(yamlText);
    const valBefore = validateCircuitDesign(parsedBefore);
    assert.equal(valBefore.errors.length, 0);
    // Must not warn about missing LCSC for needs_build components
    assert.ok(!valBefore.warnings.some((w) => w.includes('lcsc')));

    const modSummaryBefore = await readModuleArtifactSummary(tmpDir, 'T1-demo');
    assert.deepEqual(modSummaryBefore.needs_build_refs, ['U1', 'M1']);

    // Fabricated UUID MUST be rejected against manifest.json!
    const fakePatch = await completeModuleLibraryBuild(tmpDir, {
      task_id: 'T1-demo',
      built_devices: [{ ref: 'U1', device_uuid: 'fake-uuid-999', library_uuid: 'lib-project-001' }],
    });
    assert.equal(fakePatch.ok, false);
    assert.match(fakePatch.error ?? '', /manifest\.json/);

    // Real manifest UUIDs succeed and mark all_ready=true
    const realPatch = await completeModuleLibraryBuild(tmpDir, {
      task_id: 'T1-demo',
      built_devices: [
        { ref: 'U1', device_uuid: res1.device_uuid, library_uuid: res1.library_uuid },
        { ref: 'M1', device_uuid: res3.device_uuid, library_uuid: res3.library_uuid, human_confirmed: true },
      ],
    });
    assert.equal(realPatch.ok, true);
    assert.equal(realPatch.all_ready, true);
    assert.deepEqual(realPatch.patched_refs, ['U1', 'M1']);
    assert.deepEqual(realPatch.remaining_needs_build, []);

    const statusAfter = await inspectModuleLibraryStatus(tmpDir, 'T1-demo');
    assert.equal(statusAfter.ready, true);
    assert.equal(statusAfter.custom_built.length, 2);

    const manifest = readCustomLibraryManifestSync(tmpDir);
    assert.equal(manifest.entries.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('agentIdentity registers S2.5 library role with strict RBAC separation', () => {
  assert.equal(canonicalizeRole('library'), 'library');
  assert.equal(canonicalizeRole('LIBRARY'), 'library');
  const profile = ROLE_PROFILES.library;
  assert.equal(profile.stage, 'S2.5');
  assert.ok(profile.allowedCapabilities.includes('eda.lib.build'));
  assert.ok(profile.allowedCapabilities.includes('eda.lib.search'));
  assert.ok(profile.forbiddenCapabilities.includes('eda.sch.place'));
  assert.ok(profile.forbiddenCapabilities.includes('pcb.layout.edit'));
});

test('buildCustomDevice blocks blank-shell symbol on post-save getGeometry=null and rolls back with concrete project UUID', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-lib-blank-sym-'));
  try {
    // 1. Both getGeometry=null and .esym has 0 PIN records -> MUST fail, rollback symbol+footprint, and NEVER call lib_Device.create
    const bridgeBlank = createMockBridge({
      padCount: 2,
      symGeomOverride: () => null,
      symDocSourceOverride: () => '{"type":"DOCHEAD"}|\n{"type":"META"}|\n{"type":"PART","id":"p1"}|{"title":"FERRITE_ROD_ANT_SYM.1"}',
    });
    const resBlank = await buildCustomDevice(bridgeBlank, tmpDir, {
      device_name: 'FERRITE_ROD_BLANK_TEST',
      designator_prefix: 'L',
      evidence: { category: 'other', source_note: 'Fair-Rite 4077312911', human_confirmed: true },
      symbol: {
        name: 'FERRITE_ROD_ANT_SYM',
        pins: [
          { number: '1', name: 'A', side: 'left', electrical_type: 'Passive' },
          { number: '2', name: 'B', side: 'right', electrical_type: 'Passive' },
        ],
      },
      footprint: {
        mode: 'custom',
        custom: {
          pads: [
            { number: '1', type: 'pth', shape: 'rect', x_mm: -20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
            { number: '2', type: 'pth', shape: 'round', x_mm: 20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
          ],
        },
      },
    });
    assert.equal(resBlank.ok, false);
    assert.ok(resBlank.validation_errors?.some((e) => e.code === 'symbol_empty_after_save'));
    assert.equal(bridgeBlank.calls.some((c) => c.methodPath === 'lib_Device.create'), false);
    assert.ok(
      bridgeBlank.calls.some(
        (c) => c.methodPath === 'lib_Symbol.delete' && c.args[1] === 'proj-concrete-uuid-001',
      ),
    );
    assert.ok(
      bridgeBlank.calls.some(
        (c) => c.methodPath === 'lib_Footprint.delete' && c.args[1] === 'proj-concrete-uuid-001',
      ),
    );

    // Verify symbol & footprint evalScripts enforce settle + primitiveId + getAllPrimitiveId read-back
    const symEval = bridgeBlank.evalCalls.find((e) => e.code.includes('lib_Symbol.openInEditor'));
    assert.ok(symEval, 'expected symbol evalScript call');
    assert.ok(symEval.code.includes('settleScheduleMs'));
    assert.ok(symEval.code.includes('getState_PrimitiveId'));
    assert.ok(symEval.code.includes('sch_PrimitivePin.getAllPrimitiveId'));
    const fpEval = bridgeBlank.evalCalls.find((e) => e.code.includes('lib_Footprint.openInEditor'));
    assert.ok(fpEval, 'expected footprint evalScript call');
    assert.ok(fpEval.code.includes('settleScheduleMs'));
    assert.ok(fpEval.code.includes('pcb_PrimitivePad.getAllPrimitiveId'));

    // 2. If getGeometry is null on first round but succeeds after retry -> passes cleanly
    let geomTries = 0;
    const bridgeDelayed = createMockBridge({
      padCount: 2,
      symGeomOverride: (symUuid) => {
        geomTries++;
        if (geomTries <= 2) return null; // first fetch (projectLibUuid + 'project') returns null; retry succeeds
        return {
          uuid: symUuid,
          pins: [
            { pinNumber: '1', pinName: 'A' },
            { pinNumber: '2', pinName: 'B' },
          ],
        };
      },
    });
    const resDelayed = await buildCustomDevice(bridgeDelayed, tmpDir, {
      device_name: 'FERRITE_ROD_RETRY_OK',
      designator_prefix: 'L',
      evidence: { category: 'other', source_note: 'Fair-Rite 4077312911', human_confirmed: true },
      symbol: {
        pins: [
          { number: '1', name: 'A', side: 'left', electrical_type: 'Passive' },
          { number: '2', name: 'B', side: 'right', electrical_type: 'Passive' },
        ],
      },
      footprint: {
        mode: 'custom',
        custom: {
          pads: [
            { number: '1', type: 'pth', shape: 'rect', x_mm: -20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
            { number: '2', type: 'pth', shape: 'round', x_mm: 20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
          ],
        },
      },
    });
    assert.equal(resDelayed.ok, true);
    assert.ok(geomTries >= 3);

    // 3. If getGeometry returns null but .esym document source actually contains all expected PIN entries -> succeeds with warning
    const bridgeDocFallback = createMockBridge({
      padCount: 2,
      symGeomOverride: () => null,
      symDocSourceOverride: () =>
        '{"type":"DOCHEAD"}|\n{"type":"PIN","id":"p1"}|\n{"type":"PIN","id":"p2"}|',
    });
    const resFallback = await buildCustomDevice(bridgeDocFallback, tmpDir, {
      device_name: 'FERRITE_ROD_DOC_FALLBACK',
      designator_prefix: 'L',
      evidence: { category: 'other', source_note: 'Fair-Rite 4077312911', human_confirmed: true },
      symbol: {
        pins: [
          { number: '1', name: 'A', side: 'left', electrical_type: 'Passive' },
          { number: '2', name: 'B', side: 'right', electrical_type: 'Passive' },
        ],
      },
      footprint: {
        mode: 'custom',
        custom: {
          pads: [
            { number: '1', type: 'pth', shape: 'rect', x_mm: -20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
            { number: '2', type: 'pth', shape: 'round', x_mm: 20.6, y_mm: 0, width_mm: 1.6, height_mm: 1.6, hole_diameter_mm: 0.8 },
          ],
        },
      },
    });
    assert.equal(resFallback.ok, true);
    assert.ok(resFallback.warnings?.some((w) => w.includes('2 条 PIN 记录')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
