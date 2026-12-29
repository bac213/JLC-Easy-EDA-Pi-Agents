import { describe, test, expect } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCircuitYaml } from '@eda-pi/protocol';
import {
  ensureOrCreateSchematicPage,
  getSchematicPageSummary,
  renameSchematicPageVerified,
} from '../dist/tools/edaInspectService.js';
import { editSchematicPrimitives } from '../dist/tools/edaSchematicWriteService.js';
import { syncModuleBlueprint } from '../dist/tools/workflowService.js';

function makeDenseSocBridge() {
  const wires = [];
  // 455 distant wires across A..AB rows (indices 0..454 — far past old limit=300!)
  for (let i = 0; i < 455; i++) {
    const x = 200 + (i % 20) * 50;
    const y = 2000 + Math.floor(i / 20) * 20;
    wires.push({
      primitiveId: `w_dist_${i}`,
      net: i % 3 === 0 ? `DDR0_DQ${i}` : '',
      line: [x, y, x + 30, y],
    });
  }
  // Wire #456 (index 455) & #457 (index 456): unnamed power trunk at AC row connecting U1.AC10 & U1.AC24 to AVDD_1V8_S3 flag!
  wires.push({
    primitiveId: 'w_ac_trunk_vert',
    net: '',
    line: [1845, 1220, 1845, 1440],
  });
  wires.push({
    primitiveId: 'w_ac10_stub',
    net: '',
    line: [1845, 1360, 1855, 1360],
  });
  wires.push({
    primitiveId: 'w_ac24_stub',
    net: '',
    line: [1845, 1220, 1855, 1220],
  });

  const comps = [
    {
      primitiveId: 'sheet_a0',
      componentType: 'sheet',
      x: 0,
      y: 0,
      otherProperty: { Size: 'A0', Width: 4675, Height: 3305 },
    },
    // Multi-part U1: sub-symbol A (far left) & sub-symbol AC (x=1880, y=1300)
    {
      primitiveId: 'p_u1_a',
      componentType: 'part',
      designator: 'U1',
      subPartName: 'U1.A',
      x: 300,
      y: 2400,
      rotation: 0,
      otherProperty: { Value: 'RK3399' },
    },
    {
      primitiveId: 'p_u1_ac',
      componentType: 'part',
      designator: 'U1',
      subPartName: 'U1.AC',
      x: 1880,
      y: 1300,
      rotation: 0,
      otherProperty: { Value: 'RK3399' },
    },
    // Power flag sitting on top of the vertical trunk at (1845, 1440)
    {
      primitiveId: 'f_avdd_ac',
      componentType: 'netflag',
      net: 'AVDD_1V8_S3',
      x: 1845,
      y: 1440,
      rotation: 0,
    },
    // Distant unrelated flag
    {
      primitiveId: 'f_vcc_ddr_far',
      componentType: 'netflag',
      net: 'VCC_DDR',
      x: 400,
      y: 2200,
      rotation: 0,
    },
  ];

  return {
    async callEda(method, args = []) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg_soc', documentType: 1 };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg_soc', name: 'P7_RK3399_SoC', parentSchematicName: 'Schematic1' };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveWire.getAll') return wires;
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'p_u1_a') {
          return [{ pinNumber: 'A1', pinName: 'GND', x: 290, y: 2400, rotation: 180 }];
        }
        if (args[0] === 'p_u1_ac') {
          return [
            { pinNumber: 'AC10', pinName: 'MIPI_TX1/RX1_AVDD_1V8', x: 1855, y: 1360, rotation: 180 },
            { pinNumber: 'AC24', pinName: 'ADC_AVDD', x: 1855, y: 1220, rotation: 180 },
          ];
        }
        return [];
      }
      return [];
    },
  };
}

describe('v27 RK3399 audit leftovers: spatial wire summary, page rename resilience & BOM-locked blueprint sync', () => {
  test('1. getSchematicPageSummary(near_pin="U1.AC10") resolves multi-part IC pin and returns unnamed trunk wires past index 300', async () => {
    const bridge = makeDenseSocBridge();
    const res = await getSchematicPageSummary(bridge, {
      near_pin: 'U1.AC10',
      near_radius: 90,
    });

    expect(res.ok).toBe(true);
    expect(res.resolved_pins).toEqual([
      {
        ref: 'U1',
        pin: 'AC10',
        name: 'MIPI_TX1/RX1_AVDD_1V8',
        x: 1855,
        y: 1360,
        primitiveId: 'p_u1_ac',
      },
    ]);
    expect(res.region).toEqual({ minX: 1765, minY: 1270, maxX: 1945, maxY: 1450 });
    const wireIds = (res.wires ?? []).map((w) => w.primitiveId).sort();
    expect(wireIds).toEqual(['w_ac10_stub', 'w_ac_trunk_vert']);
    expect(res.counts.wires).toBe(458);
    expect(res.counts.wires_matched).toBe(2);
    expect(res.counts.wires_returned).toBe(2);
    // Nearby power flag included with coords & primitiveId automatically
    expect(res.netflags.map((f) => f.net)).toEqual(['AVDD_1V8_S3']);
    expect(res.netflags[0].instances[0].primitiveId).toBe('f_avdd_ac');
  });

  test('2. getSchematicPageSummary(region) filters cleanly AND unfiltered include_wires=true returns all 458 wires without 300-cap truncation', async () => {
    const bridge = makeDenseSocBridge();
    const regRes = await getSchematicPageSummary(bridge, {
      region: { minX: 1800, minY: 1200, maxX: 1900, maxY: 1500 },
    });
    expect(regRes.ok).toBe(true);
    expect((regRes.wires ?? []).map((w) => w.primitiveId).sort()).toEqual([
      'w_ac10_stub',
      'w_ac24_stub',
      'w_ac_trunk_vert',
    ]);

    const fullRes = await getSchematicPageSummary(bridge, {
      include_wires: true,
      limit: 120,
    });
    expect(fullRes.ok).toBe(true);
    // Must NOT truncate wires to parts limit (120 or 300)!
    expect(fullRes.wires.length).toBe(458);
    expect(fullRes.wires.some((w) => w.primitiveId === 'w_ac_trunk_vert')).toBe(true);
  });

  test('3. getSchematicPageSummary(filter="AVDD_1V8_S3", include_wires=true) traces connected unnamed trunk wires from matching NetFlag', async () => {
    const bridge = makeDenseSocBridge();
    const res = await getSchematicPageSummary(bridge, {
      filter: 'AVDD_1V8_S3',
      include_wires: true,
    });
    expect(res.ok).toBe(true);
    // All 3 connected segments of the AVDD_1V8_S3 trunk (despite wire.net === "") must be returned!
    expect((res.wires ?? []).map((w) => w.primitiveId).sort()).toEqual([
      'w_ac10_stub',
      'w_ac24_stub',
      'w_ac_trunk_vert',
    ]);
    expect(res.counts.wires_matched).toBe(3);
  });

  test('4a. ensureOrCreateSchematicPage renames newly created page BEFORE openDocument (succeeds even when open-tab rename is rejected)', async () => {
    const pages = [
      { uuid: 'pg-1', name: 'P1_Power', parentSchematicUuid: 'sch-1' },
    ];
    const openTabs = new Set(['pg-1']);
    const callOrder = [];

    const bridge = {
      async callEda(method, args = []) {
        callOrder.push(method);
        if (method === 'dmt_Project.waitForReady') return true;
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return pages.map((p) => ({ ...p }));
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { ...pages[0] };
        if (method === 'dmt_Schematic.getSchematicPageInfo') {
          const hit = pages.find((p) => p.uuid === args[0]);
          return hit ? { ...hit } : undefined;
        }
        if (method === 'dmt_Schematic.createSchematicPage') {
          const u = 'pg-12';
          pages.push({ uuid: u, name: 'P1', parentSchematicUuid: 'sch-1' });
          return u;
        }
        if (method === 'dmt_EditorControl.openDocument') {
          openTabs.add(String(args[0]));
          return `tab_${args[0]}`;
        }
        if (method === 'dmt_EditorControl.waitForDocumentReady') return true;
        if (method === 'dmt_Schematic.modifySchematicPageName') {
          const [uuid, name] = args;
          // Simulate EasyEDA rejecting rename whenever target page tab is already open!
          if (openTabs.has(String(uuid))) return false;
          const hit = pages.find((p) => p.uuid === uuid);
          if (hit) hit.name = String(name);
          return true;
        }
        if (method === 'dmt_Schematic.modifySchematicPageTitleBlock') return true;
        if (method === 'sch_PrimitiveComponent.getAll') return [];
        return true;
      },
    };

    const res = await ensureOrCreateSchematicPage(bridge, 'P12_DDR3_Chips');
    expect(res.ok).toBe(true);
    expect(res.action).toBe('created');
    expect(res.pageName).toBe('P12_DDR3_Chips');
    expect(callOrder.indexOf('dmt_Schematic.modifySchematicPageName')).toBeLessThan(
      callOrder.indexOf('dmt_EditorControl.openDocument'),
    );
  });

  test('4b/4c. renameSchematicPageVerified saves & closes open tab on ret=false (then reopens), and NEVER closes tab if save fails', async () => {
    const pages = [{ uuid: 'pg-12', name: 'P1', parentSchematicUuid: 'sch-1' }];
    let tabOpen = true;
    let savedCount = 0;
    let closeCalls = 0;
    let reopenCalls = 0;

    const bridgeCloseOk = {
      async callEda(method, args = []) {
        if (method === 'dmt_Project.waitForReady') return true;
        if (method === 'dmt_Schematic.getSchematicPageInfo') return { ...pages[0] };
        if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
          return tabOpen ? { uuid: 'pg-12', tabId: 'tab-12' } : { uuid: 'pg-other', tabId: 'tab-other' };
        }
        if (method === 'sch_Document.save') {
          savedCount++;
          return true;
        }
        if (method === 'dmt_EditorControl.closeDocument') {
          closeCalls++;
          if (args[0] === 'tab-12') tabOpen = false;
          return true;
        }
        if (method === 'dmt_EditorControl.openDocument') {
          reopenCalls++;
          if (args[0] === 'pg-12') tabOpen = true;
          return 'tab-12';
        }
        if (method === 'dmt_EditorControl.waitForDocumentReady') return true;
        if (method === 'dmt_Schematic.modifySchematicPageName') {
          if (tabOpen) return false;
          pages[0].name = String(args[1]);
          return true;
        }
        return true;
      },
    };

    const resOk = await renameSchematicPageVerified(bridgeCloseOk, 'pg-12', 'P12_DDR3_Chips');
    expect(resOk.ok).toBe(true);
    expect(resOk.actualName).toBe('P12_DDR3_Chips');
    expect(savedCount).toBe(1);
    expect(closeCalls).toBe(1);
    expect(reopenCalls).toBe(1);
    expect(tabOpen).toBe(true);

    // 4c: If sch_Document.save returns false, MUST NOT call closeDocument!
    let unsafeCloseCalls = 0;
    const bridgeSaveFail = {
      async callEda(method) {
        if (method === 'dmt_Project.waitForReady') return true;
        if (method === 'dmt_Schematic.getSchematicPageInfo') return { uuid: 'pg-12', name: 'P1' };
        if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg-12', tabId: 'tab-12' };
        if (method === 'sch_Document.save') return false;
        if (method === 'dmt_EditorControl.closeDocument') {
          unsafeCloseCalls++;
          return true;
        }
        if (method === 'dmt_Schematic.modifySchematicPageName') return false;
        return true;
      },
    };
    const resFail = await renameSchematicPageVerified(bridgeSaveFail, 'pg-12', 'P12_DDR3_Chips');
    expect(resFail.ok).toBe(false);
    expect(unsafeCloseCalls).toBe(0);
  });

  test('5. editSchematicPrimitives(rename_page) resolves page_name when target_page is omitted and new_page_name is provided', async () => {
    const pages = [
      { uuid: 'pg-1', name: 'P1' },
      { uuid: 'pg-2', name: 'P2' },
    ];
    const renamedUuids = [];
    const bridge = {
      async callEda(method, args = []) {
        if (method === 'dmt_Project.waitForReady') return true;
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return pages.map((p) => ({ ...p }));
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { ...pages[0] };
        if (method === 'dmt_Schematic.getSchematicPageInfo') {
          const hit = pages.find((p) => p.uuid === args[0]);
          return hit ? { ...hit } : undefined;
        }
        if (method === 'dmt_Schematic.modifySchematicPageName') {
          renamedUuids.push(args[0]);
          const hit = pages.find((p) => p.uuid === args[0]);
          if (hit) hit.name = String(args[1]);
          return true;
        }
        return true;
      },
    };

    const res = await editSchematicPrimitives(bridge, {
      action: 'rename_page',
      page_name: 'P2',
      new_page_name: 'P13_SoC_MMC',
    });
    expect(res.ok).toBe(true);
    expect(res.page_uuid).toBe('pg-2');
    expect(res.old_name).toBe('P2');
    expect(res.new_name).toBe('P13_SoC_MMC');
    expect(renamedUuids).toEqual(['pg-2']);
    expect(pages[0].name).toBe('P1');
    expect(pages[1].name).toBe('P13_SoC_MMC');
  });

  test('6 & 7. syncModuleBlueprint applies incremental patch for audit while hard-blocking any BOM mutation', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-v27-blueprint-sync-'));
    try {
      const modDir = path.join(tmp, '.eda-agent', 'modules', 'T7-soc-rk3399');
      await fs.mkdir(modDir, { recursive: true });
      const initialYaml = [
        'task_id: T7-soc-rk3399',
        'module: RK3399 SoC',
        'ports:',
        '  - name: RESET_L',
        '    dir: in',
        '    spec: nPOR reset',
        '  - name: TYPEC0_CC1',
        '    dir: inout',
        '    spec: unused CC1',
        '  - name: VCC_1V8_S3',
        '    dir: power',
        '    spec: 1.8V S3 rail',
        '  - name: AVDD_1V8_S3',
        '    dir: power',
        '    spec: 1.8V analog rail',
        'components:',
        '  - ref: U1',
        '    part: RK3399',
        '    value: RK3399',
        '    lcsc: C22364186',
        '    eda_device_uuid: 6d375a59b38a4df399a011594f510493',
        '    pkg: FCBGA-828(21x21)',
        '  - ref: R1',
        '    part: 10k',
        '    value: 10k',
        '    lcsc: C25804',
        '    pkg: "0402"',
        'nets:',
        '  RESET_L: [U1.T30, R1.1]',
        '  TYPEC0_CC1: [U1.AH18]',
        '  VCC_1V8_S3: [U1.J19, R1.2]',
        '  AVDD_1V8_S3: [U1.AB12, U1.AC24]',
        '',
      ].join('\n');
      const circuitPath = path.join(modDir, 'circuit.yaml');
      await fs.writeFile(circuitPath, initialYaml, 'utf8');

      // Test 6: Audit applies incremental patch (ports + nets + plan_changes + non-BOM note)
      const patchRes = await syncModuleBlueprint(tmp, {
        task_id: 'T7-soc-rk3399',
        role: 'audit',
        summary: '同步 T7 终审改名与电源归属',
        patch: {
          ports_rename: { RESET_L: 'RESET_SOC_N' },
          ports_delete: ['TYPEC0_CC1'],
          ports_upsert: [
            { name: 'VCC_1V8_S3', dir: 'power', spec: '1.8V S3 rail (含 AB12/AB14/AC10)' },
            { name: 'AVDD_1V8_S3', dir: 'power', spec: '1.8V analog rail (保留 AC24)' },
          ],
          nets_delete: ['TYPEC0_CC1'],
          nets_upsert: {
            VCC_1V8_S3: ['U1.J19', 'U1.AB12', 'R1.2'],
            AVDD_1V8_S3: ['U1.AC24'],
          },
          add_plan_changes: ['S4 终审同步：RESET_L->RESET_SOC_N，TYPEC0_CC1 改 NC，AB12 归 VCC_1V8_S3'],
          component_notes: { U1: 'RK3399 828脚终审对齐完成' },
        },
      });
      expect(patchRes.ok).toBe(true);
      expect(patchRes.bom_verified_unchanged).toBe(true);
      expect(patchRes.changes.ports_before).toBe(4);
      expect(patchRes.changes.ports_after).toBe(3);
      expect(patchRes.changes.plan_changes_added).toBe(1);

      const syncedDoc = parseCircuitYaml(await fs.readFile(circuitPath, 'utf8'));
      expect(syncedDoc.ports.map((p) => p.name)).toEqual(['RESET_SOC_N', 'VCC_1V8_S3', 'AVDD_1V8_S3']);
      expect(syncedDoc.nets.RESET_SOC_N).toEqual(['U1.T30', 'R1.1']);
      expect(syncedDoc.nets.RESET_L).toBeUndefined();
      expect(syncedDoc.nets.TYPEC0_CC1).toBeUndefined();
      expect(syncedDoc.nets.VCC_1V8_S3).toEqual(['U1.J19', 'U1.AB12', 'R1.2']);
      expect(syncedDoc.components.find((c) => c.ref === 'U1')?.note).toBe('RK3399 828脚终审对齐完成');

      // Test 7: Audit tries to tamper with BOM via full circuit_yaml (change R1 value/lcsc/dnp or add R2) -> HARD BLOCKED!
      const beforeTamper = await fs.readFile(circuitPath, 'utf8');
      const tamperedYaml = beforeTamper.replace('value: 10k', 'value: 4.7k').replace('lcsc: C25804', 'lcsc: C25900');
      const blockedRes = await syncModuleBlueprint(tmp, {
        task_id: 'T7-soc-rk3399',
        role: 'audit',
        circuit_yaml: tamperedYaml,
      });
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.bom_verified_unchanged).toBe(false);
      expect(blockedRes.bom_diff?.length).toBeGreaterThanOrEqual(2);
      expect(blockedRes.error).toContain('权限限制');
      // File on disk MUST remain completely untouched!
      expect(await fs.readFile(circuitPath, 'utf8')).toBe(beforeTamper);

      // Orchestrator IS allowed to update BOM if explicitly revising via full YAML
      const orchRes = await syncModuleBlueprint(tmp, {
        task_id: 'T7-soc-rk3399',
        role: 'orchestrator',
        circuit_yaml: tamperedYaml,
      });
      expect(orchRes.ok).toBe(true);
      expect(orchRes.bom_verified_unchanged).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
