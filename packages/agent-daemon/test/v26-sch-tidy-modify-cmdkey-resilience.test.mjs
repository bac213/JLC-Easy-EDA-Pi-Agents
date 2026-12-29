import { describe, test, expect } from 'bun:test';
import { computeBatchInvokeTimeoutMs } from '../dist/bridge/cliTransport.js';
import { tidySchematic } from '../dist/tools/edaAuditTidyService.js';
import {
  editSchematicPrimitives,
  moveOrModifyNetFlagOrPort,
} from '../dist/tools/edaSchematicWriteService.js';

/**
 * Stateful mock EasyEDA Pro schematic bridge with optional `enforceCmdKeyOrder`
 * (reproducing EasyEDA Pro's real kernel quirk where calling `sch_PrimitiveComponent.delete`
 * immediately before `sch_PrimitiveComponent.modify` throws
 * `Cannot destructure property 'cmdKey' of 'i' as it is undefined.`).
 */
function createStatefulSchBridge(opts = {}) {
  const {
    comps = [],
    wires = [],
    texts = [],
    rects = [],
    pinsByPid = {},
    enforceCmdKeyOrder = true,
    failCompModifyAfter = Infinity,
    breakModifyPermanentlyOnError = false,
    failCompDeleteReturnFalse = false,
    failCompDeleteOnIds = null,
    netlistText = '',
  } = opts;

  const compMap = new Map(comps.map((c) => [c.primitiveId, structuredClone(c)]));
  const wireMap = new Map(wires.map((w) => [w.primitiveId, structuredClone(w)]));
  const textMap = new Map(texts.map((t) => [t.primitiveId, structuredClone(t)]));
  const rectMap = new Map(rects.map((r) => [r.primitiveId, structuredClone(r)]));
  const pinMap = new Map(
    Object.entries(pinsByPid).map(([pid, list]) => [pid, structuredClone(list)]),
  );

  const callLog = [];
  let seq = 1;
  let seenComponentDelete = false;
  let compModifyCount = 0;
  let modifyBroken = false;

  const bridge = {
    callLog,
    compMap,
    wireMap,
    textMap,
    rectMap,
    async callEda(method, args = []) {
      callLog.push({ method, args: structuredClone(args) });

      if (method === 'dmt_Schematic.getAllSchematicsInfo') {
        return [
          {
            uuid: 'sch_uuid_1',
            name: 'MainSch',
            page: [{ uuid: 'page_uuid_1', name: 'P4_Power_CPU_GPU', titleBlockData: { Title: 'P4' } }],
          },
        ];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return {
          uuid: 'page_uuid_1',
          name: 'P4_Power_CPU_GPU',
          pageUuid: 'page_uuid_1',
          schematicUuid: 'sch_uuid_1',
          titleBlockData: { Title: 'P4' },
        };
      }
      if (method === 'dmt_EditorControl.openDocument') return true;
      if (method === 'sch_Drc.check') return true;
      if (method === 'sch_Netlist.getNetlist') {
        return netlistText || 'Netlist mock';
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return Array.from(compMap.values()).map((c) => structuredClone(c));
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const pid = String(args[0] ?? '');
        const c = compMap.get(pid);
        const basePins = pinMap.get(pid);
        if (basePins && c) {
          const dx = Number(c.x ?? 0) - Number(c._origX ?? c.x ?? 0);
          const dy = Number(c.y ?? 0) - Number(c._origY ?? c.y ?? 0);
          return basePins.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }));
        }
        if (c && (c.componentType === 'netflag' || c.componentType === 'netport')) {
          return [{ pinNumber: '1', pinName: c.net || '1', x: c.x, y: c.y, rotation: c.rotation ?? 0 }];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return Array.from(wireMap.values()).map((w) => structuredClone(w));
      }
      if (method === 'sch_PrimitiveText.getAll') {
        return Array.from(textMap.values()).map((t) => structuredClone(t));
      }
      if (method === 'sch_PrimitiveRectangle.getAll') {
        return Array.from(rectMap.values()).map((r) => structuredClone(r));
      }
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_PrimitiveBus.getAll') return [];
      if (method === 'sch_PrimitivePin.getAll') return [];
      if (method === 'sys_Setting.get' || method === 'sys_Setting.set') return true;
      if (method === 'lib_Device.getByDeviceUuid') return null;

      if (method === 'sch_PrimitiveComponent.modify') {
        if (modifyBroken) {
          throw new Error("Cannot destructure property 'cmdKey' of 'i' as it is undefined.");
        }
        if (enforceCmdKeyOrder && seenComponentDelete) {
          modifyBroken = true;
          throw new Error("Cannot destructure property 'cmdKey' of 'i' as it is undefined.");
        }
        compModifyCount++;
        if (compModifyCount > failCompModifyAfter) {
          if (breakModifyPermanentlyOnError) modifyBroken = true;
          throw new Error("Cannot destructure property 'cmdKey' of 'i' as it is undefined.");
        }
        const [pid, patch] = args;
        const c = compMap.get(String(pid));
        if (!c) return false;
        if (c._origX === undefined) c._origX = c.x;
        if (c._origY === undefined) c._origY = c.y;
        Object.assign(c, patch);
        return structuredClone(c);
      }

      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const [ident, net, x, y, rot, mirror] = args;
        const newPid = `nf_new_${seq++}`;
        const item = {
          primitiveId: newPid,
          componentType: 'netflag',
          identification: ident,
          net,
          name: net,
          x,
          y,
          rotation: (360 - Number(rot ?? 0)) % 360,
          mirror: Boolean(mirror),
        };
        compMap.set(newPid, item);
        return { primitiveId: newPid };
      }

      if (method === 'sch_PrimitiveComponent.createNetPort') {
        const [dir, net, x, y, rot, mirror] = args;
        const newPid = `np_new_${seq++}`;
        const item = {
          primitiveId: newPid,
          componentType: 'netport',
          component: { name: `NetPort-${dir}` },
          net,
          name: net,
          x,
          y,
          rotation: (360 - Number(rot ?? 0)) % 360,
          mirror: Boolean(mirror),
        };
        compMap.set(newPid, item);
        return { primitiveId: newPid };
      }

      if (method === 'sch_PrimitiveComponent.delete') {
        seenComponentDelete = true;
        const ids = Array.isArray(args[0]) ? args[0].map(String) : [String(args[0])];
        if (failCompDeleteReturnFalse) {
          if (!failCompDeleteOnIds || ids.some((id) => failCompDeleteOnIds.has(id))) {
            return false;
          }
        }
        for (const id of ids) compMap.delete(id);
        return true;
      }

      if (method === 'sch_PrimitiveWire.create') {
        const [line, net] = args;
        const wid = `w_new_${seq++}`;
        wireMap.set(wid, { primitiveId: wid, line, net: net ?? '' });
        return { primitiveId: wid };
      }

      if (method === 'sch_PrimitiveWire.delete') {
        const ids = Array.isArray(args[0]) ? args[0].map(String) : [String(args[0])];
        for (const id of ids) wireMap.delete(id);
        return true;
      }

      if (method === 'sch_PrimitiveText.modify') {
        const [tid, patch] = args;
        const t = textMap.get(String(tid));
        if (t) Object.assign(t, patch);
        return true;
      }

      if (method === 'sch_PrimitiveRectangle.modify') {
        const [rid, patch] = args;
        const r = rectMap.get(String(rid));
        if (r) Object.assign(r, patch);
        return true;
      }

      if (method === 'sch_PrimitiveRectangle.delete') {
        const ids = Array.isArray(args[0]) ? args[0].map(String) : [String(args[0])];
        for (const id of ids) rectMap.delete(id);
        return true;
      }

      if (method === 'sch_PrimitiveRectangle.create') {
        const rid = `rect_new_${seq++}`;
        rectMap.set(rid, { primitiveId: rid });
        return { primitiveId: rid };
      }

      if (method === 'sch_PrimitiveText.create') {
        const tid = `txt_new_${seq++}`;
        textMap.set(tid, { primitiveId: tid });
        return { primitiveId: tid };
      }

      return true;
    },
  };

  return bridge;
}

function makeA3Sheet() {
  return {
    primitiveId: 'sheet_a3',
    componentType: 'sheet',
    x: 0,
    y: 0,
    otherProperty: { Size: 'A3', Width: 1650, Height: 1165 },
  };
}

describe('v26 T4 tidy / editService / cliTransport cmdKey & batch resilience', () => {
  test('1. tidySchematic across 2 clusters executes ALL sch_PrimitiveComponent.modify BEFORE ANY sch_PrimitiveComponent.delete and deletes old flags/ports in ONE batch', async () => {
    const bridge = createStatefulSchBridge({
      enforceCmdKeyOrder: true,
      comps: [
        makeA3Sheet(),
        // Cluster 1 (GPU Buck)
        { primitiveId: 'p_U38', componentType: 'part', designator: 'U38', x: 200, y: 200, rotation: 0 },
        { primitiveId: 'p_C258', componentType: 'part', designator: 'C258', x: 260, y: 200, rotation: 0 },
        { primitiveId: 'f_VCC1', componentType: 'netflag', identification: 'Power', net: 'VCC_1V8', x: 200, y: 240, rotation: 0 },
        { primitiveId: 'f_PORT1', componentType: 'netport', component: { name: 'NetPort-IN' }, net: 'GPU_SLEEP', x: 160, y: 200, rotation: 0 },
        // Cluster 2 (CPU_B Buck)
        { primitiveId: 'p_U37', componentType: 'part', designator: 'U37', x: 800, y: 200, rotation: 0 },
        { primitiveId: 'p_C252', componentType: 'part', designator: 'C252', x: 860, y: 200, rotation: 0 },
        { primitiveId: 'f_VCC2', componentType: 'netflag', identification: 'Power', net: 'VCC_5V0', x: 800, y: 240, rotation: 0 },
        { primitiveId: 'f_PORT2', componentType: 'netport', component: { name: 'NetPort-IN' }, net: 'CPU_B_SLEEP', x: 760, y: 200, rotation: 0 },
      ],
      pinsByPid: {
        p_U38: [
          { pinNumber: '1', pinName: 'VIN', x: 200, y: 220, rotation: 90 },
          { pinNumber: '2', pinName: 'EN', x: 180, y: 200, rotation: 180 },
          { pinNumber: '3', pinName: 'SW', x: 220, y: 200, rotation: 0 },
        ],
        p_C258: [
          { pinNumber: '1', pinName: '1', x: 260, y: 200, rotation: 180 },
          { pinNumber: '2', pinName: '2', x: 260, y: 180, rotation: 270 },
        ],
        p_U37: [
          { pinNumber: '1', pinName: 'VIN', x: 800, y: 220, rotation: 90 },
          { pinNumber: '2', pinName: 'EN', x: 780, y: 200, rotation: 180 },
          { pinNumber: '3', pinName: 'SW', x: 820, y: 200, rotation: 0 },
        ],
        p_C252: [
          { pinNumber: '1', pinName: '1', x: 860, y: 200, rotation: 180 },
          { pinNumber: '2', pinName: '2', x: 860, y: 180, rotation: 270 },
        ],
      },
      wires: [
        { primitiveId: 'w_c1_1', line: [200, 220, 200, 240], net: 'VCC_1V8' },
        { primitiveId: 'w_c1_2', line: [160, 200, 180, 200], net: 'GPU_SLEEP' },
        { primitiveId: 'w_c1_3', line: [220, 200, 260, 200], net: 'SW1' },
        { primitiveId: 'w_c2_1', line: [800, 220, 800, 240], net: 'VCC_5V0' },
        { primitiveId: 'w_c2_2', line: [760, 200, 780, 200], net: 'CPU_B_SLEEP' },
        { primitiveId: 'w_c2_3', line: [820, 200, 860, 200], net: 'SW2' },
      ],
    });

    const res = await tidySchematic(bridge, {
      operations: ['reflow_modules'],
      verify_netlist: false,
      use_draft_judge: false,
      auto_enlarge_sheet: false,
    });

    expect(res.ok).toBe(true);
    expect(res.stats.moved_components).toBe(4);
    expect(res.stats.moved_flags_ports).toBe(4);
    expect(res.stats.moved_wires).toBe(6);

    const methods = bridge.callLog.map((c) => c.method);
    const lastModifyIdx = methods.lastIndexOf('sch_PrimitiveComponent.modify');
    const firstDeleteIdx = methods.indexOf('sch_PrimitiveComponent.delete');
    expect(lastModifyIdx).toBeGreaterThan(-1);
    expect(firstDeleteIdx).toBeGreaterThan(-1);
    // Strict invariant: ALL sch_PrimitiveComponent.modify complete BEFORE ANY sch_PrimitiveComponent.delete
    expect(lastModifyIdx).toBeLessThan(firstDeleteIdx);

    // Strict invariant: ALL flag/port creations complete BEFORE the single batch delete
    const lastFlagCreateIdx = Math.max(
      methods.lastIndexOf('sch_PrimitiveComponent.createNetFlag'),
      methods.lastIndexOf('sch_PrimitiveComponent.createNetPort'),
    );
    expect(lastFlagCreateIdx).toBeLessThan(firstDeleteIdx);

    // Strict invariant: ALL 4 old flag/port IDs deleted in ONE single batch call
    const deleteCalls = bridge.callLog.filter((c) => c.method === 'sch_PrimitiveComponent.delete');
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0].args[0].slice().sort()).toEqual([
      'f_PORT1',
      'f_PORT2',
      'f_VCC1',
      'f_VCC2',
    ]);

    // Zero duplicate flags/ports left on canvas
    const remainingFlagsPorts = Array.from(bridge.compMap.values()).filter(
      (c) => c.componentType === 'netflag' || c.componentType === 'netport',
    );
    expect(remainingFlagsPorts.length).toBe(4);
  });

  test('2a. tidySchematic returns rolled_back=false and partial_rollback=true with accurate rollback_report when cmdKey breaks both forward and rollback modify', async () => {
    // 10 parts in 1 out-of-sheet cluster -> Phase 1 runs chunk 1 (8 parts OK) then chunk 2 throws cmdKey and breaks modify permanently
    const comps = [makeA3Sheet()];
    const pinsByPid = {};
    const wires = [];
    for (let i = 1; i <= 10; i++) {
      const pid = `p_R${i}`;
      const x = -500 + i * 40;
      const y = 120;
      comps.push({
        primitiveId: pid,
        componentType: 'part',
        designator: `R${i}`,
        x,
        y,
        rotation: 0,
      });
      pinsByPid[pid] = [
        { pinNumber: '1', pinName: '1', x: x - 10, y, rotation: 180 },
        { pinNumber: '2', pinName: '2', x: x + 10, y, rotation: 0 },
      ];
      if (i > 1) {
        wires.push({
          primitiveId: `w_${i}`,
          line: [-500 + (i - 1) * 40 + 10, y, x - 10, y],
          net: `NET_${i}`,
        });
      }
    }
    comps.push({
      primitiveId: 'f_GND1',
      componentType: 'netflag',
      identification: 'GND',
      net: 'GND',
      x: -470,
      y: 120,
      rotation: 0,
    });

    const bridge = createStatefulSchBridge({
      comps,
      pinsByPid,
      wires,
      failCompModifyAfter: 8,
      breakModifyPermanentlyOnError: true,
    });

    const res = await tidySchematic(bridge, {
      operations: ['home_to_sheet'],
      verify_netlist: false,
      use_draft_judge: false,
      auto_rollback: true,
    });

    expect(res.ok).toBe(false);
    // Must NEVER lie `rolled_back: true` when rollback modify failed!
    expect(res.rolled_back).toBe(false);
    expect(res.partial_rollback).toBe(true);
    expect(res.rollback_report).toBeDefined();
    expect(res.rollback_report.fully_restored).toBe(false);
    expect(res.rollback_report.failed_comps).toBe(8);
    expect(res.rollback_report.restored_comps).toBe(0);
    // Must skip recreating wires at stale coordinates when components failed to roll back
    expect(res.rollback_report.skipped_wires_due_to_comp_failure).toBe(true);
    expect(res.rollback_report.restored_wires).toBe(0);
    expect(res.rollback_report.failed_wires).toBe(9);
    expect(res.error).toContain('部分回滚失败');
    expect(res.error).not.toContain('（已自动回滚）');
    // Original flag untouched (Phase 2 never even ran!) -> zero duplicate flags
    const flags = Array.from(bridge.compMap.values()).filter((c) => c.componentType === 'netflag');
    expect(flags.length).toBe(1);
    expect(flags[0].primitiveId).toBe('f_GND1');
  });

  test('2b. tidySchematic cleanly rolls back newly created flags/ports without duplicates when batch delete returns false', async () => {
    const oldFlagIds = new Set(['f_VCC1', 'f_GND1']);
    const bridge = createStatefulSchBridge({
      enforceCmdKeyOrder: false,
      failCompDeleteReturnFalse: true,
      failCompDeleteOnIds: oldFlagIds,
      comps: [
        makeA3Sheet(),
        { primitiveId: 'p_U1', componentType: 'part', designator: 'U1', x: 120, y: 120, rotation: 0 },
        { primitiveId: 'f_VCC1', componentType: 'netflag', identification: 'Power', net: 'VCC_3V3', x: 120, y: 160, rotation: 0 },
        { primitiveId: 'f_GND1', componentType: 'netflag', identification: 'GND', net: 'GND', x: 120, y: 80, rotation: 0 },
      ],
      pinsByPid: {
        p_U1: [
          { pinNumber: '1', pinName: 'VCC', x: 120, y: 140, rotation: 90 },
          { pinNumber: '2', pinName: 'GND', x: 120, y: 100, rotation: 270 },
        ],
      },
      wires: [
        { primitiveId: 'w_1', line: [120, 140, 120, 160], net: 'VCC_3V3' },
        { primitiveId: 'w_2', line: [120, 100, 120, 80], net: 'GND' },
      ],
    });

    const res = await tidySchematic(bridge, {
      operations: ['home_to_sheet'],
      verify_netlist: false,
      use_draft_judge: false,
      auto_rollback: true,
    });

    expect(res.ok).toBe(false);
    expect(res.rolled_back).toBe(true);
    expect(res.partial_rollback).toBeUndefined();
    expect(res.rollback_report.fully_restored).toBe(true);
    expect(res.rollback_report.restored_comps).toBe(1);
    expect(res.rollback_report.restored_flags_ports).toBe(2);
    expect(res.rollback_report.restored_wires).toBe(2);
    // U1 back at original (120,120)
    expect(bridge.compMap.get('p_U1').x).toBe(120);
    expect(bridge.compMap.get('p_U1').y).toBe(120);
    // Only the 2 original flags remain, zero duplicates!
    const flags = Array.from(bridge.compMap.values()).filter((c) => c.componentType === 'netflag');
    expect(flags.map((f) => f.primitiveId).sort()).toEqual(['f_GND1', 'f_VCC1']);
    expect(bridge.wireMap.size).toBe(2);
  });

  test('3a. editSchematicPrimitives(modify, cleanup_wires=true) runs ALL sch_PrimitiveComponent.modify BEFORE ANY sch_PrimitiveComponent.delete even when flags precede parts', async () => {
    const bridge = createStatefulSchBridge({
      enforceCmdKeyOrder: true,
      comps: [
        makeA3Sheet(),
        { primitiveId: 'p_U1', componentType: 'part', designator: 'U1', x: 200, y: 200, rotation: 0 },
        { primitiveId: 'f_U1_VCC', componentType: 'netflag', identification: 'Power', net: 'VCC_3V3', x: 200, y: 240, rotation: 0 },
        { primitiveId: 'f_OTHER', componentType: 'netflag', identification: 'Power', net: 'VCC_5V0', x: 600, y: 600, rotation: 0 },
      ],
      pinsByPid: {
        p_U1: [
          { pinNumber: '1', pinName: 'VCC', x: 200, y: 220, rotation: 90 },
          { pinNumber: '2', pinName: 'GND', x: 200, y: 180, rotation: 270 },
        ],
      },
      wires: [{ primitiveId: 'w_vcc', line: [200, 220, 200, 240], net: 'VCC_3V3' }],
    });

    const res = await editSchematicPrimitives(bridge, {
      action: 'modify',
      cleanup_wires: true,
      use_draft_judge: false,
      updates: [
        // Deliberately put a flag BEFORE a part to verify modify-first reordering
        { primitive_id: 'f_OTHER', x: 650, y: 620 },
        { designator: 'U1', x: 400, y: 400 },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.errors).toBeUndefined();
    expect(res.cleaned_stale_wires).toBe(1);
    expect(res.cleaned_stale_flags).toBe(1);
    expect(res.deleted_flag_ids).toEqual(['f_U1_VCC']);

    const methods = bridge.callLog.map((c) => c.method);
    const lastModifyIdx = methods.lastIndexOf('sch_PrimitiveComponent.modify');
    const firstDeleteIdx = methods.indexOf('sch_PrimitiveComponent.delete');
    expect(lastModifyIdx).toBeGreaterThan(-1);
    expect(firstDeleteIdx).toBeGreaterThan(-1);
    expect(lastModifyIdx).toBeLessThan(firstDeleteIdx);
  });

  test('3b. editSchematicPrimitives(modify, cleanup_wires=true) does NOT delete wires or flags when part modify fails', async () => {
    const bridge = createStatefulSchBridge({
      failCompModifyAfter: 0,
      comps: [
        makeA3Sheet(),
        { primitiveId: 'p_U1', componentType: 'part', designator: 'U1', x: 200, y: 200, rotation: 0 },
        { primitiveId: 'f_U1_VCC', componentType: 'netflag', identification: 'Power', net: 'VCC_3V3', x: 200, y: 240, rotation: 0 },
      ],
      pinsByPid: {
        p_U1: [{ pinNumber: '1', pinName: 'VCC', x: 200, y: 220, rotation: 90 }],
      },
      wires: [{ primitiveId: 'w_vcc', line: [200, 220, 200, 240], net: 'VCC_3V3' }],
    });

    const res = await editSchematicPrimitives(bridge, {
      action: 'modify',
      cleanup_wires: true,
      use_draft_judge: false,
      updates: [{ designator: 'U1', x: 400, y: 400 }],
    });

    expect(res.ok).toBe(false);
    expect(res.errors?.length).toBeGreaterThan(0);
    // Neither wire nor flag should have been deleted since U1 never moved
    expect(bridge.wireMap.has('w_vcc')).toBe(true);
    expect(bridge.compMap.has('f_U1_VCC')).toBe(true);
    expect(bridge.callLog.some((c) => c.method === 'sch_PrimitiveWire.delete')).toBe(false);
    expect(bridge.callLog.some((c) => c.method === 'sch_PrimitiveComponent.delete')).toBe(false);
  });

  test('4. moveOrModifyNetFlagOrPort rolls back created copy when delete returns false, and honors skipDeleteOld=true', async () => {
    const bridgeFailDel = createStatefulSchBridge({
      failCompDeleteReturnFalse: true,
      failCompDeleteOnIds: new Set(['f_old']),
      comps: [
        {
          primitiveId: 'f_old',
          componentType: 'netflag',
          identification: 'Power',
          net: 'VCC_3V3',
          x: 100,
          y: 100,
          rotation: 0,
        },
      ],
    });

    const mvFail = await moveOrModifyNetFlagOrPort(
      bridgeFailDel,
      bridgeFailDel.compMap.get('f_old'),
      { x: 200, y: 200 },
    );
    expect(mvFail.ok).toBe(false);
    expect(mvFail.newPrimitiveId).toBe('');
    expect(mvFail.oldDeleted).toBe(false);
    expect(mvFail.error).toContain('false');
    // Newly created copy was rolled back -> only f_old remains (zero duplicates)
    expect(Array.from(bridgeFailDel.compMap.keys())).toEqual(['f_old']);

    const bridgeSkip = createStatefulSchBridge({
      comps: [
        {
          primitiveId: 'f_old2',
          componentType: 'netflag',
          identification: 'Power',
          net: 'VCC_1V8',
          x: 100,
          y: 100,
          rotation: 0,
        },
      ],
    });
    const mvSkip = await moveOrModifyNetFlagOrPort(
      bridgeSkip,
      bridgeSkip.compMap.get('f_old2'),
      { x: 220, y: 220 },
      { skipDeleteOld: true },
    );
    expect(mvSkip.ok).toBe(true);
    expect(mvSkip.oldDeleted).toBe(false);
    expect(mvSkip.newPrimitiveId).toBeTruthy();
    expect(bridgeSkip.callLog.some((c) => c.method === 'sch_PrimitiveComponent.delete')).toBe(false);
    expect(bridgeSkip.compMap.has('f_old2')).toBe(true);
    expect(bridgeSkip.compMap.has(mvSkip.newPrimitiveId)).toBe(true);
  });

  test('5. computeBatchInvokeTimeoutMs scales sequential write batches (batchLen * 4000, cap 120s) while keeping read-only batches at base timeout', () => {
    expect(computeBatchInvokeTimeoutMs(Array(13).fill(8000), true)).toBe(52_000);
    expect(computeBatchInvokeTimeoutMs(Array(40).fill(8000), true)).toBe(120_000);
    expect(computeBatchInvokeTimeoutMs([8000, 8000], true)).toBe(15_000);
    expect(computeBatchInvokeTimeoutMs(Array(20).fill(8000), false)).toBe(15_000);
    expect(computeBatchInvokeTimeoutMs([25_000, 8000], false)).toBe(25_000);
    expect(computeBatchInvokeTimeoutMs([30_000, 8000], true)).toBe(30_000);
  });
});
