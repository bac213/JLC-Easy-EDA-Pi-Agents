import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditCliScriptSource,
  createPcbPatchService,
  extractLeakedCommandGroupId,
} from '../dist/pcb/pcbPatchService.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { handlePcbOpsAndToolsRoutes } from '../dist/server/routes/pcbOpsAndTools.js';
import { getPcbReviewContractSummary } from '../dist/pcb/pcbReviewContract.js';
import { evaluateJlcOrderDfmOnScene } from '../dist/pcb/jlcOrderDfmCore.js';
import {
  HIGH_Z_SENSE_CTRL_RE,
  isHighZSenseControlNet,
  runPcbSimulationOnScene,
} from '../dist/pcb/pcbSimulateService.js';
import { savePcbBrief, savePcbConstraints } from '../dist/pcb/briefStore.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import {
  buildJointReroutePatchFromScene,
  buildRegionReworkPatchFromScene,
} from '../dist/pcb/regionRework.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { getRustCoreStatus } from '../dist/pcb/rustCoreBridge.js';

const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const mm = (v) => Math.round(v * 1e6);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const rustAvailable = getRustCoreStatus().available;

function makePart(ref, xMm, yMm, wMm, hMm, pins, opts = {}) {
  const layer = opts.layer ?? 1;
  return {
    id: `part_${ref}`,
    ref,
    name: opts.name ?? ref,
    layer,
    rotation: opts.rotation ?? 0,
    xNm: mm(xMm),
    yNm: mm(yMm),
    fixed: Boolean(opts.fixed),
    addIntoBom: opts.addIntoBom ?? true,
    frame: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    pins: pins.map((p) => ({
      id: `${ref}.${p.num}`,
      number: p.num,
      net: p.net,
      layer: p.layer ?? layer,
      xNm: mm(xMm + p.dx),
      yNm: mm(yMm + p.dy),
      bounds: {
        minXNm: mm(xMm + p.dx - (p.w ?? 0.5) / 2),
        maxXNm: mm(xMm + p.dx + (p.w ?? 0.5) / 2),
        minYNm: mm(yMm + p.dy - (p.h ?? 0.5) / 2),
        maxYNm: mm(yMm + p.dy + (p.h ?? 0.5) / 2),
      },
    })),
  };
}

function makeTrack(id, net, layer, widthMm, x1Mm, y1Mm, x2Mm, y2Mm) {
  return {
    id,
    net,
    layer,
    widthNm: mm(widthMm),
    a: { xNm: mm(x1Mm), yNm: mm(y1Mm) },
    b: { xNm: mm(x2Mm), yNm: mm(y2Mm) },
  };
}

function makeViaObstacle(id, net, xMm, yMm, diamMm = 0.6) {
  const r = diamMm / 2;
  return {
    id,
    type: 'Via',
    net,
    layer: 12,
    bounds: {
      minXNm: mm(xMm - r),
      maxXNm: mm(xMm + r),
      minYNm: mm(yMm - r),
      maxYNm: mm(yMm + r),
    },
  };
}

function createFakeCliWithEda(fakeEda, extraInvokeHandler) {
  const cli = {
    async callCliCommand(cmdPath, input = {}) {
      if (cmdPath === 'sessions' || cmdPath === 'session.list') {
        return [
          {
            sessionId: 'sess-1',
            title: 'DemoPCB',
            status: 'alive',
            headless: false,
          },
        ];
      }
      if (cmdPath === 'invoke') {
        if (extraInvokeHandler) {
          const handled = await extraInvokeHandler(input);
          if (handled !== undefined) return handled;
        }
        const fn = new AsyncFunction('eda', '__CLI__', input.code);
        return await fn(fakeEda, { args: input.args ?? {} });
      }
      throw new Error(`Unexpected CLI path: ${cmdPath}`);
    },
  };
  const lock = async (fn) => await fn();
  return { cli, lock };
}

function createStatefulFakeEda(initialDocUuid = 'doc-pcb-1') {
  const events = [];
  let currentDocUuid = initialDocUuid;
  let currentDocType = initialDocUuid.includes('pcb') ? 3 : 1;
  let openGroupId = null;
  let groupSeq = 0;

  const setDoc = (uuid) => {
    currentDocUuid = uuid;
    currentDocType = uuid.includes('pcb') ? 3 : 1;
  };

  const eda = {
    dmt_SelectControl: {
      async getCurrentDocumentInfo() {
        return {
          uuid: currentDocUuid,
          documentType: currentDocType,
          parentProjectUuid: 'proj-1',
          tabId: `tab-${currentDocUuid}`,
        };
      },
    },
    dmt_Pcb: {
      async getCurrentPcbInfo() {
        return {
          uuid: currentDocUuid,
          parentProjectUuid: 'proj-1',
          name: 'DemoPCB',
        };
      },
    },
    dmt_EditorControl: {
      async openDocument(uuid) {
        events.push({ op: 'openDocument', uuid, from: currentDocUuid, openGroupId });
        setDoc(uuid);
        return `tab-${uuid}`;
      },
      async openDocumentByUuid(uuid) {
        events.push({ op: 'openDocumentByUuid', uuid, from: currentDocUuid, openGroupId });
        setDoc(uuid);
        return `tab-${uuid}`;
      },
      async switchDocument(uuid) {
        events.push({ op: 'switchDocument', uuid, from: currentDocUuid, openGroupId });
        setDoc(uuid);
        return true;
      },
      async activateDocument(tabId) {
        events.push({ op: 'activateDocument', tabId, cur: currentDocUuid });
        return true;
      },
      async waitForDocumentReady() {
        return true;
      },
    },
    dmt_Project: {
      async forceSwitchOutsideEditor(uuid) {
        events.push({ op: 'forceSwitchOutsideEditor', uuid, openGroupId });
        setDoc(uuid);
      },
    },
    pcb_Document: {
      async beginCommandGroup(title) {
        if (openGroupId) {
          throw new Error(`[CONFLICT] 已有打开的命令组 ${openGroupId}`);
        }
        groupSeq++;
        openGroupId = `apigroup-${groupSeq}`;
        events.push({ op: 'beginCommandGroup', groupId: openGroupId, docUuid: currentDocUuid, title });
        return { groupId: openGroupId };
      },
      async commitCommandGroup(gid) {
        events.push({ op: 'commitCommandGroup', groupId: gid, docUuid: currentDocUuid });
        if (currentDocType !== 3) return false;
        if (openGroupId === gid) openGroupId = null;
        return true;
      },
      async rollbackCommandGroup(gid) {
        events.push({ op: 'rollbackCommandGroup', groupId: gid, docUuid: currentDocUuid });
        if (currentDocType !== 3) return false;
        if (openGroupId === gid) openGroupId = null;
        return true;
      },
      async save() {
        events.push({ op: 'save', docUuid: currentDocUuid, openGroupId });
        return true;
      },
    },
    pcb_PrimitiveLine: {
      async getAll() {
        events.push({ op: 'line.getAll', docUuid: currentDocUuid });
        return [{ id: 'tr1' }];
      },
      async create(net) {
        events.push({ op: 'line.create', net, docUuid: currentDocUuid });
        return { getState_PrimitiveId: () => 'new_line_1' };
      },
    },
    pcb_PrimitiveVia: {
      async create(net) {
        events.push({ op: 'via.create', net, docUuid: currentDocUuid });
        return { getState_PrimitiveId: () => 'new_via_1' };
      },
    },
    pcb_PrimitiveComponent: {
      async getAll() {
        return [];
      },
    },
  };

  return {
    eda,
    events,
    getState: () => ({ currentDocUuid, currentDocType, openGroupId }),
    setOpenGroupId: (gid) => {
      openGroupId = gid;
    },
  };
}

// ============================================================================
// Module A1: CommandGroup Cross-Canvas Leak Guard, didMutate, Hints & Recovery
// ============================================================================
describe('v34 A1: CommandGroup guard, didMutate tracking, soft guidance & auto-recovery', () => {
  test('1. cli_script auto-flushes CommandGroup BEFORE openDocument / openDocumentByUuid / switchDocument', async () => {
    for (const switchMethod of ['openDocument', 'openDocumentByUuid', 'switchDocument']) {
      const state = createStatefulFakeEda('doc-pcb-1');
      const { cli, lock } = createFakeCliWithEda(state.eda);
      const svc = createPcbPatchService(cli, lock);

      const res = await svc.runCliScript({
        script: `
          await eda.dmt_EditorControl.${switchMethod}('doc-sch-1');
          return { switched: true };
        `,
        session: 'sess-1',
      });

      expect(res.ok).toBe(true);
      expect(res.didMutate).toBe(false);
      expect(res.result.ok).toBe(true);
      expect(res.result.didMutate).toBe(false);
      expect(res.result.value).toEqual({ switched: true });
      expect(state.getState().openGroupId).toBeNull();

      const commitIdx = state.events.findIndex((e) => e.op === 'commitCommandGroup');
      const switchIdx = state.events.findIndex((e) => e.op === switchMethod);
      expect(commitIdx).toBeGreaterThanOrEqual(0);
      expect(switchIdx).toBeGreaterThan(commitIdx);
      expect(state.events[commitIdx].docUuid).toBe('doc-pcb-1');
      expect(state.events[switchIdx].openGroupId).toBeNull();
    }
  });

  test('2. __commitActiveGroup and __rollbackActiveGroup switch back to __groupOriginDocUuid when active doc drifted', async () => {
    // 2a. Rollback on throw after out-of-band doc switch
    {
      const state = createStatefulFakeEda('doc-pcb-origin');
      const { cli, lock } = createFakeCliWithEda(state.eda);
      const svc = createPcbPatchService(cli, lock);

      await expect(
        svc.runCliScript({
          script: `
            await eda.dmt_Project.forceSwitchOutsideEditor('doc-sch-99');
            throw new Error('boom on schematic');
          `,
          session: 'sess-1',
        }),
      ).rejects.toThrow('boom on schematic');

      const rbEv = state.events.find((e) => e.op === 'rollbackCommandGroup');
      expect(rbEv).toBeDefined();
      expect(rbEv.docUuid).toBe('doc-pcb-origin');
      expect(state.getState().openGroupId).toBeNull();
    }

    // 2b. Commit on clean return after out-of-band doc switch
    {
      const state = createStatefulFakeEda('doc-pcb-origin');
      const { cli, lock } = createFakeCliWithEda(state.eda);
      const svc = createPcbPatchService(cli, lock);

      const res = await svc.runCliScript({
        script: `
          await eda.dmt_Project.forceSwitchOutsideEditor('doc-sch-99');
          return 'ok';
        `,
        session: 'sess-1',
      });
      expect(res.ok).toBe(true);
      const commitEv = state.events.find((e) => e.op === 'commitCommandGroup');
      expect(commitEv).toBeDefined();
      expect(commitEv.docUuid).toBe('doc-pcb-origin');
      expect(state.getState().openGroupId).toBeNull();
    }
  });

  test('3. didMutate=false for read-only script missing read_only flag; didMutate=true + non-blocking route_explicit_hint on raw copper create', async () => {
    const state = createStatefulFakeEda('doc-pcb-1');
    const { cli, lock } = createFakeCliWithEda(state.eda);
    const svc = createPcbPatchService(cli, lock);

    // 3a. Read-only script without read_only: true
    const roRes = await svc.runCliScript({
      script: `
        const lines = await eda.pcb_PrimitiveLine.getAll();
        return { count: lines.length };
      `,
      session: 'sess-1',
    });
    expect(roRes.ok).toBe(true);
    expect(roRes.didMutate).toBe(false);
    expect(roRes.result).toMatchObject({ ok: true, value: { count: 1 }, didMutate: false });
    expect(roRes.route_explicit_hint).toBeUndefined();

    // 3b. Raw PCB_PrimitiveLine.create triggers didMutate=true & soft route_explicit_hint (non-blocking)
    const lineRes = await svc.runCliScript({
      script: `
        await eda.pcb_PrimitiveLine.create('SIG_A', 1, 0, 0, 100, 0, 10, false);
        return 'drawn';
      `,
      session: 'sess-1',
    });
    expect(lineRes.ok).toBe(true);
    expect(lineRes.didMutate).toBe(true);
    expect(lineRes.result.didMutate).toBe(true);
    expect(lineRes.result.value).toBe('drawn');
    expect(lineRes.route_explicit_hint).toContain('route.edit_explicit');
    expect(lineRes.result.route_explicit_hint).toContain('route.edit_explicit');

    // 3c. Raw pcb_PrimitiveVia.create also emits soft route_explicit_hint
    const viaRes = await svc.runCliScript({
      script: `
        await eda.pcb_PrimitiveVia.create('GND', 100, 100, 12, 24);
        return 'via_ok';
      `,
      session: 'sess-1',
    });
    expect(viaRes.ok).toBe(true);
    expect(viaRes.didMutate).toBe(true);
    expect(viaRes.route_explicit_hint).toContain('route.edit_explicit');

    // 3d. Manual rollbackCommandGroup remains strictly forbidden to user scripts
    const audit = auditCliScriptSource(`await eda.pcb_Document.rollbackCommandGroup('apigroup-1');`);
    expect(audit.ok).toBe(false);
  });

  test('3b. Fluent EasyEDA primitive handle mutations (setState_* / .done()) flip didMutate=true while read-only getState_* keeps didMutate=false and Proxy args unwrap cleanly', async () => {
    class FakeLineHandle {
      constructor(id, net, widthMil) {
        this.id = id;
        this.net = net;
        this.widthMil = widthMil;
        this.committed = false;
      }
      getState_PrimitiveId() {
        return this.id;
      }
      getState_Net() {
        return this.net;
      }
      getState_LineWidth() {
        return this.widthMil;
      }
      setState_LineWidth(w) {
        this.widthMil = w;
        return this;
      }
      setState_Net(n) {
        this.net = n;
        return this;
      }
      async done() {
        this.committed = true;
        return true;
      }
    }

    const rawHandle = new FakeLineHandle('tr_fluent_1', 'SIG_A', 6);
    const receivedByDelete = [];
    const state = createStatefulFakeEda('doc-pcb-1');
    state.eda.pcb_PrimitiveLine.getAll = async () => [rawHandle];
    state.eda.pcb_PrimitiveLine.get = async () => rawHandle;
    state.eda.pcb_PrimitiveLine.delete = async (arg) => {
      receivedByDelete.push(arg);
      return true;
    };
    const { cli, lock } = createFakeCliWithEda(state.eda);
    const svc = createPcbPatchService(cli, lock);

    // 1) Read-only getAll + getState_* on fluent handle (without read_only flag) -> didMutate MUST stay false
    const readRes = await svc.runCliScript({
      script: `
        const [item] = await eda.pcb_PrimitiveLine.getAll();
        return { id: item.getState_PrimitiveId(), net: item.getState_Net(), w: item.getState_LineWidth() };
      `,
      session: 'sess-1',
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.didMutate).toBe(false);
    expect(readRes.result.didMutate).toBe(false);
    expect(readRes.result.value).toEqual({ id: 'tr_fluent_1', net: 'SIG_A', w: 6 });

    // 2) Fluent handle setState_LineWidth(...).setState_Net(...) + await item.done() -> didMutate MUST be true
    const mutRes = await svc.runCliScript({
      script: `
        const item = await eda.pcb_PrimitiveLine.get('tr_fluent_1');
        item.setState_LineWidth(12).setState_Net('VSYS_3V0');
        await item.done();
        return item;
      `,
      session: 'sess-1',
    });
    expect(mutRes.ok).toBe(true);
    expect(mutRes.didMutate).toBe(true);
    expect(mutRes.result.didMutate).toBe(true);
    expect(rawHandle.widthMil).toBe(12);
    expect(rawHandle.net).toBe('VSYS_3V0');
    expect(rawHandle.committed).toBe(true);
    // Returned handle is cleanly unwrapped back to rawHandle (never a Proxy!)
    expect(mutRes.result.value).toBe(rawHandle);

    // 3) Passing wrapped handle back into eda.* method (single & array) unwraps to rawHandle
    const passBackRes = await svc.runCliScript({
      script: `
        const item = await eda.pcb_PrimitiveLine.get('tr_fluent_1');
        await eda.pcb_PrimitiveLine.delete(item);
        await eda.pcb_PrimitiveLine.delete([item]);
        return true;
      `,
      session: 'sess-1',
    });
    expect(passBackRes.ok).toBe(true);
    expect(passBackRes.didMutate).toBe(true);
    expect(receivedByDelete[0]).toBe(rawHandle);
    expect(receivedByDelete[1][0]).toBe(rawHandle);

    // 4) Fluent handle mutation without calling any namespace write method still triggers copper_revision bump
    const ws = makeTmp('eda-v34-fluent-rev-');
    const rev0 = getPcbReviewContractSummary(ws).copper_revision;
    const fluentOnlyRes = await svc.runCliScript({
      script: `
        const item = await eda.pcb_PrimitiveLine.get('tr_fluent_1');
        await item.done();
        return 'ok';
      `,
      session: 'sess-1',
    });
    expect(fluentOnlyRes.didMutate).toBe(true);
    await handlePcbOpsAndToolsRoutes(
      {
        options: {},
        withCanvasLock: async (fn) => await fn(),
        bridge: {},
        resolveWorkspaceForProject: () => ws,
        pcbPatchService: {},
        blockFirst: { runTool: async () => fluentOnlyRes },
        pcbDfmService: {},
        pcbSimulateService: {},
        resolveToolsRunAllowedRoles: () => ['general', 'pcb_floorplan'],
      },
      {
        req: { method: 'POST' },
        res: {},
        urlPath: '/api/eda/pcb/tools/run',
        readJsonBody: async () => ({ mode: 'cli_script', script: 'await item.done();', cwd: ws }),
        sendJson: () => {},
        enforceAgentRbac: () => ({ ok: true, resolved: { identity: { role: 'pcb_floorplan' } } }),
      },
    );
    expect(getPcbReviewContractSummary(ws).copper_revision).toBe(rev0 + 1);
  });

  test('4. Leaked CommandGroup auto-recovery in BOTH pcbApplyPatch.ts AND pcbPatchService.ts (single retry, no infinite loop)', async () => {
    expect(extractLeakedCommandGroupId(new Error('[CONFLICT] 已有打开的命令组 apigroup-leaked.42'))).toBe(
      'apigroup-leaked.42',
    );

    // 4a. Direct pcbApplyPatch.ts recovery when beginCommandGroup hits leaked group
    {
      const state = createStatefulFakeEda('doc-pcb-1');
      state.setOpenGroupId('apigroup-leaked-42');
      const res = await applyPatch(state.eda, {
        target: { project: 'proj-1', pcb: 'doc-pcb-1', tab: 'tab-doc-pcb-1' },
        patch: {
          label: 'recover-test',
          addVias: [{ net: 'GND', xMm: 10, yMm: 10, holeMm: 0.3, diameterMm: 0.6 }],
        },
      });
      expect(res.ok).toBe(true);
      expect(res.recoveredLeakedGroupId).toBe('apigroup-leaked-42');
      expect(state.events.some((e) => e.op === 'rollbackCommandGroup' && e.groupId === 'apigroup-leaked-42')).toBe(true);
      expect(state.getState().openGroupId).toBeNull();
    }

    // 4b. Server-side pcbPatchService.ts recovery in runCliScript
    {
      const state = createStatefulFakeEda('doc-pcb-1');
      state.setOpenGroupId('apigroup-server-77');
      const { cli, lock } = createFakeCliWithEda(state.eda);
      const svc = createPcbPatchService(cli, lock);

      const res = await svc.runCliScript({
        script: `return 42;`,
        session: 'sess-1',
      });
      expect(res.ok).toBe(true);
      expect(res.result.value).toBe(42);
      expect(res.recovered_leaked_command_group).toBe('apigroup-server-77');
      expect(state.events.some((e) => e.op === 'rollbackCommandGroup' && e.groupId === 'apigroup-server-77')).toBe(true);
      expect(state.getState().openGroupId).toBeNull();
    }

    // 4c. Server-side recovery retries ONLY ONCE (never infinite loops)
    {
      let invokeCalls = 0;
      const cli = {
        async callCliCommand(cmdPath, input) {
          if (cmdPath === 'sessions' || cmdPath === 'session.list') {
            return [{ sessionId: 'sess-1', title: 'P', status: 'alive', headless: false }];
          }
          if (cmdPath === 'invoke') {
            if (input?.args?.leakedGroupId) return { ok: true };
            invokeCalls++;
            throw new Error('[CONFLICT] 已有打开的命令组 apigroup-stuck-99');
          }
          throw new Error('unexpected');
        },
      };
      const svc = createPcbPatchService(cli, async (fn) => await fn());
      await expect(svc.runCliScript({ script: `return 1;`, session: 'sess-1' })).rejects.toThrow(
        /apigroup-stuck-99/,
      );
      expect(invokeCalls).toBe(2); // initial + exactly 1 retry
    }

    // 4d. Server-side pcbPatchService.applyPatch recovery when CLI write throws leaked CommandGroup error
    {
      let applyAttempt = 0;
      const rolledBackIds = [];
      const mockScene = {
        board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
        target: { project: 'proj-1', pcb: 'doc-pcb-1', tab: 'tab-doc-pcb-1' },
        parts: [],
        tracks: [],
        obstacles: [],
      };
      const cli = {
        async callCliCommand(cmdPath, input) {
          if (cmdPath === 'sessions' || cmdPath === 'session.list') {
            return [{ sessionId: 'sess-1', title: 'P', status: 'alive', headless: false }];
          }
          if (cmdPath === 'invoke') {
            if (typeof input?.code === 'string' && input.code.includes('piLayout.capture(')) {
              return { scene: mockScene, stamp: 'st-1' };
            }
            if (input?.args?.leakedGroupId) {
              rolledBackIds.push(input.args.leakedGroupId);
              return { ok: true, groupId: input.args.leakedGroupId };
            }
            if (typeof input?.code === 'string' && input.code.includes('piLayout.applyPatch(')) {
              applyAttempt++;
              if (applyAttempt === 1) {
                throw new Error('[CONFLICT] 已有打开的命令组 apigroup-patch-88');
              }
              return { ok: true, createdViaIds: ['v_1'] };
            }
          }
          throw new Error(`unexpected ${cmdPath}`);
        },
      };
      const svc = createPcbPatchService(cli, async (fn) => await fn());
      const res = await svc.applyPatch({
        patch: {
          label: 'via-recover',
          addVias: [{ net: 'GND', xMm: 10, yMm: 10, holeMm: 0.3, diameterMm: 0.6 }],
        },
        session: 'sess-1',
      });
      expect(res.ok).toBe(true);
      expect(applyAttempt).toBe(2);
      expect(rolledBackIds).toEqual(['apigroup-patch-88']);
      expect(res.canvasResult?.recoveredLeakedGroupId).toBe('apigroup-patch-88');
    }
  });
});

// ============================================================================
// Module A3: copper_revision Precision + DFM & Simulation False-Blocker Fixes
// ============================================================================
describe('v34 A3: copper_revision guard, DFM net_rules/neck-down, & simulation sense exclusion', () => {
  test('5. pcbOpsAndTools.ts does NOT bump copper_revision for non-mutating cli_script even without read_only=true', async () => {
    const ws = makeTmp('eda-v34-rev-');
    let nextToolResult = { ok: true, didMutate: false, result: { ok: true, value: { n: 1 }, didMutate: false } };

    const invokeToolsRun = async (bodyObj) => {
      let statusCode = 0;
      let payload = null;
      const handled = await handlePcbOpsAndToolsRoutes(
        {
          options: {},
          withCanvasLock: async (fn) => await fn(),
          bridge: {},
          resolveWorkspaceForProject: () => ws,
          pcbPatchService: {},
          blockFirst: {
            runTool: async () => nextToolResult,
          },
          pcbDfmService: {},
          pcbSimulateService: {},
          resolveToolsRunAllowedRoles: () => ['general', 'pcb_floorplan'],
        },
        {
          req: { method: 'POST' },
          res: {},
          urlPath: '/api/eda/pcb/tools/run',
          readJsonBody: async () => bodyObj,
          sendJson: (code, data) => {
            statusCode = code;
            payload = data;
          },
          enforceAgentRbac: () => ({
            ok: true,
            resolved: { identity: { role: 'pcb_floorplan' } },
          }),
        },
      );
      return { handled, statusCode, payload };
    };

    const rev0 = getPcbReviewContractSummary(ws).copper_revision;

    // Non-mutating cli_script WITHOUT read_only: true -> MUST NOT bump copper_revision
    nextToolResult = { ok: true, didMutate: false, result: { ok: true, value: { n: 1 }, didMutate: false } };
    const r1 = await invokeToolsRun({ mode: 'cli_script', script: 'return 1;', cwd: ws });
    expect(r1.handled).toBe(true);
    expect(r1.statusCode).toBe(200);
    expect(getPcbReviewContractSummary(ws).copper_revision).toBe(rev0);

    // Nested result.didMutate === false ONLY -> STILL MUST NOT bump copper_revision
    nextToolResult = { ok: true, result: { ok: true, value: { n: 2 }, didMutate: false } };
    const r2 = await invokeToolsRun({ mode: 'cli_script', script: 'return 2;', cwd: ws });
    expect(r2.statusCode).toBe(200);
    expect(getPcbReviewContractSummary(ws).copper_revision).toBe(rev0);

    // Mutating cli_script -> MUST bump copper_revision by 1
    nextToolResult = { ok: true, didMutate: true, result: { ok: true, value: 'ok', didMutate: true } };
    const r3 = await invokeToolsRun({ mode: 'cli_script', script: 'await eda.pcb_Document.save();', cwd: ws });
    expect(r3.statusCode).toBe(200);
    expect(getPcbReviewContractSummary(ws).copper_revision).toBe(rev0 + 1);
  });

  test('6. supplementalChecks jlc_ipc2152_neck_width: net_rules overrides brief, real IPC-2152 preserved, short fine-pitch neck degrades blocker -> warn', () => {
    const makeFinePitchScene = (tracks) => ({
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      copperLayers: [1, 2],
      parts: [
        makePart('U4', 20, 15, 4, 4, [
          { num: '1', net: 'NET_A', dx: -1.8, dy: -0.5, w: 0.6, h: 0.25 },
          { num: '2', net: 'VSYS_3V0', dx: -1.8, dy: 0.0, w: 0.6, h: 0.25 },
          { num: '3', net: 'NET_B', dx: -1.8, dy: 0.5, w: 0.6, h: 0.25 },
          { num: '4', net: 'GND', dx: 1.8, dy: 0.0, w: 0.6, h: 0.25 },
        ]),
        makePart('C23', 10, 15, 1.6, 0.8, [
          { num: '1', net: 'VSYS_3V0', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks,
      obstacles: [],
    });

    const getNeckViolations = (evalRes) => {
      const s4 = evalRes.supplementalResults.find((r) => r.code === 'jlc_assembly_and_ipc2152');
      return (s4?.violations ?? []).filter((v) => v.ruleCode === 'jlc_ipc2152_neck_width');
    };

    // 6a. VSYS_3V0: brief says 0.5mm (60mA), constraints.net_rules overrides to 0.3mm -> 0.30mm track PASSES!
    {
      const scene = makeFinePitchScene([makeTrack('tr1', 'VSYS_3V0', 1, 0.3, 18.2, 15, 10.5, 15)]);
      const res = evaluateJlcOrderDfmOnScene(scene, {
        scope: 'electrical',
        brief: {
          schema_version: 'pcb-brief/v1',
          generated_at: new Date().toISOString(),
          modules: [],
          nets: [{ name: 'VSYS_3V0', signal_class: 'power_rail', priority: 'high', current_ma: 60, trace_width_mm: 0.5 }],
        },
        constraints: {
          schema_version: 'pcb-constraints/v1',
          locked_refs: [],
          assembly_clearances: [],
          protected_exits: [],
          priority_targets: [],
          pin_name_overrides: [],
          net_rules: [{ net: 'VSYS_3V0', width_mm: 0.3, source: 'agent' }],
        },
      });
      expect(getNeckViolations(res).length).toBe(0);
    }

    // 6b. Real IPC-2152 thermal floor is NEVER weakened by a smaller constraint width (2000mA requires >0.8mm)
    {
      const scene = makeFinePitchScene([makeTrack('tr_hi', 'VSYS_3V0', 1, 0.3, 18.2, 15, 10.5, 15)]);
      const res = evaluateJlcOrderDfmOnScene(scene, {
        scope: 'electrical',
        brief: {
          schema_version: 'pcb-brief/v1',
          generated_at: new Date().toISOString(),
          modules: [],
          nets: [{ name: 'VSYS_3V0', signal_class: 'power_rail', priority: 'high', current_ma: 2000, trace_width_mm: 1.0 }],
        },
        constraints: {
          schema_version: 'pcb-constraints/v1',
          locked_refs: [],
          assembly_clearances: [],
          protected_exits: [],
          priority_targets: [],
          pin_name_overrides: [],
          net_rules: [{ net: 'VSYS_3V0', width_mm: 0.25, source: 'agent' }],
        },
      });
      const vios = getNeckViolations(res);
      expect(vios.length).toBe(1);
      expect(vios[0].severity).toBe('blocker');
    }

    // 6c. Short (0.8mm <= 1.2mm) fine-pitch IC fanout neck (0.20mm < 0.40mm rule, satisfies 60mA IPC-2152) -> degrades blocker -> warn
    {
      const scene = makeFinePitchScene([
        makeTrack('tr_neck', 'VSYS_3V0', 1, 0.2, 18.2, 15, 17.4, 15),
        makeTrack('tr_trunk', 'VSYS_3V0', 1, 0.4, 17.4, 15, 10.5, 15),
      ]);
      const res = evaluateJlcOrderDfmOnScene(scene, {
        scope: 'electrical',
        brief: {
          schema_version: 'pcb-brief/v1',
          generated_at: new Date().toISOString(),
          modules: [],
          nets: [{ name: 'VSYS_3V0', signal_class: 'power_rail', priority: 'high', current_ma: 60, trace_width_mm: 0.4 }],
        },
      });
      const vios = getNeckViolations(res);
      expect(vios.length).toBe(1);
      expect(vios[0].severity).toBe('warn');
      expect(vios[0].id).toBe('tr_neck');
    }

    // 6d. Long narrow trunk (6.9mm > 1.2mm) is NOT masked by a short fine-pitch neck -> stays blocker
    {
      const scene = makeFinePitchScene([
        makeTrack('tr_neck', 'VSYS_3V0', 1, 0.18, 18.2, 15, 17.4, 15),
        makeTrack('tr_bad_trunk', 'VSYS_3V0', 1, 0.22, 17.4, 15, 10.5, 15),
      ]);
      const res = evaluateJlcOrderDfmOnScene(scene, {
        scope: 'electrical',
        brief: {
          schema_version: 'pcb-brief/v1',
          generated_at: new Date().toISOString(),
          modules: [],
          nets: [{ name: 'VSYS_3V0', signal_class: 'power_rail', priority: 'high', current_ma: 60, trace_width_mm: 0.4 }],
        },
      });
      const vios = getNeckViolations(res);
      expect(vios.length).toBe(1);
      expect(vios[0].severity).toBe('blocker');
      expect(vios[0].id).toBe('tr_bad_trunk');
    }
  });

  test('7. pcbSimulateService excludes VBAT_SENSE & high-Z sense/control nets from default 0.5A/0.3A PDN load and honors brief.nets[].current_ma', async () => {
    for (const highZ of [
      'VBAT_SENSE',
      'VBAT_SNS',
      'VIN_MON',
      'VBUS_DET',
      'VOUT_FB',
      'VBAT_ADC',
      'VBAT_DIV',
      'V_REF',
      'VDD_EN',
      'VBUS_PG',
      'VDD_FLT',
      'VDD_RST',
      'VDD_INT',
      'NFC_LPD',
      'NFC_FD',
    ]) {
      expect(HIGH_Z_SENSE_CTRL_RE.test(highZ)).toBe(true);
      expect(isHighZSenseControlNet(highZ)).toBe(true);
    }
    expect(isHighZSenseControlNet('VBAT')).toBe(false);
    expect(isHighZSenseControlNet('VSYS_3V0')).toBe(false);
    expect(isHighZSenseControlNet('VBUS')).toBe(false);

    const ws = makeTmp('eda-v34-sim-');
    savePcbBrief(ws, {
      project_name: 'v34-sim-test',
      modules: [{ id: 'power', name: 'Power', refs: ['U1', 'R1'] }],
      nets: [
        { name: 'VSYS_3V0', signal_class: 'power_rail', priority: 'high', current_ma: 60 },
        { name: 'VBAT_SENSE', signal_class: 'analog_sensitive', priority: 'normal' },
      ],
    });

    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(50), minYNm: mm(0), maxYNm: mm(30) },
      copperLayers: [1, 2],
      parts: [
        makePart('J1', 5, 15, 3, 4, [
          { num: '1', net: 'VBAT_SENSE', dx: 0.5, dy: 0.5, w: 0.6, h: 0.6 },
          { num: '2', net: 'VSYS_3V0', dx: 0.5, dy: -0.5, w: 0.6, h: 0.6 },
        ]),
        makePart('U1', 42, 15, 4, 4, [
          { num: '1', net: 'VBAT_SENSE', dx: -1.5, dy: 0.5, w: 0.5, h: 0.5 },
          { num: '2', net: 'VSYS_3V0', dx: -1.5, dy: -0.5, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        // Very long thin VBAT_SENSE trace that would fail badly if mistakenly loaded with 0.5A!
        makeTrack('tr_sense', 'VBAT_SENSE', 1, 0.12, 5.5, 15.5, 40.5, 15.5),
        makeTrack('tr_vsys', 'VSYS_3V0', 1, 0.2, 5.5, 14.5, 40.5, 14.5),
      ],
      obstacles: [],
    };

    const report = await runPcbSimulationOnScene(scene, {
      analyses: ['dc_ir_drop'],
      workspaceDir: ws,
    });
    const dcRows = report.summary_metrics.dc_ir_drop ?? [];
    expect(dcRows.some((r) => r.net === 'VBAT_SENSE')).toBe(false);
    const vsysRow = dcRows.find((r) => r.net === 'VSYS_3V0');
    expect(vsysRow).toBeDefined();
    expect(vsysRow.assumed_current_a).toBe(0.06);
    expect(report.counts.blocker).toBe(0);
  });
});

// ============================================================================
// Module A4: protected_nets / protected_primitive_ids, net_clearances_mm, Neck-Down
// ============================================================================
describe('v34 A4: protected copper, per-net clearance override & fine-pitch neck-down', () => {
  test('8. protected_nets & protected_primitive_ids are NEVER deleted in region_clip, affected_nets, or joint_reroute and remain immovable obstacles', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v34-prot-');
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(50), minYNm: mm(0), maxYNm: mm(40) },
      copperLayers: [1, 2],
      parts: [
        makePart(
          'J1',
          6,
          20,
          3,
          6,
          [
            { num: '1', net: 'SIG_TARGET', dx: 1.0, dy: 0, w: 0.8, h: 0.8 },
            { num: '2', net: 'UNPROT_BLK', dx: 1.0, dy: 2.0, w: 0.8, h: 0.8 },
          ],
          { fixed: true },
        ),
        makePart(
          'J2',
          44,
          20,
          3,
          6,
          [
            { num: '1', net: 'UNPROT_BLK', dx: -1.0, dy: 2.0, w: 0.8, h: 0.8 },
            { num: '2', net: 'SIG_B', dx: -1.0, dy: -2.0, w: 0.8, h: 0.8 },
          ],
          { fixed: true },
        ),
        makePart('U1', 24, 20, 4, 4, [
          { num: '1', net: 'SIG_TARGET', dx: -1.8, dy: 0.0, w: 0.5, h: 0.5 },
          { num: '2', net: 'NFC_COIL', dx: 1.8, dy: 1.0, w: 0.5, h: 0.5 },
          { num: '3', net: 'SIG_B', dx: 1.8, dy: -1.0, w: 0.5, h: 0.5 },
          { num: '4', net: 'GND', dx: 0.0, dy: -1.8, w: 0.5, h: 0.5 },
        ]),
        makePart('C11', 24, 14, 1.6, 0.8, [
          { num: '1', net: 'SIG_B', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [
        // Protected NFC planar coil segments passing inside the rework box
        makeTrack('coil_seg_1', 'NFC_COIL', 1, 0.25, 25.8, 21.0, 32.0, 21.0),
        makeTrack('coil_seg_2', 'NFC_COIL', 1, 0.25, 32.0, 21.0, 32.0, 26.0),
        // Individually protected track by primitive ID
        makeTrack('keep_tr_99', 'SIG_B', 1, 0.2, 25.8, 19.0, 30.0, 19.0),
        // Unprotected blocking track cutting cleanly in front of U1's rework box (clear of pads) & blocking SIG_TARGET
        makeTrack('blk_unprot_1', 'UNPROT_BLK', 1, 0.2, 7.0, 22.0, 20.5, 22.0),
        makeTrack('blk_unprot_2', 'UNPROT_BLK', 1, 0.2, 20.5, 22.0, 20.5, 17.5),
        makeTrack('blk_unprot_3', 'UNPROT_BLK', 1, 0.2, 20.5, 17.5, 43.0, 22.0),
      ],
      obstacles: [
        makeViaObstacle('coil_via_1', 'NFC_COIL', 26.5, 21.0, 0.6),
        makeViaObstacle('keep_via_88', 'SIG_B', 26.5, 19.0, 0.6),
        makeViaObstacle('blk_via_1', 'UNPROT_BLK', 20.5, 20.0, 0.6),
      ],
    };

    // 8a. place.rework_region with ripup_mode = region_clip
    const rwClip = await buildRegionReworkPatchFromScene(
      scene,
      {
        anchor_ref: 'U1',
        refs: ['U1', 'C11'],
        ripup_mode: 'region_clip',
        protected_nets: ['NFC_COIL'],
        protected_primitive_ids: ['keep_tr_99', 'keep_via_88'],
        layers: [1, 2],
      },
      { workspaceDir: ws, lockedRefs: ['J1', 'J2'] },
    );
    const delTrClip = new Set(rwClip.patch.deleteTrackIds ?? []);
    const delViaClip = new Set(rwClip.patch.deleteViaIds ?? []);
    expect(delTrClip.has('coil_seg_1')).toBe(false);
    expect(delTrClip.has('coil_seg_2')).toBe(false);
    expect(delTrClip.has('keep_tr_99')).toBe(false);
    expect(delViaClip.has('coil_via_1')).toBe(false);
    expect(delViaClip.has('keep_via_88')).toBe(false);
    expect(delTrClip.has('blk_unprot_1') || delTrClip.has('blk_unprot_2')).toBe(true);
    expect(rwClip.protectedPrimitivesPreserved).toBeGreaterThanOrEqual(3);

    // 8b. place.rework_region with ripup_mode = affected_nets
    const rwAff = await buildRegionReworkPatchFromScene(
      scene,
      {
        anchor_ref: 'U1',
        refs: ['U1', 'C11'],
        ripup_mode: 'affected_nets',
        protected_nets: ['NFC_COIL'],
        protected_primitive_ids: ['keep_tr_99', 'keep_via_88'],
        layers: [1, 2],
      },
      { workspaceDir: ws, lockedRefs: ['J1', 'J2'] },
    );
    expect(new Set(rwAff.patch.deleteTrackIds ?? []).has('coil_seg_1')).toBe(false);
    expect(new Set(rwAff.patch.deleteTrackIds ?? []).has('keep_tr_99')).toBe(false);
    expect(new Set(rwAff.patch.deleteViaIds ?? []).has('coil_via_1')).toBe(false);
    expect(new Set(rwAff.patch.deleteViaIds ?? []).has('keep_via_88')).toBe(false);

    // 8c. route.joint_reroute even when caller explicitly lists NFC_COIL in blocking_nets
    const jr = await buildJointReroutePatchFromScene(
      scene,
      {
        target_nets: ['SIG_TARGET'],
        blocking_nets: ['NFC_COIL', 'UNPROT_BLK'],
        protected_nets: ['NFC_COIL'],
        protected_primitive_ids: ['keep_tr_99', 'keep_via_88'],
        layers: [1, 2],
      },
      { workspaceDir: ws, lockedRefs: ['J1', 'J2'] },
    );
    expect(jr.rippedBlockingNets).not.toContain('NFC_COIL');
    expect(new Set(jr.patch.deleteTrackIds ?? []).has('coil_seg_1')).toBe(false);
    expect(new Set(jr.patch.deleteTrackIds ?? []).has('coil_seg_2')).toBe(false);
    expect(new Set(jr.patch.deleteTrackIds ?? []).has('keep_tr_99')).toBe(false);
    expect(new Set(jr.patch.deleteViaIds ?? []).has('coil_via_1')).toBe(false);
    expect(new Set(jr.patch.deleteViaIds ?? []).has('keep_via_88')).toBe(false);
    expect(jr.rippedBlockingNets).toContain('UNPROT_BLK');

    // 8d. buildRoute3DPatchFromScene accepts protected_nets & protected_primitive_ids and routes around them
    const r3d = await buildRoute3DPatchFromScene(
      scene,
      {
        nets: ['SIG_TARGET'],
        protected_nets: ['NFC_COIL'],
        protected_primitive_ids: ['keep_tr_99'],
        layers: [1, 2],
      },
      ws,
    );
    expect(r3d.protectedNets).toContain('NFC_COIL');
    expect(r3d.protectedPrimitiveIds).toContain('keep_tr_99');
    expect(r3d.unresolved.length).toBe(0);
  });

  test('9. net_clearances_mm overrides per-net clearance in buildRoute3DPatchFromScene & buildRegionReworkPatchFromScene', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v34-clr-');
    savePcbConstraints(ws, {
      locked_refs: [],
      assembly_clearances: [],
      protected_exits: [],
      priority_targets: [],
      pin_name_overrides: [],
      net_rules: [{ net: 'SIG_TIGHT', width_mm: 0.15, clearance_mm: 0.35, source: 'agent' }],
    });

    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      copperLayers: [1, 2],
      parts: [
        makePart('U1', 20, 15, 4, 4, [
          { num: '1', net: 'SIG_TIGHT', dx: -1.8, dy: 0, w: 0.4, h: 0.4 },
          { num: '2', net: 'GND', dx: 1.8, dy: 0, w: 0.4, h: 0.4 },
        ]),
        makePart('R1', 10, 15, 1.6, 0.8, [
          { num: '1', net: 'SIG_TIGHT', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [],
      obstacles: [],
    };

    const r3d = await buildRoute3DPatchFromScene(
      scene,
      {
        nets: ['SIG_TIGHT'],
        net_clearances_mm: { SIG_TIGHT: 0.12 },
        layers: [1, 2],
      },
      ws,
    );
    expect(r3d.netClearancesMm.SIG_TIGHT).toBe(0.12);
    expect(r3d.unresolved.length).toBe(0);

    const rw = await buildRegionReworkPatchFromScene(
      scene,
      {
        anchor_ref: 'U1',
        refs: ['U1'],
        net_clearances_mm: { SIG_TIGHT: 0.12 },
        layers: [1, 2],
      },
      { workspaceDir: ws, lockedRefs: [] },
    );
    expect(rw.netClearancesMm?.SIG_TIGHT).toBe(0.12);
    expect(rw.ok).toBe(true);
    expect(rw.afterUnresolved).toBe(0);
  });

  test('10. Fine-pitch neck-down escape in buildRoute3DPatchFromScene prevents BlockedAnchor on 0.50mm-pitch IC pin with wide trunk width', async () => {
    if (!rustAvailable) return;
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      copperLayers: [1, 2],
      parts: [
        // 0.50mm pitch UDFN/QFN IC (0.24mm x 0.60mm SMD pads, 0.26mm gap between adjacent pads)
        makePart('U4', 22, 15, 4, 4, [
          { num: '1', net: 'NET_A', dx: -1.8, dy: -0.5, w: 0.6, h: 0.24 },
          { num: '2', net: 'VSYS_3V0', dx: -1.8, dy: 0.0, w: 0.6, h: 0.24 },
          { num: '3', net: 'NET_B', dx: -1.8, dy: 0.5, w: 0.6, h: 0.24 },
          { num: '4', net: 'GND', dx: 1.8, dy: 0.0, w: 0.6, h: 0.24 },
        ]),
        makePart('C23', 12, 15, 1.6, 0.8, [
          { num: '1', net: 'VSYS_3V0', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [],
      obstacles: [],
    };

    // Trunk width 0.50mm + 0.15mm clearance would trivially fail BlockedAnchor on 0.50mm pitch without neck-down
    const withNeckDown = await buildRoute3DPatchFromScene(scene, {
      nets: ['VSYS_3V0'],
      net_widths_mm: { VSYS_3V0: 0.5 },
      clearance_mm: 0.15,
      layers: [1, 2],
    });
    expect(withNeckDown.neck_down_applied.length).toBe(1);
    expect(withNeckDown.neck_down_applied[0].net).toBe('VSYS_3V0');
    expect(withNeckDown.neck_down_applied[0].pad_ref).toBe('U4.2');
    expect(withNeckDown.neck_down_applied[0].requested_width_mm).toBe(0.5);
    expect(withNeckDown.neck_down_applied[0].neck_width_mm).toBeLessThanOrEqual(0.24);
    expect(withNeckDown.neck_down_applied[0].neck_width_mm).toBeGreaterThanOrEqual(0.1);
    expect(withNeckDown.unresolved.length).toBe(0);
    expect(withNeckDown.routedSegments).toBeGreaterThan(0);

    // Full DRC offline patch validation must pass
    const val = validatePcbPatchOffline(scene, withNeckDown.patch, { minClearanceMm: 0.15 });
    expect(val.ok).toBe(true);

    // Disabling neck-down explicitly omits neck_down_applied
    const withoutNeckDown = await buildRoute3DPatchFromScene(scene, {
      nets: ['VSYS_3V0'],
      net_widths_mm: { VSYS_3V0: 0.5 },
      clearance_mm: 0.15,
      allow_fine_pitch_neck_down: false,
      layers: [1, 2],
    });
    expect(withoutNeckDown.neck_down_applied.length).toBe(0);
  });
});
