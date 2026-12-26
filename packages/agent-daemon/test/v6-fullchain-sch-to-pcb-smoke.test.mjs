import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';

// Enforce pure CPU in all tests (VRAM ceiling invariant)
process.env.CUDA_VISIBLE_DEVICES = '-1';
process.env.EDA_ORT_PROVIDERS = 'cpu';

import { startDaemon } from '../dist/server.js';
import { resetSubcircuitStore } from '../dist/tools/subcircuitStore.js';
import { resetLessonSkillStore } from '../dist/tools/lessonSkillStore.js';
import { resetPartsMemoryService } from '../dist/tools/partsMemoryService.js';
import {
  clearServerElectricalEvidence,
  closeWorkflowResources,
} from '../dist/tools/workflowService.js';
import { shutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const NM_PER_MIL = 25400;

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // ignore Windows temp-handle races
  }
}

function makePart({
  id,
  ref,
  name = '',
  xMm,
  yMm,
  wMm,
  hMm,
  rotation = 0,
  layer = 1,
  fixed = false,
  addIntoBom = true,
  pins,
}) {
  const xNm = Math.round(xMm * 1e6);
  const yNm = Math.round(yMm * 1e6);
  const hw = Math.round((wMm * 1e6) / 2);
  const hh = Math.round((hMm * 1e6) / 2);
  const bounds = { minXNm: xNm - hw, minYNm: yNm - hh, maxXNm: xNm + hw, maxYNm: yNm + hh };
  return {
    id,
    ref,
    name,
    xNm,
    yNm,
    layer,
    rotation,
    fixed,
    addIntoBom,
    frame: bounds,
    bounds,
    pins: pins.map((p, idx) => {
      const pxNm = xNm + Math.round((p.dxMm ?? 0) * 1e6);
      const pyNm = yNm + Math.round((p.dyMm ?? 0) * 1e6);
      return {
        id: `${id}_p${idx + 1}`,
        number: String(p.number),
        net: p.net,
        layer: p.layer ?? layer,
        xNm: pxNm,
        yNm: pyNm,
        bounds: {
          minXNm: pxNm - 250_000,
          minYNm: pyNm - 250_000,
          maxXNm: pxNm + 250_000,
          maxYNm: pyNm + 250_000,
        },
      };
    }),
  };
}

/**
 * Builds the 2-module V4 board scene:
 *  - mod_ic_star (ic_star): U1, C1, R1
 *  - mod_bpf_array (hybrid_bank): U9, U10, L4, L6, C32, C33 + DNP L3, L5
 */
function buildFullChainBoardScene({ projectUuid, pcbUuid }) {
  return {
    target: { project: projectUuid, pcb: pcbUuid, tab: 'tab-v6-fullchain' },
    selected: [],
    outlineId: 'outline-v6-fullchain',
    board: { minXNm: 0, minYNm: 0, maxXNm: 140_000_000, maxYNm: 100_000_000 },
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
      { id: 3, name: 'Inner1_GND', signal: false },
      { id: 4, name: 'Inner2_PWR', signal: false },
    ],
    silk: [],
    obstacles: [],
    parts: [
      // --- Module 1: mod_ic_star (U1, C1, R1) ---
      makePart({
        id: 'p_u1',
        ref: 'U1',
        name: 'STM32F407_MCU',
        xMm: 108,
        yMm: 52,
        wMm: 10.0,
        hMm: 10.0,
        pins: [
          { number: '1', net: 'BPF_OUT', dxMm: -5.0, dyMm: 1.5 },
          { number: '2', net: 'A5V', dxMm: -5.0, dyMm: -2.0 },
          { number: '3', net: 'GND', dxMm: 5.0, dyMm: -2.0 },
          { number: '4', net: 'CTRL_EN', dxMm: 5.0, dyMm: 2.0 },
        ],
      }),
      makePart({
        id: 'p_c1',
        ref: 'C1',
        name: '100nF 0402',
        xMm: 93,
        yMm: 67,
        wMm: 1.2,
        hMm: 0.7,
        pins: [
          { number: '1', net: 'A5V', dxMm: -0.45, dyMm: 0 },
          { number: '2', net: 'GND', dxMm: 0.45, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_r1',
        ref: 'R1',
        name: '10k 0402',
        xMm: 122,
        yMm: 67,
        wMm: 1.2,
        hMm: 0.7,
        pins: [
          { number: '1', net: 'CTRL_EN', dxMm: -0.45, dyMm: 0 },
          { number: '2', net: 'A5V', dxMm: 0.45, dyMm: 0 },
        ],
      }),

      // --- Module 2: mod_bpf_array (U9, U10, L4, L6, C32, C33 + DNP L3, L5) ---
      makePart({
        id: 'p_u9',
        ref: 'U9',
        name: 'SN74CBT3253 TSSOP-16',
        xMm: 36,
        yMm: 78,
        wMm: 6.4,
        hMm: 5.2,
        pins: [
          { number: '7', net: 'ANT', dxMm: 0, dyMm: 2.2 },
          { number: '10', net: 'TOR1_IN', dxMm: -2.6, dyMm: 1.3 },
          { number: '11', net: 'TOR2_IN', dxMm: -2.6, dyMm: 0.3 },
          { number: '16', net: 'A5V', dxMm: 2.6, dyMm: -1.8 },
          { number: '8', net: 'AGND', dxMm: 2.6, dyMm: 1.8 },
        ],
      }),
      makePart({
        id: 'p_u10',
        ref: 'U10',
        name: 'SN74CBT3253 TSSOP-16',
        xMm: 36,
        yMm: 28,
        wMm: 6.4,
        hMm: 5.2,
        pins: [
          { number: '7', net: 'BPF_OUT', dxMm: 0, dyMm: -2.2 },
          { number: '6', net: 'TOR1_OUT', dxMm: -2.6, dyMm: -1.3 },
          { number: '5', net: 'TOR2_OUT', dxMm: -2.6, dyMm: -0.3 },
          { number: '16', net: 'A5V', dxMm: 2.6, dyMm: 1.8 },
          { number: '8', net: 'AGND', dxMm: 2.6, dyMm: -1.8 },
        ],
      }),
      makePart({
        id: 'p_l4',
        ref: 'L4',
        name: 'T50-2',
        xMm: 18,
        yMm: 58,
        wMm: 13.0,
        hMm: 7.0,
        pins: [
          { number: '1', net: 'TOR1_IN', dxMm: -5.0, dyMm: 0 },
          { number: '2', net: 'TOR1_MID', dxMm: 5.0, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_c32',
        ref: 'C32',
        name: '100pF 0603',
        xMm: 18,
        yMm: 42,
        wMm: 2.0,
        hMm: 1.2,
        pins: [
          { number: '1', net: 'TOR1_MID', dxMm: -0.7, dyMm: 0 },
          { number: '2', net: 'TOR1_OUT', dxMm: 0.7, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_l6',
        ref: 'L6',
        name: 'T50-2',
        xMm: 54,
        yMm: 58,
        wMm: 13.0,
        hMm: 7.0,
        pins: [
          { number: '1', net: 'TOR2_IN', dxMm: -5.0, dyMm: 0 },
          { number: '2', net: 'TOR2_MID', dxMm: 5.0, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_c33',
        ref: 'C33',
        name: '100pF 0603',
        xMm: 54,
        yMm: 42,
        wMm: 2.0,
        hMm: 1.2,
        pins: [
          { number: '1', net: 'TOR2_MID', dxMm: -0.7, dyMm: 0 },
          { number: '2', net: 'TOR2_OUT', dxMm: 0.7, dyMm: 0 },
        ],
      }),
      // DNP compatible alternate inductors (addIntoBom: false)
      makePart({
        id: 'p_l3',
        ref: 'L3',
        name: '0805 DNP_ALT',
        xMm: 24,
        yMm: 52,
        wMm: 2.4,
        hMm: 1.5,
        addIntoBom: false,
        pins: [
          { number: '1', net: 'TOR1_IN', dxMm: -0.9, dyMm: 0 },
          { number: '2', net: 'TOR1_MID', dxMm: 0.9, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_l5',
        ref: 'L5',
        name: '0805 DNP_ALT',
        xMm: 48,
        yMm: 52,
        wMm: 2.4,
        hMm: 1.5,
        addIntoBom: false,
        pins: [
          { number: '1', net: 'TOR2_IN', dxMm: -0.9, dyMm: 0 },
          { number: '2', net: 'TOR2_MID', dxMm: 0.9, dyMm: 0 },
        ],
      }),
    ],
  };
}

/**
 * Simulated JLCEDA Pro canvas backed by REAL disk capture.iife.js & apply.iife.js bundles!
 */
function createRealIifeSimulatedCanvas(initialScene, sessionId = 'sess-v6-canvas') {
  const simCanvas = structuredClone(initialScene);
  let simDocRev = 1;
  let simGroupSnap = null;
  let simGroupSeq = 0;
  const stats = {
    captureCalls: 0,
    applyCalls: 0,
    modifyCalls: 0,
    commitCalls: 0,
  };

  const toBbox = (b) => ({
    left: b.minXNm / NM_PER_MIL,
    right: b.maxXNm / NM_PER_MIL,
    bottom: b.minYNm / NM_PER_MIL,
    top: b.maxYNm / NM_PER_MIL,
  });
  const rotPt = (pt, origin, dx, dy, turn) => {
    const x = pt.xNm - origin.xNm;
    const y = pt.yNm - origin.yNm;
    const u = origin.xNm + dx;
    const v = origin.yNm + dy;
    if (turn === 90) return { xNm: u - y, yNm: v + x };
    if (turn === 180) return { xNm: u - x, yNm: v - y };
    if (turn === 270) return { xNm: u + y, yNm: v - x };
    return { xNm: pt.xNm + dx, yNm: pt.yNm + dy };
  };
  const rotBox = (b, origin, dx, dy, turn) => {
    const a = rotPt({ xNm: b.minXNm, yNm: b.minYNm }, origin, dx, dy, turn);
    const z = rotPt({ xNm: b.maxXNm, yNm: b.maxYNm }, origin, dx, dy, turn);
    return {
      minXNm: Math.min(a.xNm, z.xNm),
      maxXNm: Math.max(a.xNm, z.xNm),
      minYNm: Math.min(a.yNm, z.yNm),
      maxYNm: Math.max(a.yNm, z.yNm),
    };
  };

  const makeHandle = (p) => ({
    getState_PrimitiveId: () => p.id,
    getState_Designator: () => p.ref,
    getState_Name: () => p.name ?? '',
    getState_ManufacturerId: () => p.name ?? '',
    getState_Layer: () => p.layer,
    getState_Rotation: () => p.rotation,
    getState_PrimitiveLock: () => Boolean(p.fixed),
    getState_X: () => p.xNm / NM_PER_MIL,
    getState_Y: () => p.yNm / NM_PER_MIL,
    getState_AddIntoBom: () => (typeof p.addIntoBom === 'boolean' ? p.addIntoBom : true),
    getState_UniqueId: () => p.uniqueId ?? '',
    getState_Pads: () => p.pins.map((pin) => ({ primitiveId: pin.id, padNumber: pin.number, net: pin.net })),
  });

  const simEda = {
    dmt_SelectControl: {
      async getCurrentDocumentInfo() {
        return {
          documentType: 3,
          parentProjectUuid: simCanvas.target.project,
          uuid: simCanvas.target.pcb,
          tabId: simCanvas.target.tab,
        };
      },
    },
    dmt_Pcb: {
      async getCurrentPcbInfo() {
        return { uuid: simCanvas.target.pcb, parentProjectUuid: simCanvas.target.project };
      },
    },
    pcb_SelectControl: {
      async getAllSelectedPrimitives_PrimitiveId() {
        return simCanvas.selected.slice();
      },
    },
    pcb_Layer: {
      async getAllLayers() {
        return (simCanvas.copperLayers ?? []).map((l) => ({
          id: l.id,
          name: l.name,
          type: l.signal ? 'SIGNAL' : 'PLANE',
          layerStatus: 1,
        }));
      },
    },
    sys_FileManager: {
      async getDocumentSource() {
        const lines = [
          `{"type":"DOCHEAD"}||${JSON.stringify({ uuid: simCanvas.target.pcb, docType: 'PCB', rev: simDocRev })}|`,
        ];
        for (const p of simCanvas.parts) {
          lines.push(
            `{"type":"COMPONENT","id":${JSON.stringify(p.id)}}||${JSON.stringify({
              groupId: 0,
              partitionId: '',
              locked: Boolean(p.fixed),
              x: p.xNm,
              y: p.yNm,
              rot: p.rotation,
              attrs: { 'Group ID': '', 'Reuse Block': '', DeviceName: JSON.stringify({ name: p.name ?? '' }) },
            })}|`,
          );
        }
        return lines.join('\n');
      },
    },
    pcb_PrimitivePolyline: {
      async getAll(_net, layerId) {
        if (layerId !== 11) return [];
        const b = simCanvas.board;
        return [
          {
            getState_PrimitiveId: () => simCanvas.outlineId,
            getState_LineWidth: () => 0,
            getState_Polygon: () => ({
              getSource: () => [
                'R',
                b.minXNm / NM_PER_MIL,
                b.maxYNm / NM_PER_MIL,
                (b.maxXNm - b.minXNm) / NM_PER_MIL,
                (b.maxYNm - b.minYNm) / NM_PER_MIL,
                0,
                0,
              ],
            }),
          },
        ];
      },
    },
    pcb_Primitive: {
      async findPrimitives() {
        const items = [
          {
            primitiveId: simCanvas.outlineId,
            type: 'Polyline',
            layerId: 11,
            locked: false,
            bbox: toBbox(simCanvas.board),
          },
        ];
        for (const p of simCanvas.parts) {
          items.push({
            primitiveId: p.id,
            type: 'Component',
            layerId: p.layer,
            locked: Boolean(p.fixed),
            bbox: toBbox(p.frame),
          });
          for (const pin of p.pins) {
            items.push({
              primitiveId: p.id + pin.id,
              componentId: p.id,
              type: 'ComponentPad',
              layerId: pin.layer,
              locked: false,
              net: pin.net,
              bbox: toBbox(pin.bounds),
            });
          }
        }
        return { total: items.length, items, hasMore: false, nextCursor: undefined };
      },
    },
    pcb_PrimitiveComponent: {
      async getAll() {
        return simCanvas.parts.map(makeHandle);
      },
      async get(id) {
        const found = simCanvas.parts.find((p) => p.id === id);
        return found ? makeHandle(found) : null;
      },
      async modify(id, patch) {
        const p = simCanvas.parts.find((item) => item.id === id);
        if (!p) throw new Error(`Component not found: ${id}`);
        const newXNm = Math.round(patch.x * NM_PER_MIL);
        const newYNm = Math.round(patch.y * NM_PER_MIL);
        const dx = newXNm - p.xNm;
        const dy = newYNm - p.yNm;
        const turn = patch.rotation !== undefined ? (((patch.rotation - p.rotation) % 360) + 360) % 360 : 0;
        const origin = { xNm: p.xNm, yNm: p.yNm };
        p.frame = rotBox(p.frame, origin, dx, dy, turn);
        p.bounds = rotBox(p.bounds, origin, dx, dy, turn);
        p.pins = p.pins.map((pin) => ({
          ...pin,
          ...rotPt(pin, origin, dx, dy, turn),
          bounds: rotBox(pin.bounds, origin, dx, dy, turn),
        }));
        p.xNm = newXNm;
        p.yNm = newYNm;
        if (patch.rotation !== undefined) p.rotation = ((patch.rotation % 360) + 360) % 360;
        simDocRev += 1;
        stats.modifyCalls += 1;
        return true;
      },
    },
    pcb_Document: {
      async beginCommandGroup() {
        simGroupSnap = structuredClone(simCanvas.parts);
        simGroupSeq += 1;
        return { groupId: `sim-grp-${simGroupSeq}` };
      },
      async commitCommandGroup() {
        simGroupSnap = null;
        stats.commitCalls += 1;
        return true;
      },
      async rollbackCommandGroup() {
        if (simGroupSnap) {
          simCanvas.parts = simGroupSnap;
          simGroupSnap = null;
        }
        return true;
      },
    },
  };

  const cliOverride = {
    async callCliCommand(cmd, input) {
      if (cmd === 'session.list') {
        return [{ sessionId, status: 'alive', headless: false, title: 'JLCEDA Pro (v6 fullchain)' }];
      }
      if (cmd === 'invoke') {
        const code = String(input?.code ?? '');
        if (code.includes('piLayout.capture')) stats.captureCalls += 1;
        if (code.includes('piLayout.apply')) stats.applyCalls += 1;
        const fn = new AsyncFunction('eda', '__CLI__', code);
        return await fn(simEda, { args: input?.args });
      }
      throw new Error(`Unexpected CLI command: ${cmd}`);
    },
  };

  return { cliOverride, simCanvas, stats, sessionId };
}

test('L1 Full-Chain SCH-to-PCB End-to-End Smoke Test (S1->S2->S4->P1->P2[2A+2B]->P3->P4 + strictAgentIdentity RBAC)', async (t) => {
  const savedEnvKeys = [
    'EDA_PORT',
    'PI_CODING_AGENT_DIR',
    'EDA_STRICT_AGENT_IDENTITY',
    'EDA_DAEMON_URL',
    'PINION_UI_URL',
    'EDA_AGENT_ROLE',
    'EDA_SESSION_ID',
    'EDA_IDENTITY_TOKEN',
    'EDA_TARGET_PAGE',
    'EDA_MODULE_ID',
    'EDA_DISPATCH_EPOCH',
  ];
  const savedEnv = Object.fromEntries(savedEnvKeys.map((k) => [k, process.env[k]]));

  const tmpWs = makeTmpDir('v6-fullchain-ws-');
  const tmpPi = makeTmpDir('v6-fullchain-pi-');
  const activeLoaders = [];
  let loaderSeq = 0;
  let toolCallSeq = 0;
  let daemon;

  const projectUuid = 'proj-v6-fullchain';
  const pcbUuid = 'pcb-v6-fullchain';
  const boardRevision = 'rev-v6-1';
  const boardIdentity = {
    workspacePath: tmpWs,
    projectUuid,
    pcbUuid,
    boardRevision,
  };

  const boardScene = buildFullChainBoardScene({ projectUuid, pcbUuid });
  const canvas = createRealIifeSimulatedCanvas(boardScene, 'sess-v6-canvas');

  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    delete process.env.EDA_STRICT_AGENT_IDENTITY;

    closeWorkflowResources({ force: true });
    clearServerElectricalEvidence();
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();

    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: canvas.cliOverride,
    });
    const baseUrl = `http://127.0.0.1:${daemon.port}`;

    const requestJson = async (method, urlPath, body, headers = {}) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = { raw: rawText };
      }
      return { status: res.status, data, rawText };
    };

    // Helper: load a fresh isolated module instance of REAL packages/agent-assets/extensions/eda-tools/index.ts
    // with distinct role/session/token/scope environment bindings.
    const loadRoleExtension = async ({
      role,
      sessionId,
      identityToken,
      targetPage,
      moduleId,
      dispatchEpoch,
    }) => {
      const patch = {
        EDA_DAEMON_URL: baseUrl,
        PINION_UI_URL: baseUrl,
        EDA_AGENT_ROLE: role,
        EDA_SESSION_ID: sessionId ?? '',
        EDA_IDENTITY_TOKEN: identityToken ?? '',
        EDA_TARGET_PAGE: targetPage ?? '',
        EDA_MODULE_ID: moduleId ?? '',
        EDA_DISPATCH_EPOCH: dispatchEpoch !== undefined ? String(dispatchEpoch) : '',
      };
      const prev = Object.fromEntries(Object.keys(patch).map((k) => [k, process.env[k]]));
      for (const [k, v] of Object.entries(patch)) {
        if (v) process.env[k] = v;
        else delete process.env[k];
      }
      try {
        const ns = `v6-fc-${role}-${sessionId || 'anon'}-${++loaderSeq}`;
        const loader = register({ namespace: ns });
        activeLoaders.push(loader);
        await loader.import('../../agent-assets/extensions/eda-tools/offload.ts', import.meta.url);
        await loader.import('../../agent-assets/extensions/eda-tools/interactiveSlim.ts', import.meta.url);
        await loader.import('../../agent-assets/extensions/eda-tools/schSlim.ts', import.meta.url);
        await loader.import('../../agent-assets/extensions/eda-tools/schBlocks.ts', import.meta.url);
        await loader.import('../../agent-assets/extensions/eda-tools/schScriptAgent.ts', import.meta.url);
        const mod = await loader.import(
          '../../agent-assets/extensions/eda-tools/index.ts',
          import.meta.url,
        );
        const extFn = typeof mod.default === 'function' ? mod.default : mod.default?.default;
        const buildIdentityHeaders = mod.buildIdentityHeaders ?? mod.default?.buildIdentityHeaders;
        assert.equal(typeof extFn, 'function', `eda-tools/index.ts default export must be a function for ${role}`);
        assert.equal(typeof buildIdentityHeaders, 'function', `buildIdentityHeaders must be exported for ${role}`);
        const tools = new Map();
        let activeTools = [];
        const pi = {
          registerTool(def) {
            tools.set(def.name, def);
            activeTools.push(def.name);
          },
          on() {},
          getActiveTools: () => activeTools.slice(),
          setActiveTools: (next) => {
            activeTools = next.slice();
          },
        };
        extFn(pi);
        const callTool = async (name, params = {}, cwd = tmpWs) => {
          const def = tools.get(name);
          assert.ok(
            def,
            `Role "${role}" (${sessionId}) missing tool "${name}". Registered: ${[...tools.keys()].join(', ')}`,
          );
          const result = await def.execute(`tc-${++toolCallSeq}`, params, undefined, undefined, { cwd });
          const text = result?.content?.[0]?.text ?? '';
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = { raw: text };
          }
          return {
            result,
            isError: Boolean(result?.isError),
            data: result?.details ?? parsed,
            parsed,
            text,
          };
        };
        return {
          role,
          sessionId,
          identityToken,
          tools,
          callTool,
          buildIdentityHeaders,
        };
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };

    const registerRole = async (payload) => {
      const res = await requestJson('POST', '/api/agent/identity/register', payload, {
        'x-eda-control-secret': daemon.controlSecret,
      });
      assert.equal(res.status, 200, `registerRole failed for ${JSON.stringify(payload)}: ${JSON.stringify(res.data)}`);
      return res.data;
    };

    // ========================================================================
    // STAGE 0 — Control Secret Gate, All-Role Identity Confirmation & Anti-Spoof Adversarial Gate
    // ========================================================================
    const agents = {};
    await t.test('Stage 0: control-secret gate, all-8-role eda_agent_whoami & 7 anti-spoof 403 attacks', async () => {
    // 0a. /api/agent/identity/register WITHOUT x-eda-control-secret MUST return 403 control_secret_required
    const regNoSecret = await requestJson('POST', '/api/agent/identity/register', {
      sessionId: 'sess-unauth-0',
      role: 'orchestrator',
    });
    assert.equal(regNoSecret.status, 403);
    assert.equal(regNoSecret.data.code, 'control_secret_required');

    // 0b. Register signed tokens for ALL 8 canonical roles (with 2 scoped pcb_layout instances)
    const roleSpecs = [
      { key: 'orchestrator', sessionId: 'sess-s1-orch', role: 'orchestrator', expectedStage: 'S1', cwd: tmpWs },
      { key: 'selection', sessionId: 'sess-s2-sel', role: 'selection', expectedStage: 'S2', cwd: tmpWs },
      {
        key: 'script',
        sessionId: 'sess-s3-script',
        role: 'script',
        expectedStage: 'S3',
        cwd: tmpWs,
        targetPage: 'Power',
      },
      { key: 'audit', sessionId: 'sess-s4-audit', role: 'audit', expectedStage: 'S4', cwd: tmpWs },
      { key: 'pcb_handoff', sessionId: 'sess-s4-handoff', role: 'pcb_handoff', expectedStage: 'S4', cwd: tmpWs },
      { key: 'pcb_floorplan', sessionId: 'sess-p1-fp', role: 'pcb_floorplan', expectedStage: 'P1-P3', cwd: tmpWs },
      {
        key: 'pcb_layout_star',
        sessionId: 'sess-p2-star',
        role: 'pcb_layout',
        expectedStage: 'P2',
        cwd: tmpWs,
        moduleId: 'mod_ic_star',
        dispatchEpoch: 1,
      },
      {
        key: 'pcb_layout_bpf_e1',
        sessionId: 'sess-p2-bpf-e1',
        role: 'pcb_layout',
        expectedStage: 'P2',
        cwd: tmpWs,
        moduleId: 'mod_bpf_array',
        dispatchEpoch: 1,
      },
      { key: 'pcb_review', sessionId: 'sess-p4-review', role: 'pcb_review', expectedStage: 'P4', cwd: tmpWs },
    ];

    for (const spec of roleSpecs) {
      const reg = await registerRole({
        sessionId: spec.sessionId,
        role: spec.role,
        cwd: spec.cwd,
        ...(spec.targetPage ? { targetPage: spec.targetPage } : {}),
        ...(spec.moduleId ? { moduleId: spec.moduleId } : {}),
        ...(spec.dispatchEpoch !== undefined ? { dispatchEpoch: spec.dispatchEpoch } : {}),
      });
      const ext = await loadRoleExtension({
        role: spec.role,
        sessionId: spec.sessionId,
        identityToken: reg.identityToken,
        targetPage: spec.targetPage,
        moduleId: spec.moduleId,
        dispatchEpoch: spec.dispatchEpoch,
      });
      agents[spec.key] = { ...spec, ...ext, reg };

      // Invoke REAL eda_agent_whoami tool handler for EVERY role
      const who = await ext.callTool('eda_agent_whoami');
      assert.equal(who.isError, false, `eda_agent_whoami failed for ${spec.key}: ${who.text}`);
      assert.equal(who.data.ok, true);
      assert.equal(who.data.verified, true, `whoami verified must be true for ${spec.key}`);
      assert.equal(who.data.authMode, 'signed_token');
      assert.equal(who.data.role, spec.role);
      assert.equal(who.data.canonicalStage, spec.expectedStage);
      assert.equal(who.data.sessionId, spec.sessionId);
      if (spec.targetPage) assert.equal(who.data.boundTargetPage, spec.targetPage);
      if (spec.moduleId) assert.equal(who.data.boundModuleId, spec.moduleId);
      if (spec.dispatchEpoch !== undefined) assert.equal(who.data.boundDispatchEpoch, spec.dispatchEpoch);

      const ragHealth = who.data.runtimeHealth?.distilledRag;
      assert.ok(ragHealth, `missing distilledRag health for ${spec.key}`);
      assert.equal(ragHealth.verifiedZeroCompetitor, true);
      assert.equal(ragHealth.competitorHits, 0);
      assert.ok(ragHealth.schemesCount >= 800, `expected schemesCount >= 800, got ${ragHealth.schemesCount}`);
      assert.ok(ragHealth.submodulesCount >= 800, `expected submodulesCount >= 800, got ${ragHealth.submodulesCount}`);
    }

    // 0c. Adversarial RBAC & Anti-Spoof Checks (ALL MUST fail with 403!)
    // (1) Anonymous request to /api/eda/pcb/gate/status under strictAgentIdentity:true -> 403 missing_agent_identity
    const anonGate = await requestJson('GET', '/api/eda/pcb/gate/status');
    assert.equal(anonGate.status, 403);
    assert.equal(anonGate.data.code, 'missing_agent_identity');

    // (2) selection trying to call /api/eda/rpc (mutate) or /api/eda/pcb/floorplan/draft -> 403 role_forbidden
    const selRpcMutate = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', method: 'sch_PrimitiveWire.create', args: [] },
      agents.selection.buildIdentityHeaders(),
    );
    assert.equal(selRpcMutate.status, 403);
    assert.equal(selRpcMutate.data.code, 'role_forbidden');

    const selFloorplanDraft = await requestJson(
      'POST',
      '/api/eda/pcb/floorplan/draft',
      { cwd: tmpWs, identity: boardIdentity },
      agents.selection.buildIdentityHeaders(),
    );
    assert.equal(selFloorplanDraft.status, 403);
    assert.equal(selFloorplanDraft.data.code, 'role_forbidden');

    // (3) selection token sending spoofed x-eda-agent-role: script OR body.role: "script" -> 403 role_spoof_detected
    const spoofHeader = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': agents.selection.identityToken,
      'x-eda-agent-role': 'script',
    });
    assert.equal(spoofHeader.status, 403);
    assert.equal(spoofHeader.data.code, 'role_spoof_detected');

    const spoofBody = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', role: 'script', method: 'sch_PrimitiveWire.create', args: [] },
      { 'x-eda-identity-token': agents.selection.identityToken },
    );
    assert.equal(spoofBody.status, 403);
    assert.equal(spoofBody.data.code, 'role_spoof_detected');

    // (4) Registered selection sessionId omitting x-eda-identity-token -> 403 role_spoof_detected
    const omitToken = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-session-id': agents.selection.sessionId,
      'x-eda-agent-role': 'selection',
    });
    assert.equal(omitToken.status, 403);
    assert.equal(omitToken.data.code, 'role_spoof_detected');

    // (5) pcb_layout trying to call lock_floorplan -> 403 role_forbidden (via real eda_pcb_gate tool!)
    const layoutLockAttempt = await agents.pcb_layout_star.callTool('eda_pcb_gate', {
      action: 'lock_floorplan',
      identity: boardIdentity,
      workOrders: [],
    });
    assert.equal(layoutLockAttempt.isError, true);
    assert.equal(layoutLockAttempt.data.status, 403);
    assert.equal(layoutLockAttempt.data.code, 'role_forbidden');

    // (6) Any role trying action: "record_verified_workorders" -> 403 forbidden_internal_action
    const internalActionHttp = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { identity: boardIdentity, action: 'record_verified_workorders', workOrders: [] },
      agents.pcb_floorplan.buildIdentityHeaders(),
    );
    assert.equal(internalActionHttp.status, 403);
    assert.equal(internalActionHttp.data.code, 'forbidden_internal_action');

    // Also confirm eda_pcb_gate tool itself rejects record_verified_workorders
    const internalActionTool = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'record_verified_workorders',
      identity: boardIdentity,
      workOrders: [],
    });
    assert.equal(internalActionTool.isError, true);
    assert.equal(internalActionTool.data.code, 'forbidden_internal_action');

    // (7) pcb_layout bound to mod_ic_star (epoch=1) calling eda_pcb_passive_array_plan or
    //     eda_pcb_ticket_context for mod_bpf_array or epoch=2 -> 403 module_scope_violation!
    const crossModPassive = await agents.pcb_layout_star.callTool('eda_pcb_passive_array_plan', {
      identity: boardIdentity,
      moduleId: 'mod_bpf_array',
      dispatchEpoch: 1,
      workOrder: {
        moduleId: 'mod_bpf_array',
        archetype: 'hybrid_bank',
        refs: ['U9', 'U10'],
        dnpRefs: [],
        regionBox: { minXMm: 0, minYMm: 0, maxXMm: 60, maxYMm: 60 },
        boundaryPorts: [],
        subUnits: [],
        layoutGuidelines: [],
      },
      parts: [],
    });
    assert.equal(crossModPassive.isError, true);
    assert.equal(crossModPassive.data.status, 403);
    assert.equal(crossModPassive.data.code, 'module_scope_violation');

    const crossEpochPassive = await agents.pcb_layout_star.callTool('eda_pcb_passive_array_plan', {
      identity: boardIdentity,
      moduleId: 'mod_ic_star',
      dispatchEpoch: 2,
      workOrder: {
        moduleId: 'mod_ic_star',
        archetype: 'ic_star',
        refs: ['U1'],
        dnpRefs: [],
        regionBox: { minXMm: 80, minYMm: 20, maxXMm: 135, maxYMm: 80 },
        boundaryPorts: [],
        subUnits: [],
        layoutGuidelines: [],
      },
      parts: [],
    });
    assert.equal(crossEpochPassive.isError, true);
    assert.equal(crossEpochPassive.data.status, 403);
    assert.equal(crossEpochPassive.data.code, 'module_scope_violation');

    const crossModTicketCtx = await agents.pcb_layout_star.callTool('eda_pcb_ticket_context', {
      identity: boardIdentity,
      moduleId: 'mod_bpf_array',
      dispatchEpoch: 1,
    });
    assert.equal(crossModTicketCtx.isError, true);
    assert.equal(crossModTicketCtx.data.status, 403);
    assert.equal(crossModTicketCtx.data.code, 'module_scope_violation');

    const crossEpochTicketCtx = await agents.pcb_layout_star.callTool('eda_pcb_ticket_context', {
      identity: boardIdentity,
      moduleId: 'mod_ic_star',
      dispatchEpoch: 2,
    });
    assert.equal(crossEpochTicketCtx.isError, true);
    assert.equal(crossEpochTicketCtx.data.status, 403);
    assert.equal(crossEpochTicketCtx.data.code, 'module_scope_violation');
    });

    // ========================================================================
    // STAGE S1 (orchestrator) — Distilled RAG Scheme Recall + Plan Persistence
    // ========================================================================
    await t.test('Stage S1 (orchestrator): search_design_schemes recalls dcdc_buck_boost_0627 + update_plan', async () => {
    const schemeRes = await agents.orchestrator.callTool('search_design_schemes', {
      query: 'buck converter',
      domain: 'power',
      limit: 10,
      hybrid: false,
    });
    assert.equal(schemeRes.isError, false, `search_design_schemes failed: ${schemeRes.text}`);
    assert.equal(schemeRes.data.ok, true);
    const buckHit = (schemeRes.data.hits ?? []).find((h) => h.id === 'dcdc_buck_boost_0627');
    assert.ok(
      buckHit,
      `Expected dcdc_buck_boost_0627 in buck converter scheme search hits, got: ${(schemeRes.data.hits ?? []).map((h) => h.id).join(', ')}`,
    );
    assert.equal(buckHit.domain, 'power');

    const planYaml = [
      'project: "V6-FullChain-RF-SDR-Board"',
      'version: 1',
      'tasks:',
      '  - id: T1-power',
      '    title: "MCU Star Core & 5V Rail Decoupling"',
      '    in_scope: ["U1 STM32F407", "C1 100nF", "R1 10k"]',
      '    out_of_scope: ["RF BPF bank"]',
      '    depends_on: []',
      '    gate_mode: after_selection_locked',
      '    status: selecting',
      '  - id: T2-bpf',
      '    title: "2-Channel HF Toroid BPF Bank"',
      '    in_scope: ["U9/U10 SN74CBT3253", "L4/L6 T50-2", "C32/C33 100pF", "DNP L3/L5"]',
      '    out_of_scope: ["MCU core"]',
      '    depends_on: ["T1-power"]',
      '    gate_mode: after_selection_locked',
      '    status: pending',
      '',
    ].join('\n');
    const planRes = await agents.orchestrator.callTool('update_plan', {
      plan_yaml: planYaml,
      plan_md: '# V6 Full-Chain RF SDR Board Plan\n\nTwo mutually exclusive modules: mod_ic_star & mod_bpf_array.\n',
    });
    assert.equal(planRes.isError, false, `update_plan failed: ${planRes.text}`);
    assert.equal(planRes.data.ok, true);
    assert.equal(fs.existsSync(path.join(tmpWs, '.eda-agent', 'plan.yaml')), true);
    });

    // ========================================================================
    // STAGE S2 (selection) — Circuit Artifact + Real Rust MNA Electrical Verify + Receipt Gate
    // ========================================================================
    await t.test('Stage S2 (selection): unreceipted candidate -> real Rust MNA PDN_Z11 -> receipt_verified=true', async () => {
    const circuitYaml = [
      'task_id: T1-power',
      'module: "MCU Star Core & 5V Power Decoupling"',
      'ports:',
      '  - name: A5V',
      '    dir: power',
      '    spec: "5.0V analog/digital supply rail"',
      '  - name: GND',
      '    dir: power',
      '    spec: "Reference ground"',
      '  - name: BPF_OUT',
      '    dir: in',
      '    spec: "RF BPF output into MCU ADC/IF"',
      'components:',
      '  - ref: U1',
      '    part: "STM32F407VGT6"',
      '    lcsc: "C12340"',
      '    eda_device_uuid: "uuid-stm32f407-v6"',
      '    pkg: "LQFP-100"',
      '    is_basic: false',
      '    pins:',
      '      "1": "BPF_OUT"',
      '      "2": "A5V"',
      '      "3": "GND"',
      '      "4": "CTRL_EN"',
      '  - ref: C1',
      '    part: "CL05B104KO5NNNC"',
      '    value: "100nF"',
      '    lcsc: "C1525"',
      '    pkg: "0402"',
      '    is_basic: true',
      '  - ref: R1',
      '    part: "0402WGF1002TCE"',
      '    value: "10k"',
      '    lcsc: "C25744"',
      '    pkg: "0402"',
      '    is_basic: true',
      'nets:',
      '  A5V: ["U1.2", "C1.1", "R1.2"]',
      '  GND: ["U1.3", "C1.2"]',
      '  CTRL_EN: ["U1.4", "R1.1"]',
      '  BPF_OUT: ["U1.1"]',
      '',
    ].join('\n');

    const designMd = [
      '# MCU Star Core & 5V Decoupling (T1-power)',
      '',
      'STM32F407 MCU core with 100nF local decoupling capacitor C1 and 10k pull-up R1 on CTRL_EN.',
      '',
    ].join('\n');

    // 2a. Selection submits circuit.yaml + design.md via real submit_artifact tool
    const selSubmit = await agents.selection.callTool('submit_artifact', {
      task_id: 'T1-power',
      circuit_yaml: circuitYaml,
      design_md: designMd,
      summary: 'Completed S2 selection for T1-power MCU star core',
      finalize: true,
    });
    assert.equal(selSubmit.isError, false, `selection submit_artifact failed: ${selSubmit.text}`);
    assert.equal(selSubmit.data.ok, true);
    assert.equal(selSubmit.data.status, 'selection_review');

    // Read canonicalized on-disk circuit.yaml hash for live LCSC part evidence binding
    const persistedCircuitPath = path.join(tmpWs, '.eda-agent', 'modules', 'T1-power', 'circuit.yaml');
    assert.equal(fs.existsSync(persistedCircuitPath), true);
    const persistedCircuitHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(persistedCircuitPath, 'utf8'))
      .digest('hex');

    const lcscEvidence = [
      {
        lcsc: 'C12340',
        verified: true,
        eda_device_uuid: 'uuid-stm32f407-v6',
        mpn: 'STM32F407VGT6',
        source: 'lcsc_api',
        contentHash: persistedCircuitHash,
        in_stock: true,
        stock: 420,
        verifiedAt: Date.now(),
      },
      {
        lcsc: 'C1525',
        verified: true,
        mpn: 'CL05B104KO5NNNC',
        source: 'lcsc_api',
        contentHash: persistedCircuitHash,
        in_stock: true,
        stock: 50000,
        verifiedAt: Date.now(),
      },
      {
        lcsc: 'C25744',
        verified: true,
        mpn: '0402WGF1002TCE',
        source: 'lcsc_api',
        contentHash: persistedCircuitHash,
        in_stock: true,
        stock: 80000,
        verifiedAt: Date.now(),
      },
    ];

    // 2b. Unreceipted submit_artifact (WITHOUT eda_sch_electrical_verify reportId) MUST stay candidate (receipt_verified=false)
    const unreceiptedSubmit = await agents.audit.callTool('submit_artifact', {
      audit_scope: 'page',
      task_id: 'T1-power',
      target_page: 'Power',
      verdict: 'pass',
      summary: 'Audit attempt before electrical verify receipt',
      report_md: '# Power Page Audit\nPending electrical verification receipt.\n',
      lcsc_verified_parts: lcscEvidence,
      finalize: true,
    });
    assert.equal(unreceiptedSubmit.isError, false, `unreceipted audit submit failed: ${unreceiptedSubmit.text}`);
    assert.equal(unreceiptedSubmit.data.ok, true);
    assert.equal(unreceiptedSubmit.data.modules_harvested?.length, 1);
    assert.equal(unreceiptedSubmit.data.modules_harvested[0].trust_level, 'candidate');
    assert.equal(unreceiptedSubmit.data.modules_harvested[0].receipt_verified, false);
    assert.ok(
      unreceiptedSubmit.data.modules_harvested[0].missingEvidence?.includes('electrical_report_missing'),
      `expected electrical_report_missing, got: ${JSON.stringify(unreceiptedSubmit.data.modules_harvested[0].missingEvidence)}`,
    );

    // 2c. Call REAL eda_sch_electrical_verify tool (invoking REAL Rust eda-core MNA PDN/LC AC sweep!)
    const elecVerify = await agents.selection.callTool('eda_sch_electrical_verify', {
      taskId: 'T1-power',
      template: 'lc_filter',
      params: {
        target: 'A5V_LC_FILTER',
        inductanceH: 1e-5,
        capacitanceF: 1e-6,
        loadResistanceOhm: 2.0,
        targetCutoffHz: { min: 40_000, max: 48_000 },
        maxPeakingDb: 1.0,
      },
      mna: {
        mode: 'PDN_Z11',
        p1: 1e4,
        p2: 1e8,
        p3: 24,
        elements: [
          { kind: 'R', id: 'R_VRM', n1: 'A5V', n2: 'N_LC', ohm: 0.15 },
          { kind: 'L', id: 'L_PDN', n1: 'N_LC', n2: '0', henry: 1e-6, rSerOhm: 0.08 },
          { kind: 'C', id: 'C_DEC1', n1: 'A5V', n2: '0', farad: 100e-9, esrOhm: 0.05, eslH: 0.5e-9 },
          { kind: 'R', id: 'R_LOAD', n1: 'A5V', n2: '0', ohm: 8.0 },
        ],
        ports: [{ idx: 1, nPos: 'A5V', nNeg: '0', z0Ohm: 50 }],
      },
      mnaSpecs: {
        pdnZ11: { maxImpedanceOhm: 20.0 },
      },
    });
    assert.equal(elecVerify.isError, false, `eda_sch_electrical_verify failed: ${elecVerify.text}`);
    assert.equal(elecVerify.data.ok, true);
    assert.equal(elecVerify.data.overallVerdict, 'PASS', `expected overallVerdict=PASS: ${elecVerify.text}`);
    assert.equal(elecVerify.parsed.tier2?.status, 'ok', `Real Rust eda-core MNA must succeed: ${elecVerify.text}`);
    assert.equal(elecVerify.parsed.tier2?.verdict, 'PASS', `Tier-2 Rust MNA PDN_Z11 must PASS: ${elecVerify.text}`);
    assert.equal(elecVerify.data.tier2Mna?.status, 'ok');
    assert.equal(elecVerify.data.tier2Evaluation?.verdict, 'PASS');
    const serverReportId = elecVerify.data.reportId;
    assert.ok(
      typeof serverReportId === 'string' && serverReportId.startsWith('elec_'),
      `expected server-issued reportId, got ${String(serverReportId)}`,
    );

    // 2d. Call REAL submit_artifact WITH that server-issued reportId -> upgrades to trust_level: "verified", receipt_verified: true!
    const receiptedSubmit = await agents.audit.callTool('submit_artifact', {
      audit_scope: 'page',
      task_id: 'T1-power',
      target_page: 'Power',
      verdict: 'pass',
      summary: 'Audit signoff with Rust MNA electrical receipt & live LCSC evidence',
      report_md: `# Power Page Audit\n\nVerified with server reportId \`${serverReportId}\`.\n`,
      electrical_report: serverReportId,
      lcsc_verified_parts: lcscEvidence,
      finalize: true,
    });
    assert.equal(receiptedSubmit.isError, false, `receipted submit_artifact failed: ${receiptedSubmit.text}`);
    assert.equal(receiptedSubmit.data.ok, true);
    assert.equal(receiptedSubmit.data.modules_harvested?.length, 1);
    assert.equal(
      receiptedSubmit.data.modules_harvested[0].trust_level,
      'verified',
      `expected verified trust_level, got: ${JSON.stringify(receiptedSubmit.data.modules_harvested[0])}`,
    );
    assert.equal(receiptedSubmit.data.modules_harvested[0].receipt_verified, true);
    });

    // ========================================================================
    // STAGE S4 (audit Unified SCH Signoff + PCB Handoff & pcb_handoff Alias)
    // ========================================================================
    let realLessonIds = [];
    let primaryLessonId = '';
    await t.test('Stage S4 (audit + pcb_handoff): pcb_* lesson search, eda_pcb_save_brief & mark_brief_ready', async () => {

    // 4a. audit calls real search_design_lessons with pcb_* stages -> verify normalization & real lesson_ids
    const lessonSearch = await agents.audit.callTool('search_design_lessons', {
      stages: ['pcb_floorplan', 'pcb_layout', 'pcb_review'],
      limit: 8,
      include_body: false,
    });
    assert.equal(lessonSearch.isError, false, `search_design_lessons failed: ${lessonSearch.text}`);
    assert.equal(lessonSearch.data.ok, true);
    const lessonHits = lessonSearch.data.lessons ?? lessonSearch.data.results ?? lessonSearch.data.hits ?? [];
    assert.ok(Array.isArray(lessonHits) && lessonHits.length > 0, `expected non-empty PCB lessons: ${lessonSearch.text}`);
    realLessonIds = lessonHits
      .map((item) => item?.lesson_id ?? item?.id ?? item?.lesson?.lesson_id)
      .filter((id) => typeof id === 'string' && id.trim().length > 0);
    assert.ok(realLessonIds.length > 0, `expected real lesson_ids in search results: ${lessonSearch.text}`);
    primaryLessonId = realLessonIds[0];

    // 4b. audit calls real eda_pcb_save_brief -> saves .eda-agent/pcb-brief.yaml with 2 mutually exclusive modules + real lesson_ids
    const pcbBriefYaml = [
      'schema_version: "pcb-brief/v1"',
      'source: "agent_contract"',
      'project_name: "V6-FullChain-RF-SDR-Board"',
      `pcb_id: "${pcbUuid}"`,
      'modules:',
      '  - id: mod_ic_star',
      '    name: "MCU Star Core"',
      '    role: "ic_star"',
      '    anchor_refs: ["U1"]',
      '    power_domains: ["A5V", "GND"]',
      `    summary: "MCU star core with decoupling; applies lessons: ${realLessonIds.slice(0, 2).join(', ')}"`,
      '  - id: mod_bpf_array',
      '    name: "HF Toroid BPF Hybrid Bank"',
      '    role: "hybrid_bank"',
      '    anchor_refs: ["U9", "U10"]',
      '    power_domains: ["A5V", "AGND"]',
      '    isolation_note: "rf_analog"',
      `    summary: "2-channel toroid BPF hybrid bank (DNP L3/L5 excluded); applies lessons: ${realLessonIds.slice(0, 2).join(', ')}"`,
      'nets:',
      '  - name: ANT',
      '    signal_class: analog_sensitive',
      '    priority: critical',
      '    module_ids: ["mod_bpf_array"]',
      '  - name: BPF_OUT',
      '    signal_class: analog_sensitive',
      '    priority: critical',
      '    module_ids: ["mod_bpf_array", "mod_ic_star"]',
      '  - name: A5V',
      '    signal_class: power_rail',
      '    priority: high',
      '    module_ids: ["mod_ic_star", "mod_bpf_array"]',
      '  - name: CTRL_EN',
      '    signal_class: reset_ctrl',
      '    priority: normal',
      '    module_ids: ["mod_ic_star"]',
      'decoupling_and_peripherals:',
      '  - ref: C1',
      '    value: "100nF"',
      '    role: decoupling',
      '    target_ic: U1',
      '    net: A5V',
      '    return_net: GND',
      '    priority_near: true',
      '    verified: true',
      '  - ref: R1',
      '    value: "10k"',
      '    role: pullup',
      '    target_ic: U1',
      '    net: CTRL_EN',
      '    return_net: A5V',
      '    verified: true',
      '  - ref: L4',
      '    value: "T50-2"',
      '    role: other',
      '    target_ic: U9',
      '    net: TOR1_IN',
      '    return_net: TOR1_MID',
      '    verified: true',
      '  - ref: C32',
      '    value: "100pF"',
      '    role: other',
      '    target_ic: U10',
      '    net: TOR1_MID',
      '    return_net: TOR1_OUT',
      '    verified: true',
      '  - ref: L6',
      '    value: "T50-2"',
      '    role: other',
      '    target_ic: U9',
      '    net: TOR2_IN',
      '    return_net: TOR2_MID',
      '    verified: true',
      '  - ref: C33',
      '    value: "100pF"',
      '    role: other',
      '    target_ic: U10',
      '    net: TOR2_MID',
      '    return_net: TOR2_OUT',
      '    verified: true',
      '  - ref: L3',
      '    value: "DNP_ALT"',
      '    role: other',
      '    target_ic: U9',
      '    net: TOR1_IN',
      '    return_net: TOR1_MID',
      '    dnp: true',
      '    verified: true',
      '  - ref: L5',
      '    value: "DNP_ALT"',
      '    role: other',
      '    target_ic: U9',
      '    net: TOR2_IN',
      '    return_net: TOR2_MID',
      '    dnp: true',
      '    verified: true',
      'pin_functions: []',
      'uncertain_items: []',
      `notes: "Injected real PCB design lessons: ${realLessonIds.slice(0, 3).join(', ')}"`,
      '',
    ].join('\n');

    const saveBriefRes = await agents.audit.callTool('eda_pcb_save_brief', {
      brief_yaml: pcbBriefYaml,
    });
    assert.equal(saveBriefRes.isError, false, `eda_pcb_save_brief failed: ${saveBriefRes.text}`);
    assert.equal(saveBriefRes.data.ok, true);
    assert.equal(fs.existsSync(path.join(tmpWs, '.eda-agent', 'pcb-brief.yaml')), true);
    assert.equal(saveBriefRes.data.summary?.modules, 2);

    // 4c. audit calls real eda_pcb_gate(mark_brief_ready) -> advances gate to brief-ready (p1_ready, briefReady=true)
    const briefHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(tmpWs, '.eda-agent', 'pcb-brief.yaml'), 'utf8'))
      .digest('hex');
    const markBriefRes = await agents.audit.callTool('eda_pcb_gate', {
      action: 'mark_brief_ready',
      identity: boardIdentity,
      boardRevision,
      payload: {
        briefReady: true,
        blockingDriftCount: 0,
        briefPath: '.eda-agent/pcb-brief.yaml',
        briefHash,
        lessonIds: realLessonIds.slice(0, 2),
      },
    });
    assert.equal(markBriefRes.isError, false, `mark_brief_ready failed: ${markBriefRes.text}`);
    assert.equal(markBriefRes.data.ok, true);
    assert.equal(markBriefRes.data.snapshot.briefReady, true);
    assert.equal(markBriefRes.data.snapshot.phase, 'p1_ready');

    // 4d. Verify pcb_handoff alias can cleanly read eda_pcb_gate(status) and search_design_schemes
    const handoffStatus = await agents.pcb_handoff.callTool('eda_pcb_gate', {
      action: 'status',
      identity: boardIdentity,
    });
    assert.equal(handoffStatus.isError, false);
    assert.equal(handoffStatus.data.ok, true);
    assert.equal(handoffStatus.data.snapshot.briefReady, true);

    const handoffSchemes = await agents.pcb_handoff.callTool('search_design_schemes', {
      query: 'buck converter',
      domain: 'power',
      limit: 5,
      hybrid: false,
    });
    assert.equal(handoffSchemes.isError, false);
    assert.equal(handoffSchemes.data.ok, true);
    assert.ok((handoffSchemes.data.hits ?? []).length > 0);
    });

    // ========================================================================
    // STAGE P1 (pcb_floorplan Mode 1 — Macro Neural Prior + Workorder Reconcile + Lock + Dispatch)
    // ========================================================================
    let starWo;
    let bpfWo;
    let starEpoch = 1;
    let bpfEpoch = 2;
    let layoutBpfAgent = agents.pcb_layout_bpf_e1;
    await t.test('Stage P1 (pcb_floorplan Mode 1): Macro draft, workorder_reconcile, lock_floorplan & concurrent dispatch_local', async () => {

    // 5a. start_floorplan
    const startFp = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'start_floorplan',
      identity: boardIdentity,
      boardRevision,
    });
    assert.equal(startFp.isError, false, `start_floorplan failed: ${startFp.text}`);
    assert.equal(startFp.data.snapshot.phase, 'p1_floorplan');

    // 5b. Real eda_pcb_floorplan_draft (live canvas capture + Macro ONNX CPU prior / Rust legalize)
    const draftRes = await agents.pcb_floorplan.callTool('eda_pcb_floorplan_draft', {
      session: canvas.sessionId,
      identity: boardIdentity,
      boardRevision,
      densityFactor: 5.5,
      moduleSpecs: {
        mod_ic_star: { archetype: 'ic_star' },
        mod_bpf_array: {
          archetype: 'hybrid_bank',
          rfKeepout: true,
          isolationDomain: 'rf_analog',
          boundaryPorts: [
            { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf', isolationGroup: 'rf_in', impedanceOhm: 50 },
            { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf', isolationGroup: 'rf_out', impedanceOhm: 50 },
            { net: 'A5V', edge: 'E', direction: 'in', signalClass: 'power_rail' },
          ],
        },
      },
      layoutGuidelines: [
        {
          lessonId: primaryLessonId,
          ruleSummary: 'Enforce star decoupling around U1 and 90-deg orthogonal T50-2 toroids with DNP L3/L5 excluded.',
          severity: 'must',
          stage: 'layout',
        },
      ],
    });
    assert.equal(draftRes.isError, false, `eda_pcb_floorplan_draft failed: ${draftRes.text}`);
    assert.equal(draftRes.data.ok, true);
    assert.equal(draftRes.data.baselineStatus, 'verified', `draft baseline not verified: ${draftRes.text}`);
    assert.equal(draftRes.data.lockable, true, `draft not lockable: ${JSON.stringify(draftRes.data.feasibilityIssues)}`);
    assert.equal(draftRes.data.workOrders?.length, 2);

    starWo = draftRes.data.workOrders.find((w) => w.moduleId === 'mod_ic_star');
    bpfWo = draftRes.data.workOrders.find((w) => w.moduleId === 'mod_bpf_array');
    assert.ok(starWo, 'Expected mod_ic_star workOrder');
    assert.ok(bpfWo, 'Expected mod_bpf_array workOrder');
    assert.equal(starWo.archetype, 'ic_star');
    assert.deepEqual([...starWo.refs].sort(), ['C1', 'R1', 'U1']);
    assert.equal(bpfWo.archetype, 'hybrid_bank');
    assert.deepEqual([...bpfWo.refs].sort(), ['C32', 'C33', 'L4', 'L6', 'U10', 'U9']);
    assert.ok(!bpfWo.refs.includes('L3') && !bpfWo.refs.includes('L5'), 'DNP L3/L5 must never enter active refs');
    assert.deepEqual([...bpfWo.dnpRefs].sort(), ['L3', 'L5']);

    // 5c. Real eda_pcb_workorder_reconcile for BOTH modules
    const recRes = await agents.pcb_floorplan.callTool('eda_pcb_workorder_reconcile', {
      identity: boardIdentity,
      boardRevision,
      workOrders: draftRes.data.workOrders,
      boardRefs: boardScene.parts.map((p) => ({
        ref: p.ref,
        widthMm: (p.bounds.maxXNm - p.bounds.minXNm) / 1e6,
        heightMm: (p.bounds.maxYNm - p.bounds.minYNm) / 1e6,
        dnp: p.addIntoBom === false,
        isToroid: p.name.includes('T50-2'),
      })),
      boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 },
    });
    assert.equal(recRes.isError, false, `eda_pcb_workorder_reconcile failed: ${recRes.text}`);
    assert.equal(recRes.data.ok, true);
    assert.equal(recRes.data.status, 'passed');
    assert.equal(recRes.data.partition?.valid, true);
    assert.ok(recRes.data.verifiedWorkOrders?.verifiedWorkOrdersHash);

    // 5d. lock_floorplan + concurrent dispatch_local for BOTH mod_ic_star & mod_bpf_array
    const lockRes = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'lock_floorplan',
      identity: boardIdentity,
      boardRevision,
      workOrders: draftRes.data.workOrders,
    });
    assert.equal(lockRes.isError, false, `lock_floorplan failed: ${lockRes.text}`);
    assert.equal(lockRes.data.snapshot.phase, 'p2_local_layout');

    const dispStar = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'dispatch_local',
      identity: boardIdentity,
      boardRevision,
      moduleId: 'mod_ic_star',
      payload: { lessonIds: [primaryLessonId] },
    });
    assert.equal(dispStar.isError, false, `dispatch_local(mod_ic_star) failed: ${dispStar.text}`);
    assert.equal(dispStar.data.actionResult.ok, true);
    starEpoch = dispStar.data.actionResult.dispatchEpoch;
    assert.equal(starEpoch, 1);

    const dispBpf = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'dispatch_local',
      identity: boardIdentity,
      boardRevision,
      moduleId: 'mod_bpf_array',
      payload: { lessonIds: [primaryLessonId] },
    });
    assert.equal(dispBpf.isError, false, `dispatch_local(mod_bpf_array) failed: ${dispBpf.text}`);
    assert.equal(dispBpf.data.actionResult.ok, true);
    bpfEpoch = dispBpf.data.actionResult.dispatchEpoch;
    assert.ok(Number.isInteger(bpfEpoch) && bpfEpoch >= 1, `expected positive integer dispatchEpoch, got ${bpfEpoch}`);
    assert.deepEqual(
      [...dispBpf.data.actionResult.activeModuleIds].sort(),
      ['mod_bpf_array', 'mod_ic_star'],
      'Both modules must run concurrently in p2_local_layout',
    );
    const snapAfterDisp = dispBpf.data.snapshot;
    assert.equal(snapAfterDisp.phase, 'p2_local_layout');
    for (const mid of ['mod_ic_star', 'mod_bpf_array']) {
      const m = snapAfterDisp.modules.find((x) => (x.order?.moduleId ?? x.moduleId) === mid);
      assert.equal(m?.status, 'running');
      assert.equal(m?.runCount, 1);
    }

    // Bind P2 mod_bpf_array session to its authoritative server-assigned dispatchEpoch (if > 1)
    layoutBpfAgent = agents.pcb_layout_bpf_e1;
    if (bpfEpoch !== 1) {
      const bpfReg = await registerRole({
        sessionId: 'sess-p2-bpf-live',
        role: 'pcb_layout',
        cwd: tmpWs,
        moduleId: 'mod_bpf_array',
        dispatchEpoch: bpfEpoch,
      });
      layoutBpfAgent = await loadRoleExtension({
        role: 'pcb_layout',
        sessionId: 'sess-p2-bpf-live',
        identityToken: bpfReg.identityToken,
        moduleId: 'mod_bpf_array',
        dispatchEpoch: bpfEpoch,
      });
      const whoBpf = await layoutBpfAgent.callTool('eda_agent_whoami');
      assert.equal(whoBpf.data.verified, true);
      assert.equal(whoBpf.data.boundModuleId, 'mod_bpf_array');
      assert.equal(whoBpf.data.boundDispatchEpoch, bpfEpoch);
    }
    });

    // ========================================================================
    // STAGE P2 (pcb_layout — Parallel 2A ic_star + 2B passive_array + Real Disk apply.iife.js)
    // ========================================================================
    await t.test('Stage P2 (pcb_layout 2A + 2B): ticket_context, passive_array_plan (90° toroids + DNP excl), real capture/apply.iife.js & digests', async () => {

    // --- 2A (mod_ic_star) ---
    const starCtx = await agents.pcb_layout_star.callTool('eda_pcb_ticket_context', {
      identity: boardIdentity,
    });
    assert.equal(starCtx.isError, false, `2A eda_pcb_ticket_context failed: ${starCtx.text}`);
    assert.equal(starCtx.data.ok, true);
    assert.equal(starCtx.data.moduleId, 'mod_ic_star');
    assert.ok(starCtx.data.workOrder?.regionBox, '2A ticket_context must expose locked regionBox');
    assert.deepEqual([...starCtx.data.workOrder.refs].sort(), ['C1', 'R1', 'U1']);

    // Run REAL disk capture.iife.js + apply.iife.js canvas transaction for 2A (mod_ic_star)
    const starPrev = await requestJson(
      'POST',
      '/api/eda/pcb/layout',
      {
        action: 'preview',
        session: canvas.sessionId,
        identity: boardIdentity,
        boardRevision,
        moduleId: 'mod_ic_star',
        dispatchEpoch: starEpoch,
      },
      { 'x-pinion-pcb': '1', ...agents.pcb_layout_star.buildIdentityHeaders() },
    );
    assert.equal(starPrev.status, 200, `2A canvas preview failed: ${JSON.stringify(starPrev.data)}`);
    assert.equal(starPrev.data.ok, true);
    assert.equal(starPrev.data.gate?.dispatchEpoch, starEpoch);
    let starAppliedMoves = 0;
    if (starPrev.data.ticket) {
      const starConf = await requestJson(
        'POST',
        '/api/eda/pcb/layout',
        {
          action: 'confirm',
          ticket: starPrev.data.ticket,
          identity: boardIdentity,
          boardRevision,
        },
        { 'x-pinion-pcb': '1', ...agents.pcb_layout_star.buildIdentityHeaders() },
      );
      assert.equal(starConf.status, 200, `2A apply.iife.js confirm failed: ${JSON.stringify(starConf.data)}`);
      assert.equal(starConf.data.ok, true);
      starAppliedMoves = starConf.data.count;
    } else {
      assert.equal(starPrev.data.zeroMoveVerified, true);
      assert.match(String(starPrev.data.readbackStamp ?? ''), /^[0-9a-f]{64}$/);
    }

    // Write structured module digest YAML (.eda-agent/pcb-modules/mod_ic_star.yaml)
    // Satisfies BOTH P2 validateModuleDigestObject AND P3 PcbModuleDigestSchema!
    const starDigestRel = '.eda-agent/pcb-modules/mod_ic_star.yaml';
    const starDigestAbs = path.join(tmpWs, starDigestRel);
    fs.mkdirSync(path.dirname(starDigestAbs), { recursive: true });
    const sb = starWo.regionBox;
    fs.writeFileSync(
      starDigestAbs,
      [
        'schema_version: "pcb-module-digest/v1"',
        'module_id: mod_ic_star',
        'moduleId: mod_ic_star',
        `boardRevision: ${boardRevision}`,
        `dispatchEpoch: ${starEpoch}`,
        'anchor_ref: U1',
        'placedRefs: [U1, C1, R1]',
        `appliedMoveCount: ${starAppliedMoves}`,
        'blockedExitPorts: 0',
        'occupied_bbox_mm:',
        `  min_x: ${sb.minXMm}`,
        `  min_y: ${sb.minYMm}`,
        `  max_x: ${sb.maxXMm}`,
        `  max_y: ${sb.maxYMm}`,
        'exit_ports:',
        '  - net: BPF_OUT',
        '    signal_class: analog_sensitive',
        '    ref: U1',
        '    pin: "1"',
        `    x_mm: ${sb.minXMm}`,
        `    y_mm: ${Math.round(((sb.minYMm + sb.maxYMm) / 2) * 100) / 100}`,
        '    layer: top',
        '    exit_dir: left',
        '    priority: critical',
        '    clearance_ok: true',
        '  - net: A5V',
        '    signal_class: power_rail',
        '    ref: U1',
        '    pin: "2"',
        `    x_mm: ${sb.minXMm}`,
        `    y_mm: ${Math.round((sb.minYMm + 4) * 100) / 100}`,
        '    layer: top',
        '    exit_dir: left',
        '    priority: high',
        '    clearance_ok: true',
        'local_copper_status:',
        '  placed_count: 3',
        '  connected_local_nets: ["CTRL_EN", "A5V", "GND"]',
        '  unresolved_nets: []',
        '  preserved_copper_count: 0',
        'human_notes:',
        '  - "2A ic_star verified via real apply.iife.js canvas readback"',
        '',
      ].join('\n'),
      'utf8',
    );

    // Exercise BOTH complete_local (missing digest -> needs_rework/missing_digest) AND submit_module_digest -> completed!
    const starMissingDigest = await agents.pcb_layout_star.callTool('eda_pcb_gate', {
      action: 'complete_local',
      identity: boardIdentity,
      boardRevision,
      payload: { digestExported: false, blockedExitPorts: 0 },
    });
    assert.equal(starMissingDigest.data.actionResult?.needsDigest, true);
    assert.equal(starMissingDigest.data.actionResult?.status, 'needs_rework');

    const starSubmitDigest = await agents.pcb_layout_star.callTool('eda_pcb_gate', {
      action: 'submit_module_digest',
      identity: boardIdentity,
      boardRevision,
      payload: {
        digestExported: true,
        digestPath: starDigestRel,
        blockedExitPorts: 0,
        appliedLessonIds: [primaryLessonId],
      },
    });
    assert.equal(starSubmitDigest.isError, false, `2A submit_module_digest failed: ${starSubmitDigest.text}`);
    assert.equal(starSubmitDigest.data.ok, true);
    assert.equal(starSubmitDigest.data.actionResult.status, 'completed');

    // --- 2B (mod_bpf_array) ---
    const bpfCtx = await layoutBpfAgent.callTool('eda_pcb_ticket_context', {
      identity: boardIdentity,
    });
    assert.equal(bpfCtx.isError, false, `2B eda_pcb_ticket_context failed: ${bpfCtx.text}`);
    assert.equal(bpfCtx.data.ok, true);
    assert.equal(bpfCtx.data.moduleId, 'mod_bpf_array');
    assert.ok(bpfCtx.data.workOrder?.regionBox, '2B ticket_context must expose locked regionBox');
    assert.deepEqual([...bpfCtx.data.workOrder.refs].sort(), ['C32', 'C33', 'L4', 'L6', 'U10', 'U9']);
    assert.deepEqual([...bpfCtx.data.workOrder.dnpRefs].sort(), ['L3', 'L5']);

    // Call REAL eda_pcb_passive_array_plan tool (verifying multi-channel BPF layout, toroid 90-deg orientation & DNP L3/L5 exclusion!)
    const bpfPlacerParts = [
      {
        ref: 'U9',
        role: 'switch',
        widthMm: 6.4,
        heightMm: 5.2,
        addIntoBom: true,
        pins: [
          { number: '7', net: 'ANT', dxMm: 0, dyMm: 2.2 },
          { number: '10', net: 'TOR1_IN', dxMm: -2.6, dyMm: 1.3 },
          { number: '11', net: 'TOR2_IN', dxMm: -2.6, dyMm: 0.3 },
          { number: '16', net: 'A5V', dxMm: 2.6, dyMm: -1.8 },
          { number: '8', net: 'AGND', dxMm: 2.6, dyMm: 1.8 },
        ],
      },
      {
        ref: 'U10',
        role: 'switch',
        widthMm: 6.4,
        heightMm: 5.2,
        addIntoBom: true,
        pins: [
          { number: '7', net: 'BPF_OUT', dxMm: 0, dyMm: -2.2 },
          { number: '6', net: 'TOR1_OUT', dxMm: -2.6, dyMm: -1.3 },
          { number: '5', net: 'TOR2_OUT', dxMm: -2.6, dyMm: -0.3 },
          { number: '16', net: 'A5V', dxMm: 2.6, dyMm: 1.8 },
          { number: '8', net: 'AGND', dxMm: 2.6, dyMm: -1.8 },
        ],
      },
      {
        ref: 'L4',
        role: 'inductor',
        footprint: 'IND-TH_T50-2',
        value: 'T50-2_CH1',
        widthMm: 13.0,
        heightMm: 7.0,
        diameterMm: 13.0,
        isToroid: true,
        addIntoBom: true,
        pins: [
          { number: '1', net: 'TOR1_IN', dxMm: -5.0, dyMm: 0 },
          { number: '2', net: 'TOR1_MID', dxMm: 5.0, dyMm: 0 },
        ],
      },
      {
        ref: 'C32',
        role: 'capacitor',
        footprint: '0603',
        value: '100pF',
        widthMm: 2.0,
        heightMm: 1.2,
        addIntoBom: true,
        pins: [
          { number: '1', net: 'TOR1_MID', dxMm: -0.7, dyMm: 0 },
          { number: '2', net: 'TOR1_OUT', dxMm: 0.7, dyMm: 0 },
        ],
      },
      {
        ref: 'L6',
        role: 'inductor',
        footprint: 'IND-TH_T50-2',
        value: 'T50-2_CH2',
        widthMm: 13.0,
        heightMm: 7.0,
        diameterMm: 13.0,
        isToroid: true,
        addIntoBom: true,
        pins: [
          { number: '1', net: 'TOR2_IN', dxMm: -5.0, dyMm: 0 },
          { number: '2', net: 'TOR2_MID', dxMm: 5.0, dyMm: 0 },
        ],
      },
      {
        ref: 'C33',
        role: 'capacitor',
        footprint: '0603',
        value: '100pF',
        widthMm: 2.0,
        heightMm: 1.2,
        addIntoBom: true,
        pins: [
          { number: '1', net: 'TOR2_MID', dxMm: -0.7, dyMm: 0 },
          { number: '2', net: 'TOR2_OUT', dxMm: 0.7, dyMm: 0 },
        ],
      },
      {
        ref: 'L3',
        role: 'inductor',
        footprint: '0805',
        value: 'DNP_ALT',
        widthMm: 2.4,
        heightMm: 1.5,
        dnp: true,
        addIntoBom: false,
        pins: [
          { number: '1', net: 'TOR1_IN', dxMm: -0.9, dyMm: 0 },
          { number: '2', net: 'TOR1_MID', dxMm: 0.9, dyMm: 0 },
        ],
      },
      {
        ref: 'L5',
        role: 'inductor',
        footprint: '0805',
        value: 'DNP_ALT',
        widthMm: 2.4,
        heightMm: 1.5,
        dnp: true,
        addIntoBom: false,
        pins: [
          { number: '1', net: 'TOR2_IN', dxMm: -0.9, dyMm: 0 },
          { number: '2', net: 'TOR2_MID', dxMm: 0.9, dyMm: 0 },
        ],
      },
    ];

    const arrayPlan = await layoutBpfAgent.callTool('eda_pcb_passive_array_plan', {
      identity: boardIdentity,
      workOrder: bpfWo,
      parts: bpfPlacerParts,
      nets: [],
      options: { dnpPolicy: 'exclude' },
    });
    assert.equal(arrayPlan.isError, false, `eda_pcb_passive_array_plan failed: ${arrayPlan.text}`);
    assert.equal(arrayPlan.data.ok, true);
    assert.equal(arrayPlan.data.result?.ok, true, `passive array result not ok: ${arrayPlan.text}`);
    assert.equal(arrayPlan.data.result.metrics.collisionCount, 0);

    const placedList = arrayPlan.data.result.placements ?? [];
    const placedRefs = placedList.map((p) => p.ref);
    assert.ok(!placedRefs.includes('L3') && !placedRefs.includes('L5'), 'DNP L3/L5 MUST be excluded from placements');
    const excludedDnp = arrayPlan.data.result.extracted?.excludedDnpRefs ?? [];
    assert.deepEqual([...excludedDnp].sort(), ['L3', 'L5'], `Expected L3/L5 in extracted.excludedDnpRefs: ${JSON.stringify(excludedDnp)}`);
    assert.equal(arrayPlan.data.result.metrics.excludedDnpCount, 2);
    assert.equal(arrayPlan.data.result.metrics.channelCount, 2);
    assert.equal(arrayPlan.data.result.metrics.toroidCount, 2);
    assert.equal(arrayPlan.data.result.metrics.toroidOrthogonalAllPass, true);

    const l4Pose = placedList.find((p) => p.ref === 'L4');
    const l6Pose = placedList.find((p) => p.ref === 'L6');
    assert.ok(l4Pose && l6Pose, 'Both T50-2 toroids L4 and L6 must be placed');
    const toroidAngleDelta = Math.abs((l4Pose.rotationDeg ?? 0) - (l6Pose.rotationDeg ?? 0)) % 180;
    assert.equal(toroidAngleDelta, 90, `Adjacent toroids L4 (${l4Pose.rotationDeg}°) and L6 (${l6Pose.rotationDeg}°) must be 90° orthogonal`);

    // Run REAL disk capture.iife.js + apply.iife.js canvas transaction for 2B (mod_bpf_array)
    const bpfPrev = await requestJson(
      'POST',
      '/api/eda/pcb/layout',
      {
        action: 'preview',
        session: canvas.sessionId,
        identity: boardIdentity,
        boardRevision,
        moduleId: 'mod_bpf_array',
        dispatchEpoch: bpfEpoch,
      },
      { 'x-pinion-pcb': '1', ...layoutBpfAgent.buildIdentityHeaders() },
    );
    assert.equal(bpfPrev.status, 200, `2B canvas preview failed: ${JSON.stringify(bpfPrev.data)}`);
    assert.equal(bpfPrev.data.ok, true);
    assert.equal(bpfPrev.data.gate?.dispatchEpoch, bpfEpoch);
    let bpfAppliedMoves = 0;
    if (bpfPrev.data.ticket) {
      // Block-First security invariant: pcb_layout MUST NOT autonomously confirm live-PCB writes!
      const bpfAgentDenied = await requestJson(
        'POST',
        '/api/eda/pcb/layout',
        {
          action: 'confirm',
          ticket: bpfPrev.data.ticket,
          identity: boardIdentity,
          boardRevision,
        },
        { 'x-pinion-pcb': '1', ...layoutBpfAgent.buildIdentityHeaders() },
      );
      assert.equal(bpfAgentDenied.status, 403, `pcb_layout MUST be blocked from autonomous live confirm`);
      // Human confirmation via Pinion UI control-plane secret succeeds cleanly
      const bpfConf = await requestJson(
        'POST',
        '/api/eda/pcb/layout',
        {
          action: 'confirm',
          ticket: bpfPrev.data.ticket,
          identity: boardIdentity,
          boardRevision,
        },
        {
          'x-pinion-pcb': '1',
          'x-eda-caller': 'human_ui',
          'x-eda-control-secret': daemon.controlSecret,
        },
      );
      assert.equal(bpfConf.status, 200, `2B apply.iife.js confirm failed: ${JSON.stringify(bpfConf.data)}`);
      assert.equal(bpfConf.data.ok, true);
      bpfAppliedMoves = bpfConf.data.count;
    } else {
      assert.equal(bpfPrev.data.zeroMoveVerified, true);
      assert.match(String(bpfPrev.data.readbackStamp ?? ''), /^[0-9a-f]{64}$/);
    }

    // Write structured module digest YAML (.eda-agent/pcb-modules/mod_bpf_array.yaml)
    const bpfDigestRel = '.eda-agent/pcb-modules/mod_bpf_array.yaml';
    const bpfDigestAbs = path.join(tmpWs, bpfDigestRel);
    const bb = bpfWo.regionBox;
    fs.writeFileSync(
      bpfDigestAbs,
      [
        'schema_version: "pcb-module-digest/v1"',
        'module_id: mod_bpf_array',
        'moduleId: mod_bpf_array',
        `boardRevision: ${boardRevision}`,
        `dispatchEpoch: ${bpfEpoch}`,
        'anchor_ref: U9',
        'placedRefs: [U9, U10, L4, L6, C32, C33]',
        `appliedMoveCount: ${bpfAppliedMoves}`,
        'blockedExitPorts: 0',
        'occupied_bbox_mm:',
        `  min_x: ${bb.minXMm}`,
        `  min_y: ${bb.minYMm}`,
        `  max_x: ${bb.maxXMm}`,
        `  max_y: ${bb.maxYMm}`,
        'exit_ports:',
        '  - net: BPF_OUT',
        '    signal_class: analog_sensitive',
        '    ref: U10',
        '    pin: "7"',
        `    x_mm: ${bb.maxXMm}`,
        `    y_mm: ${Math.round(((bb.minYMm + bb.maxYMm) / 2) * 100) / 100}`,
        '    layer: top',
        '    exit_dir: right',
        '    priority: critical',
        '    clearance_ok: true',
        '  - net: A5V',
        '    signal_class: power_rail',
        '    ref: U9',
        '    pin: "16"',
        `    x_mm: ${bb.maxXMm}`,
        `    y_mm: ${Math.round((bb.maxYMm - 4) * 100) / 100}`,
        '    layer: top',
        '    exit_dir: right',
        '    priority: high',
        '    clearance_ok: true',
        'local_copper_status:',
        '  placed_count: 6',
        '  connected_local_nets: ["TOR1_IN", "TOR1_MID", "TOR1_OUT", "TOR2_IN", "TOR2_MID", "TOR2_OUT"]',
        '  unresolved_nets: []',
        '  preserved_copper_count: 0',
        'human_notes:',
        '  - "2B passive_array verified with 90-deg orthogonal T50-2 toroids and DNP L3/L5 excluded"',
        '',
      ].join('\n'),
      'utf8',
    );

    const bpfComplete = await layoutBpfAgent.callTool('eda_pcb_gate', {
      action: 'complete_local',
      identity: boardIdentity,
      boardRevision,
      payload: {
        digestExported: true,
        digestPath: bpfDigestRel,
        blockedExitPorts: 0,
        appliedLessonIds: [primaryLessonId],
      },
    });
    assert.equal(bpfComplete.isError, false, `2B complete_local failed: ${bpfComplete.text}`);
    assert.equal(bpfComplete.data.ok, true);
    assert.equal(bpfComplete.data.actionResult.status, 'completed');

    // Verify REAL disk capture.iife.js + apply.iife.js actually executed on the simulated canvas!
    assert.ok(canvas.stats.captureCalls > 0, `Expected capture.iife.js calls > 0, got ${canvas.stats.captureCalls}`);
    assert.ok(canvas.stats.applyCalls > 0, `Expected apply.iife.js calls > 0, got ${canvas.stats.applyCalls}`);
    assert.ok(canvas.stats.commitCalls > 0, `Expected command group commits > 0, got ${canvas.stats.commitCalls}`);
    assert.ok(canvas.stats.modifyCalls > 0, `Expected component pose modifications > 0, got ${canvas.stats.modifyCalls}`);
    });

    // ========================================================================
    // STAGE P3 (pcb_floorplan Mode 2 Trunk)
    // ========================================================================
    await t.test('Stage P3 (pcb_floorplan Mode 2): eda_pcb_load_module_digests, start_trunk & complete_trunk', async () => {
    const loadedDigests = await agents.pcb_floorplan.callTool('eda_pcb_load_module_digests');
    assert.equal(loadedDigests.isError, false, `eda_pcb_load_module_digests failed: ${loadedDigests.text}`);
    assert.equal(loadedDigests.data.ok, true);
    const loadedIds = (loadedDigests.data.digests ?? []).map((d) => d.module_id).sort();
    assert.deepEqual(loadedIds, ['mod_bpf_array', 'mod_ic_star']);
    assert.deepEqual(loadedDigests.data.missing_modules, []);
    assert.ok(
      (loadedDigests.data.inter_module_pairs ?? []).some((p) => p.net === 'BPF_OUT'),
      'Expected cross-module BPF_OUT port pair between mod_bpf_array and mod_ic_star',
    );

    const p3Start = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'start_trunk',
      identity: boardIdentity,
      boardRevision,
    });
    assert.equal(p3Start.isError, false, `start_trunk failed: ${p3Start.text}`);
    assert.equal(p3Start.data.snapshot.phase, 'p3_trunk_routing');

    const trunkSummaryRel = '.eda-agent/pcb-trunk-summary.yaml';
    fs.writeFileSync(
      path.join(tmpWs, trunkSummaryRel),
      [
        `boardRevision: ${boardRevision}`,
        'blockedExitPorts: 0',
        'trunks:',
        '  - net: BPF_OUT',
        '    from: mod_bpf_array',
        '    to: mod_ic_star',
        '    status: routed',
        '  - net: A5V',
        '    from: mod_ic_star',
        '    to: mod_bpf_array',
        '    status: routed',
        '',
      ].join('\n'),
      'utf8',
    );

    const p3Complete = await agents.pcb_floorplan.callTool('eda_pcb_gate', {
      action: 'complete_trunk',
      identity: boardIdentity,
      boardRevision,
      payload: {
        trunkSummaryPath: trunkSummaryRel,
        blockedExitPorts: 0,
      },
    });
    assert.equal(p3Complete.isError, false, `complete_trunk failed: ${p3Complete.text}`);
    assert.equal(p3Complete.data.snapshot.phase, 'p4_review');
    });

    // ========================================================================
    // STAGE P4 (pcb_review — Negative 17-Error DRC Probe + Positive DRC + Lesson Feedback + Pass + Revocation)
    // ========================================================================
    await t.test('Stage P4 (pcb_review) & Token Revocation: 17-error DRC 409 reject -> 0-error PASS + record_lesson_feedback + 403 revoked whoami', async () => {
    const p4Start = await agents.pcb_review.callTool('eda_pcb_gate', {
      action: 'start_review',
      identity: boardIdentity,
      boardRevision,
    });
    assert.equal(p4Start.isError, false, `start_review failed: ${p4Start.text}`);
    assert.equal(p4Start.data.snapshot.phase, 'p4_review');

    // 7a. Negative probe: 17-error DRC JSON MUST be rejected with 409!
    const failDrcRel = '.eda-agent/pcb-drc-17errors.json';
    fs.writeFileSync(
      path.join(tmpWs, failDrcRel),
      JSON.stringify({
        boardRevision,
        officialDrcRan: true,
        officialDrcPassed: false,
        officialDrcErrorCount: 17,
        passed: false,
        errorCount: 17,
      }),
      'utf8',
    );
    const p4Reject = await agents.pcb_review.callTool('eda_pcb_gate', {
      action: 'complete_review',
      identity: boardIdentity,
      boardRevision,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: failDrcRel,
      },
    });
    assert.equal(p4Reject.isError, true, '17-error DRC JSON MUST fail P4 complete_review');
    assert.equal(p4Reject.data.status, 409);
    assert.equal(p4Reject.data.code, 'drc_report_failed_or_mismatch');

    // 7b. Positive flow: real same-revision passed:true, errorCount:0 DRC JSON
    const passDrcRel = '.eda-agent/pcb-drc-report.json';
    fs.writeFileSync(
      path.join(tmpWs, passDrcRel),
      JSON.stringify(
        {
          boardRevision,
          officialDrcRan: true,
          officialDrcPassed: true,
          officialDrcErrorCount: 0,
          passed: true,
          errorCount: 0,
          warningCount: 0,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    // 7c. Call REAL record_lesson_feedback ('adopted' on a real lesson_id!)
    const feedbackRes = await agents.pcb_review.callTool('record_lesson_feedback', {
      lesson_id: primaryLessonId,
      outcome: 'adopted',
      reason: 'Confirmed star decoupling and orthogonal T50-2 BPF layout with 0 DRC errors',
      projectId: projectUuid,
    });
    assert.equal(feedbackRes.isError, false, `record_lesson_feedback failed: ${feedbackRes.text}`);
    assert.equal(feedbackRes.data.ok, true);
    assert.equal(feedbackRes.data.lesson_id, primaryLessonId);
    assert.equal(feedbackRes.data.kind, 'adopted');

    // 7d. Call real eda_pcb_gate(complete_review) -> final phase === "passed"!
    const p4Pass = await agents.pcb_review.callTool('eda_pcb_gate', {
      action: 'complete_review',
      identity: boardIdentity,
      boardRevision,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: passDrcRel,
        reportPath: passDrcRel,
        lessonEvaluations: [{ lessonId: primaryLessonId, outcome: 'adopted' }],
      },
    });
    assert.equal(p4Pass.isError, false, `P4 complete_review failed: ${p4Pass.text}`);
    assert.equal(p4Pass.data.ok, true);
    assert.equal(p4Pass.data.snapshot.phase, 'passed');

    // ========================================================================
    // FINAL CLEANUP CHECK — Revoke pcb_review token -> next eda_agent_whoami returns 403 invalid_identity_token
    // ========================================================================
    const revokeRes = await requestJson(
      'POST',
      '/api/agent/identity/revoke',
      { sessionId: agents.pcb_review.sessionId },
      { 'x-eda-control-secret': daemon.controlSecret },
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.data.revoked, true);

    const whoRevoked = await agents.pcb_review.callTool('eda_agent_whoami');
    assert.equal(whoRevoked.isError, true, `Revoked pcb_review whoami MUST fail: ${whoRevoked.text}`);
    assert.equal(whoRevoked.data.ok, false);
    assert.equal(whoRevoked.data.status, 403);
    assert.equal(whoRevoked.data.code, 'invalid_identity_token');
    });
  } finally {
    for (const loader of activeLoaders) {
      try {
        loader.unregister();
      } catch {
        // ignore
      }
    }
    if (daemon) {
      await daemon.close();
    }
    shutdownRustWorker();
    await shutdownNeuralModels();
    closeWorkflowResources({ force: true });
    clearServerElectricalEvidence();
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    rmDirSafe(tmpWs);
    rmDirSafe(tmpPi);
  }
});
