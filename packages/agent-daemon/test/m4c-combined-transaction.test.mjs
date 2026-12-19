import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { register } from 'tsx/esm/api';
import { sample } from '../scripts/pcb-cases-v1.mjs';

const loader = register({ namespace: 'pcb-m4c' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const { createPcbLayout, flattenProposedCopper } = await use('layoutService');
const { applyCombined } = await use('pcbApplyCombined');
const { NM } = await use('scene');

function makeCopperEvidence(scene, stamp) {
  return {
    stamp,
    rules: {
      minWidth: 100_000,
      width: 150_000,
      maxWidth: 1_000_000,
      pad: 150_000,
      track: 120_000,
      edge: 300_000,
      other: 150_000,
    },
    nets: [...new Set(scene.parts.flatMap((p) => p.pins.map((q) => q.net)).filter(Boolean))],
    pads: scene.parts.flatMap((p) => p.pins.map((q) => q.id)),
    lines: [],
  };
}

/** Minimal deterministic mock EDA canvas supporting single-group rollback & readback. */
function makeMockEda(initialScene, opts = {}) {
  let parts = structuredClone(initialScene.parts);
  let lines = [];
  let snapshot = null;
  const groups = { began: 0, committed: 0, rolledBack: 0 };
  let createCalls = 0;

  const toMil = (nm) => nm / NM;
  const wrapPin = (p) => ({
    getState_PrimitiveId: () => p.id,
    getState_PadNumber: () => p.number,
    getState_Net: () => p.net,
    getState_Layer: () => p.layer,
    getState_X: () => toMil(p.xNm),
    getState_Y: () => toMil(p.yNm),
    getState_Hole: () => null,
    getState_SpecialPad: () => [],
    getState_Rotation: () => 0,
    getState_Pad: () => ['RECT', toMil(p.bounds.maxXNm - p.bounds.minXNm), toMil(p.bounds.maxYNm - p.bounds.minYNm)],
  });
  const wrapPart = (c) => ({
    getState_PrimitiveId: () => c.id,
    getState_Designator: () => c.ref,
    getState_Name: () => c.name ?? '',
    getState_Layer: () => c.layer,
    getState_Rotation: () => c.rotation,
    getState_X: () => toMil(c.xNm),
    getState_Y: () => toMil(c.yNm),
    getState_PrimitiveLock: () => c.fixed,
    getState_AddIntoBom: () => c.addIntoBom ?? true,
    getState_UniqueId: () => c.uniqueId ?? '',
    getState_Pads: () =>
      c.pins.map((p) => ({
        primitiveId: p.id.replace(`${c.id}.`, 'p'),
        padNumber: p.number,
        net: p.net,
      })),
  });
  const wrapLine = (l) => ({
    getState_PrimitiveId: () => l.id,
    getState_Net: () => l.net,
    getState_Layer: () => l.layer,
    getState_StartX: () => toMil(l.a.xNm),
    getState_StartY: () => toMil(l.a.yNm),
    getState_EndX: () => toMil(l.b.xNm),
    getState_EndY: () => toMil(l.b.yNm),
    getState_LineWidth: () => toMil(l.widthNm),
  });

  const eda = {
    groups,
    getState: () => ({ parts, lines }),
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: initialScene.target.project,
        uuid: initialScene.target.pcb,
        tabId: initialScene.target.tab,
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({
        uuid: initialScene.target.pcb,
        parentProjectUuid: initialScene.target.project,
      }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => initialScene.selected.slice(),
    },
    sys_FileManager: {
      getDocumentSource: async () =>
        [
          `{"type":"DOCHEAD"}||${JSON.stringify({ docType: 'PCB', uuid: initialScene.target.pcb })}|`,
          ...parts.map(
            (c) =>
              `${JSON.stringify({ type: 'COMPONENT', id: c.id })}||${JSON.stringify({
                locked: c.fixed,
                groupId: 0,
                partitionId: '',
                attrs: { 'Group ID': '', 'Reuse Block': '' },
              })}|`,
          ),
        ].join('\n'),
    },
    pcb_Primitive: {
      findPrimitives: async () => {
        const rows = [
          {
            primitiveId: initialScene.outlineId,
            type: 'Polyline',
            layerId: 11,
            bbox: {
              left: toMil(initialScene.board.minXNm),
              right: toMil(initialScene.board.maxXNm),
              bottom: toMil(initialScene.board.minYNm),
              top: toMil(initialScene.board.maxYNm),
            },
          },
        ];
        for (const c of parts) {
          rows.push({
            primitiveId: c.id,
            type: 'Component',
            layerId: c.layer,
            locked: c.fixed,
            bbox: {
              left: toMil(c.frame.minXNm),
              right: toMil(c.frame.maxXNm),
              bottom: toMil(c.frame.minYNm),
              top: toMil(c.frame.maxYNm),
            },
          });
          for (const p of c.pins) {
            rows.push({
              primitiveId: c.id + p.id.replace(`${c.id}.`, 'p'),
              type: 'ComponentPad',
              layerId: p.layer,
              componentId: c.id,
              net: p.net,
              bbox: {
                left: toMil(p.bounds.minXNm),
                right: toMil(p.bounds.maxXNm),
                bottom: toMil(p.bounds.minYNm),
                top: toMil(p.bounds.maxYNm),
              },
            });
          }
        }
        for (const l of lines) {
          const half = Math.ceil(l.widthNm / 2);
          rows.push({
            primitiveId: l.id,
            type: 'Line',
            layerId: l.layer,
            net: l.net,
            bbox: {
              left: toMil(Math.min(l.a.xNm, l.b.xNm) - half),
              right: toMil(Math.max(l.a.xNm, l.b.xNm) + half),
              bottom: toMil(Math.min(l.a.yNm, l.b.yNm) - half),
              top: toMil(Math.max(l.a.yNm, l.b.yNm) + half),
            },
          });
        }
        return { total: rows.length, items: rows, hasMore: false, nextCursor: undefined };
      },
    },
    pcb_Document: {
      getPrimitivesBBox: async (ids) => {
        const res = {};
        for (const id of ids) {
          const p = parts.find((c) => c.id === id);
          if (p) {
            res[id] = {
              left: toMil(p.bounds.minXNm),
              right: toMil(p.bounds.maxXNm),
              bottom: toMil(p.bounds.minYNm),
              top: toMil(p.bounds.maxYNm),
            };
            continue;
          }
          for (const c of parts) {
            const q = c.pins.find((x) => x.id === id);
            if (q) {
              res[id] = {
                left: toMil(q.bounds.minXNm),
                right: toMil(q.bounds.maxXNm),
                bottom: toMil(q.bounds.minYNm),
                top: toMil(q.bounds.maxYNm),
              };
            }
          }
          const l = lines.find((x) => x.id === id);
          if (l) {
            const half = Math.ceil(l.widthNm / 2);
            res[id] = {
              left: toMil(Math.min(l.a.xNm, l.b.xNm) - half),
              right: toMil(Math.max(l.a.xNm, l.b.xNm) + half),
              bottom: toMil(Math.min(l.a.yNm, l.b.yNm) - half),
              top: toMil(Math.max(l.a.yNm, l.b.yNm) + half),
            };
          }
        }
        return res;
      },
      beginCommandGroup: async () => {
        groups.began++;
        snapshot = { parts: structuredClone(parts), lines: structuredClone(lines) };
        return { groupId: `grp-${groups.began}` };
      },
      commitCommandGroup: async () => {
        groups.committed++;
        snapshot = null;
        return true;
      },
      rollbackCommandGroup: async () => {
        groups.rolledBack++;
        if (snapshot) {
          parts = snapshot.parts;
          if (!opts.leakLinesOnRollback) {
            lines = snapshot.lines;
          }
          snapshot = null;
        }
        return true;
      },
    },
    pcb_PrimitiveComponent: {
      getAll: async () => parts.map(wrapPart),
      get: async (id) => {
        const c = parts.find((p) => p.id === id);
        return c ? wrapPart(c) : undefined;
      },
      getAllPinsByPrimitiveId: async (id) => {
        const c = parts.find((p) => p.id === id);
        return c ? c.pins.map(wrapPin) : [];
      },
      modify: async (id, patch) => {
        const c = parts.find((p) => p.id === id);
        const dx = Math.round(patch.x * NM) - c.xNm;
        const dy = Math.round(patch.y * NM) - c.yNm;
        const dRot = patch.rotation !== undefined ? (patch.rotation - c.rotation + 360) % 360 : 0;
        const rotPt = (px, py) => {
          const rx = px - c.xNm;
          const ry = py - c.yNm;
          if (dRot === 90) return { x: c.xNm - ry, y: c.yNm + rx };
          if (dRot === 180) return { x: c.xNm - rx, y: c.yNm - ry };
          if (dRot === 270) return { x: c.xNm + ry, y: c.yNm - rx };
          return { x: px, y: py };
        };
        const rotBox = (b) => {
          const corners = [
            rotPt(b.minXNm, b.minYNm),
            rotPt(b.maxXNm, b.minYNm),
            rotPt(b.maxXNm, b.maxYNm),
            rotPt(b.minXNm, b.maxYNm),
          ];
          return {
            minXNm: Math.min(...corners.map((q) => q.x)) + dx,
            minYNm: Math.min(...corners.map((q) => q.y)) + dy,
            maxXNm: Math.max(...corners.map((q) => q.x)) + dx,
            maxYNm: Math.max(...corners.map((q) => q.y)) + dy,
          };
        };
        c.frame = rotBox(c.frame);
        c.bounds = rotBox(c.bounds);
        for (const p of c.pins) {
          const rp = rotPt(p.xNm, p.yNm);
          p.xNm = rp.x + dx;
          p.yNm = rp.y + dy;
          p.bounds = rotBox(p.bounds);
        }
        c.xNm += dx;
        c.yNm += dy;
        if (patch.rotation !== undefined) c.rotation = patch.rotation;
        return wrapPart(c);
      },
    },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => initialScene.outlineId,
          getState_Layer: () => 11,
          getState_LineWidth: () => 0,
          getState_Polygon: () => ({
            getSource: () => [
              'R',
              toMil(initialScene.board.minXNm),
              toMil(initialScene.board.maxYNm),
              toMil(initialScene.board.maxXNm - initialScene.board.minXNm),
              toMil(initialScene.board.maxYNm - initialScene.board.minYNm),
              0,
              0,
            ],
          }),
        },
      ],
    },
    pcb_PrimitiveLine: {
      getAll: async () => lines.map(wrapLine),
      create: async (net, layer, sx, sy, ex, ey, width) => {
        createCalls++;
        if (opts.failOnCreate === createCalls) {
          throw new Error('模拟底层创建铜线失败');
        }
        const aPt = { xNm: Math.round(sx * NM), yNm: Math.round(sy * NM) };
        const bPt = { xNm: Math.round(ex * NM), yNm: Math.round(ey * NM) };
        const entry = {
          id: `line-new-${createCalls}`,
          net,
          layer,
          a: opts.swapEndpoints ? bPt : aPt,
          b: opts.swapEndpoints ? aPt : bPt,
          widthNm: Math.round(width * NM),
        };
        if (opts.autoMergeSameNet) {
          const prevIdx = lines.findIndex((l) => l.net === net && l.layer === layer);
          if (prevIdx >= 0) {
            const prev = lines[prevIdx];
            lines[prevIdx] = {
              id: `line-merged-${createCalls}`,
              net,
              layer,
              a: {
                xNm: Math.min(prev.a.xNm, prev.b.xNm, entry.a.xNm, entry.b.xNm),
                yNm: Math.min(prev.a.yNm, prev.b.yNm, entry.a.yNm, entry.b.yNm),
              },
              b: {
                xNm: Math.max(prev.a.xNm, prev.b.xNm, entry.a.xNm, entry.b.xNm),
                yNm: Math.max(prev.a.yNm, prev.b.yNm, entry.a.yNm, entry.b.yNm),
              },
              widthNm: entry.widthNm,
            };
            return wrapLine(entry);
          }
        }
        lines.push(entry);
        return wrapLine(entry);
      },
      delete: async (ids) => {
        const drop = new Set(Array.isArray(ids) ? ids : [ids]);
        lines = lines.filter((l) => !drop.has(l.id));
        return true;
      },
    },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveVia: { getAll: async () => [] },
    pcb_PrimitivePour: { getAll: async () => [] },
    pcb_PrimitiveFill: { getAll: async () => [] },
    pcb_PrimitiveRegion: { getAll: async () => [] },
    pcb_PrimitivePad: { getAll: async () => [] },
    pcb_PrimitiveString: { getAll: async () => [] },
    pcb_PrimitiveObject: { getAll: async () => [] },
    pcb_PrimitiveImage: { getAll: async () => [] },
    pcb_PrimitiveSlot: { getAll: async () => [] },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({
        config: {
          Physics: {
            Track: {
              default: {
                isSetDefault: true,
                unit: 'mm',
                form: { status: 1, data: { 1: { minValue: 0.1, defaultValue: 0.15, maxValue: 1.0 } } },
              },
            },
          },
          Spacing: {
            'Safe Spacing': {
              default: {
                isSetDefault: true,
                unit: 'mm',
                status: 0,
                column: ['Track'],
                row: ['SMD Pad', 'Track', 'Board Outline'],
                tables: { 1: { status: 1, content: [[0.15], [0.12], [0.3]] } },
              },
            },
          },
        },
      }),
      getNetByNetRules: async () => ({ 'Safe Spacing': [], 'Creepage Distance': [] }),
      getRegionRules: async () => [],
      getAllNetClasses: async () => [],
      getAllEqualLengthNetGroups: async () => [],
      getAllPadPairGroups: async () => [],
      getAllDifferentialPairs: async () => [],
      getNetRules: async () =>
        [...new Set(initialScene.parts.flatMap((p) => p.pins.map((q) => q.net)).filter(Boolean))].map((name) => ({
          type: 'net',
          name,
          'Safe Spacing': 'default',
          Track: 'default',
        })),
    },
  };
  return eda;
}

test('M4c confirmCombined binds copperDigest, writes placement + copper in one atomic group, and rejects tampering', async () => {
  const scene = sample([
    [3.7, 1.7, 2, 1, -1],
    [3.7, -1.7, 2, 1, -1],
  ]);
  for (const p of scene.parts) p.addIntoBom ??= true;
  const stamp = crypto.createHash('sha256').update('MOCK_SOURCE_V1').digest('hex');

  let capturedApplyArgs = null;
  const run = createPcbLayout(
    {
      async callCliCommand(cmd, p) {
        if (cmd === 'session.list') return [{ sessionId: 's1', status: 'alive', headless: false }];
        if (p?.code?.includes('piLayout.copper')) {
          return makeCopperEvidence(scene, stamp);
        }
        if (p?.code?.includes('piLayout.applyCombined')) {
          capturedApplyArgs = p.args;
          return { moved: p.args.plan.moves.length, addedTracks: p.args.strokes.length };
        }
        return { scene: structuredClone(scene), stamp };
      },
    },
    (fn) => fn(),
  );

  // 1. Preview -> confirmCombined WITHOUT running copper preview first must fail!
  const p0 = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  await assert.rejects(
    run({ action: 'confirmCombined', ticket: p0.ticket, choice: 'best', copperDigest: 'a'.repeat(64) }),
    /补线预览/,
  );

  // 2. Preview -> copper -> confirmCombined with forged copperDigest must fail!
  const p1 = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  const c1 = await run({ action: 'copper', ticket: p1.ticket, choice: 'best' });
  assert.match(c1.copperDigest, /^[0-9a-f]{64}$/);
  assert.ok(flattenProposedCopper(c1.segments).length > 0);
  await assert.rejects(
    run({ action: 'confirmCombined', ticket: p1.ticket, choice: 'best', copperDigest: 'f'.repeat(64) }),
    /补线预览/,
  );

  // 3. Preview -> copper -> confirmCombined with valid copperDigest succeeds atomically!
  const p2 = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  const c2 = await run({ action: 'copper', ticket: p2.ticket, choice: 'best' });
  const result = await run({
    action: 'confirmCombined',
    ticket: p2.ticket,
    choice: 'best',
    copperDigest: c2.copperDigest,
  });
  assert.equal(result.count, p2.review.moves.length);
  assert.ok(result.addedTracks >= 2);
  assert.ok(capturedApplyArgs?.strokes?.length === result.addedTracks);

  // 4. Verify bundled applyCombined.iife.js was built cleanly
  const bundleText = await readFile(new URL('../dist/pcb/applyCombined.iife.js', import.meta.url), 'utf8');
  assert.match(bundleText, /beginCommandGroup/);
  assert.match(bundleText, /pcb_PrimitiveLine/);

  // 5. Directly exercise applyCombined against mock EDA: single command group + rollback on mid-group copper failure
  const okEda = makeMockEda(scene);
  const { capture } = await use('pcbCapture');
  const liveCap = await capture(okEda, scene.target);
  const expires = Date.now() + 60_000;
  const plan = capturedApplyArgs.plan;
  const strokes = capturedApplyArgs.strokes;
  const toggled = capturedApplyArgs.toggled;
  const realDigest = crypto
    .createHash('sha256')
    .update(JSON.stringify([liveCap.stamp, expires, plan, strokes, toggled]))
    .digest('hex');

  const receipt = await applyCombined(okEda, {
    target: scene.target,
    stamp: liveCap.stamp,
    plan,
    strokes,
    expires,
    toggled,
    digest: realDigest,
  });
  assert.equal(receipt.moved, plan.moves.length);
  assert.equal(receipt.addedTracks, strokes.length);
  assert.equal(okEda.groups.began, 1);
  assert.equal(okEda.groups.committed, 1);
  assert.equal(okEda.groups.rolledBack, 0);
  assert.equal(okEda.getState().lines.length, strokes.length);

  // Mid-group copper create error rolls back BOTH moves AND earlier lines back to exact baseline!
  const failEda = makeMockEda(scene, { failOnCreate: 1 });
  const beforePartsJson = JSON.stringify(failEda.getState().parts);
  await assert.rejects(
    applyCombined(failEda, {
      target: scene.target,
      stamp: liveCap.stamp,
      plan,
      strokes,
      expires,
      toggled,
      digest: realDigest,
    }),
    /已整组回滚并核验/,
  );
  assert.equal(failEda.groups.began, 1);
  assert.equal(failEda.groups.committed, 0);
  assert.equal(failEda.groups.rolledBack, 1);
  assert.equal(failEda.getState().lines.length, 0);
  assert.equal(JSON.stringify(failEda.getState().parts), beforePartsJson);

  // 6. EasyEDA Pro real-world quirk: endpoint reversal + collinear same-net line auto-merge
  //    under a new primitiveId must still pass verifyCombinedReadback cleanly!
  const mergeEda = makeMockEda(scene, { swapEndpoints: true, autoMergeSameNet: true });
  const mergeReceipt = await applyCombined(mergeEda, {
    target: scene.target,
    stamp: liveCap.stamp,
    plan,
    strokes,
    expires,
    toggled,
    digest: realDigest,
  });
  assert.equal(mergeReceipt.moved, plan.moves.length);
  assert.equal(mergeReceipt.addedTracks, strokes.length);
  assert.equal(mergeEda.groups.committed, 1);
  assert.equal(mergeEda.groups.rolledBack, 0);

  // 7. EasyEDA Pro `@beta` rollbackCommandGroup quirk: rolls back component moves but leaks
  //    earlier created lines -> explicit pcb_PrimitiveLine.delete must wipe every leaked line
  //    and verify exact baseline restore!
  const leakyEda = makeMockEda(scene, { failOnCreate: 2, leakLinesOnRollback: true });
  const beforeLeakyParts = JSON.stringify(leakyEda.getState().parts);
  await assert.rejects(
    applyCombined(leakyEda, {
      target: scene.target,
      stamp: liveCap.stamp,
      plan,
      strokes,
      expires,
      toggled,
      digest: realDigest,
    }),
    /已整组回滚并核验/,
  );
  assert.equal(leakyEda.groups.rolledBack, 1);
  assert.equal(leakyEda.getState().lines.length, 0, 'explicit fallback delete must clean all leaked copper lines');
  assert.equal(JSON.stringify(leakyEda.getState().parts), beforeLeakyParts);

  // 8. Multi-part batch edits (>3 parts, e.g. 5-part RC/clock shift) are accepted by readEdit!
  const { readEdit } = await use('placementEdit');
  const batch5 = readEdit({
    kind: 'batch',
    edits: [
      { kind: 'move', ref: 'C94', rightMm: -0.5, upMm: 2.5 },
      { kind: 'move', ref: 'R34', rightMm: 0, upMm: 0.5 },
      { kind: 'move', ref: 'C96', rightMm: 0, upMm: 0.5 },
      { kind: 'move', ref: 'C95', rightMm: 0, upMm: 1.5 },
      { kind: 'move', ref: 'R29', rightMm: 2.0, upMm: 0 },
    ],
  });
  assert.equal(batch5.kind, 'batch');
  assert.equal(batch5.edits.length, 5);
});

test('Wave-3 S4 实测 A & C live createPcbLayout: scope conservation, unified V2 guides, deep-clone isolation, and async guideRevision CAS', async () => {
  const { buildGuideDeltaV2 } = await use('congestionRescue');
  const scene = sample([
    [3.7, 1.7, 2, 1, -1],
    [3.7, -1.7, 2, 1, -1],
  ]);
  for (const p of scene.parts) p.addIntoBom ??= true;
  const stamp = crypto.createHash('sha256').update('MOCK_S4_AC_V1').digest('hex');

  let allowedNetsOverride = null;
  let copperDelayMs = 0;
  const run = createPcbLayout(
    {
      async callCliCommand(cmd, p) {
        if (cmd === 'session.list') return [{ sessionId: 's1', status: 'alive', headless: false }];
        if (p?.code?.includes('piLayout.copper')) {
          if (copperDelayMs > 0) await new Promise((r) => setTimeout(r, copperDelayMs));
          const ev = makeCopperEvidence(scene, stamp);
          if (allowedNetsOverride !== null) ev.nets = allowedNetsOverride.slice();
          return ev;
        }
        return { scene: structuredClone(scene), stamp };
      },
    },
    (fn) => fn(),
  );

  // --- 实测 A: Scope conservation on live createPcbLayout + real Rust CLI ---
  const p = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  const cAll = await run({ action: 'copper', ticket: p.ticket, choice: 'best' });
  assert.equal(cAll.verifiedClean, true);
  assert.equal(cAll.rescueGate.state, 'verified_clean');
  assert.match(cAll.copperDigest, /^[0-9a-f]{64}$/);

  // Narrow evidence.nets to only S0 -> S1 becomes unsupported -> verifiedClean MUST be false and rescueGate != verified_clean!
  allowedNetsOverride = ['S0'];
  const cOne = await run({ action: 'copper', ticket: p.ticket, choice: 'best' });
  assert.equal(cOne.verifiedClean, false);
  assert.notEqual(cOne.rescueGate.state, 'verified_clean');

  // Empty evidence.nets -> 0 strokes -> verifiedClean MUST be false AND copperDigest MUST be null!
  allowedNetsOverride = [];
  const cNone = await run({ action: 'copper', ticket: p.ticket, choice: 'best' });
  assert.equal(cNone.verifiedClean, false);
  assert.notEqual(cNone.rescueGate.state, 'verified_clean');
  assert.equal(cNone.copperDigest, null);
  allowedNetsOverride = null;

  // --- 实测 C: Legacy 65 hints + no-op V2 delta preserves all 64 hints & deep-clones return ---
  const legacy65 = Array.from({ length: 65 }, (_, i) => ({
    kind: 'via',
    net: 'S0',
    xNm: (i + 1) * 10_000,
    yNm: 0,
  }));
  const afterLegacy = run.setTicketRouteHints(p.ticket, legacy65, 'append');
  assert.equal(afterLegacy.length, 64);
  const st0 = run.getTicketGuideState(p.ticket);
  assert.equal(st0.guides.length, 64);
  assert.equal(st0.revision, 1);

  // Applying a no-op delta_v2 must keep all 64 routeHints intact (never wipe to 0!)
  const noopDelta = buildGuideDeltaV2(st0, st0.guides);
  const st1 = run.applyTicketGuideDeltaV2(p.ticket, noopDelta);
  assert.equal(st1.guides.length, 64);
  assert.equal(run.getTicketRouteHints(p.ticket).length, 64);

  // Mutating nested pointNm on returned GuideStateV2 must NOT corrupt ticket internal state!
  const origX = st1.guides[0].pointNm.xNm;
  st1.guides[0].pointNm.xNm = 999_999_999;
  assert.equal(run.getTicketGuideState(p.ticket).guides[0].pointNm.xNm, origX);

  // Async guideRevision CAS: mutating routeHints mid-flight during `action: copper` MUST reject instead of issuing stale digest!
  copperDelayMs = 40;
  const inflightCopper = run({ action: 'copper', ticket: p.ticket, choice: 'best' });
  setTimeout(() => {
    run.setTicketRouteHints(p.ticket, [{ kind: 'via', net: 'S0', xNm: 123_000, yNm: 0 }], 'replace');
  }, 15);
  await assert.rejects(inflightCopper, /布线引导已变化|预览或布线引导已变化/);
});
