import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerSchScript } from '../../agent-assets/extensions/eda-tools/schScriptAgent.ts';
import { planOrthogonalSlotsFromDraft } from '../dist/tools/sch-neural/slotPlanner.js';
import { clearSchSandboxCache, sandboxSchBlock } from '../dist/tools/schBlockSandbox.js';
import { clearDraftBlueprintCache, storeCachedDraftBlueprint } from '../dist/tools/sch-write/blueprintCache.js';
import { submitModuleArtifact } from '../dist/tools/workflowService.js';
import { executeSubmitArtifact } from '../../agent-assets/extensions/eda-tools/handlers/workflow.ts';

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearDraftBlueprintCache();
  clearSchSandboxCache();
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('v30 SCH construction spacing, live frame collision guard & T1 deadlock self-heal', () => {
  test('1. slotPlanner spaces multi-block rows generously (>=220 horizontal, >=260 vertical) for infinite draft desk', () => {
    const geom = (ref) => ({
      symbolUuid: `sym-${ref}`,
      bodyBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
      fullBBox: { minX: -25, minY: -18, maxX: 25, maxY: 18 },
      pins: [
        { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
        { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
      ],
    });
    const components = [
      { ref: 'R1', value: '10k', package: '0603', lcsc: 'C1' },
      { ref: 'R2', value: '10k', package: '0603', lcsc: 'C2' },
      { ref: 'R3', value: '10k', package: '0603', lcsc: 'C3' },
      { ref: 'R4', value: '10k', package: '0603', lcsc: 'C4' },
    ];
    const prior = {
      components: components.map((c, idx) => ({
        ref: c.ref,
        x_norm: 0.2 + idx * 0.2,
        y_norm: 0.5,
        rotation: 0,
        block_id: idx + 1,
        role: 'passive',
      })),
      blocks: components.map((c, idx) => ({
        id: idx + 1,
        refs: [c.ref],
      })),
      nets: [],
    };
    const safeArea = {
      has_sheet: true,
      page_size: 'A4',
      show_title_block: false,
      show_border: true,
      sheet_bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
      drawable_bbox: { minX: 25, minY: 25, maxX: 1145, maxY: 800 },
      recommended_main_area: { minX: 40, minY: 40, maxX: 1130, maxY: 785 },
    };
    const slots = planOrthogonalSlotsFromDraft(
      prior,
      safeArea,
      [],
      undefined,
      new Map(components.map((c) => [c.ref, geom(c.ref)])),
      {
        components,
        nets: [
          { name: 'NET_A', pins: ['R1.1'] },
          { name: 'NET_B', pins: ['R2.1'] },
          { name: 'NET_C', pins: ['R3.1'] },
          { name: 'NET_D', pins: ['R4.1'] },
        ],
      },
    );
    expect(slots.length).toBe(4);
    const byX = [...slots].sort((a, b) => a.x - b.x || a.y - b.y);
    const sameRow = byX.filter((s) => Math.abs(s.y - byX[0].y) <= 20);
    if (sameRow.length >= 2) {
      expect(sameRow[1].x - sameRow[0].x).toBeGreaterThanOrEqual(220);
    }
    const ys = Array.from(new Set(slots.map((s) => s.y))).sort((a, b) => a - b);
    if (ys.length >= 2) {
      expect(ys[1] - ys[0]).toBeGreaterThanOrEqual(260);
    }
  });

  test('2. sandboxSchBlock sees live-canvas rectangles from fallback blocks and shifts clear of Block 3 frame + title', async () => {
    const pageKey = 'p1_spacing_guard';
    const rGeom = {
      symbolUuid: 'sym-c6',
      bodyBBox: { minX: -10, minY: -20, maxX: 10, maxY: 20 },
      fullBBox: { minX: -15, minY: -25, maxX: 15, maxY: 25 },
      pins: [
        { pinNumber: '1', pinName: '1', x: 0, y: 20, rotation: 90, side: 'top', length: 10 },
        { pinNumber: '2', pinName: '2', x: 0, y: -20, rotation: 270, side: 'bottom', length: 10 },
      ],
    };
    const safeArea = {
      has_sheet: true,
      page_size: 'A4',
      show_title_block: false,
      show_border: true,
      sheet_bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
      drawable_bbox: { minX: 25, minY: 25, maxX: 1145, maxY: 800 },
      recommended_main_area: { minX: 40, minY: 40, maxX: 1130, maxY: 785 },
    };
    storeCachedDraftBlueprint(
      pageKey,
      {
        suggested_slots: [{ ref: 'C6', x: 600, y: 760, rotation: 0 }],
        micro_blocks: [{ block_id: 5, refs: ['C6'] }],
        wiring_guide: { power_flags: [{ net: 'VSYS_3V0' }, { net: 'GND' }], net_ports: [] },
      },
      [
        { name: 'VSYS_3V0', pins: ['C6.1'] },
        { name: 'GND', pins: ['C6.2'] },
      ],
      {
        geomByRef: new Map([['C6', rGeom]]),
        specByRef: new Map([['C6', { ref: 'C6', lcsc: 'C1525', value: '100uF' }]]),
        deviceByRef: new Map(),
        safeArea,
        pageName: pageKey,
        pageUuid: pageKey,
      },
    );

    // Live bridge has Block 3's dashed rectangle [500..900, 480..760] (never recorded in committedBoxesByPage!)
    const mockBridge = {
      async callEda(method) {
        if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
          return { documentType: 1, uuid: pageKey, name: pageKey };
        }
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
          return { uuid: pageKey, name: pageKey, schematicName: 'Main', showTitleBlock: false };
        }
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
          return [{ uuid: pageKey, name: pageKey }];
        }
        if (method === 'sch_PrimitiveComponent.getAll') return [];
        if (method === 'sch_PrimitiveWire.getAll') return [];
        if (method === 'sch_PrimitiveRectangle.getAll') {
          // topLeftX=500, topLeftY=760, width=400, height=280 => minX=500, maxX=900, minY=480, maxY=760 (+55 title => maxY=815)
          return [{ primitiveId: 'rect_block3', topLeftX: 500, topLeftY: 760, width: 400, height: 280 }];
        }
        return [];
      },
    };

    // Case A: automatic placement sees Block 3's live dashed frame and shifts well clear!
    const autoRes = await sandboxSchBlock(
      {
        target_page: pageKey,
        block_id: 5,
        refs: ['C6'],
        work: [
          { name: 'VSYS_3V0', kind: 'flags', pins: ['C6.1'] },
          { name: 'GND', kind: 'flags', pins: ['C6.2'] },
        ],
      },
      mockBridge,
    );
    expect(autoRes.ok).toBe(true);
    expect(autoRes.shifted_from_committed).toBeDefined();
    const c6 = autoRes.placements[0];
    const clearRight = c6.x > 1000;
    const clearAbove = c6.y > 900;
    expect(clearRight || clearAbove).toBe(true);

    // Case B: even explicit override landing on Block 3's title (600, 810) is auto-shifted well clear of Block 3!
    const ovRes = await sandboxSchBlock(
      {
        target_page: pageKey,
        block_id: 5,
        refs: ['C6'],
        overrides: [{ ref: 'C6', x: 600, y: 810, rotation: 0 }],
        work: [
          { name: 'VSYS_3V0', kind: 'flags', pins: ['C6.1'] },
          { name: 'GND', kind: 'flags', pins: ['C6.2'] },
        ],
      },
      mockBridge,
    );
    expect(ovRes.ok).toBe(true);
    expect(ovRes.shifted_from_committed).toBeDefined();
    const c6b = ovRes.placements[0];
    expect(c6b.x > 1000 || c6b.y > 900).toBe(true);
  });

  test('3. schScriptAgent breaks C1 self-collision deadlock via auto-reconcile and skips review-lock on SESSION_DEAD mutate', async () => {
    const dir = makeTmp('eda-sch-deadlock-');
    const modDir = path.join(dir, '.eda-agent', 'modules', 'T1');
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(
      path.join(modDir, 'circuit.yaml'),
      JSON.stringify({
        task_id: 'T1',
        components: [
          { ref: 'R1', lcsc: 'C100', value: '10k' },
          { ref: 'C1', lcsc: 'C200', value: '100nF' },
        ],
        nets: {
          VCC: ['R1.1', 'C1.1'],
          GND: ['R1.2', 'C1.2'],
        },
      }),
      'utf8',
    );

    const replies = [];
    const post = async (url) => {
      if (replies.length > 0) return replies.shift();
      if (url === '/api/eda/sch/place') {
        return {
          ok: true,
          preview_only: true,
          page: 'P1',
          draft_plan: {
            micro_blocks: [{ refs: ['R1', 'C1'], logical_block_id: 1 }],
            wiring_guide: { power_flags: [{ net: 'VCC' }, { net: 'GND' }], net_ports: [] },
          },
        };
      }
      return { ok: true };
    };

    const script = registerSchScript(
      { on: () => {}, appendEntry: () => {} },
      post,
      'P1',
      'page-uuid-1',
      'T1',
      { managedByCotGuard: true },
    );
    const ctx = { cwd: dir, page: 'P1', signal: undefined };

    // 1. Preview establishes Block 1 [R1, C1]
    const prev = await script.place({ preview_only: true }, ctx);
    expect(prev.ok).toBe(true);

    // 2. Partial placement lands R1; C1 stays remaining
    replies.push({ ok: true, placed: [{ ref: 'R1' }], errors: ['C1 SESSION_DEAD'] });
    const p1 = await script.place({ block_action: 'place', block_id: 1 }, ctx);
    expect(p1.block.remaining).toEqual(['C1']);

    // 3. Mutate (delete C1) hits SESSION_DEAD -> must NOT lock block into phase='review'
    replies.push({ ok: false, error: "[SESSION_DEAD] session 'f957c1da' render is gone", status: 500 });
    const mRes = await script.mutate('/api/eda/sch/edit', { action: 'delete', designators: ['C1'] }, 5000, ctx);
    expect(mRes.ok).toBe(false);
    expect(mRes.block.phase).toBe('place');

    // 4. Attempting to place C1 returns self-collision (C1 already on canvas!) -> auto-reconciles & clears remaining!
    replies.push({
      ok: false,
      blocked_by_collision: true,
      collisions: ['本体重叠: C1 [171.5..188.5, 949.5..970.5] 与 C1 [171.5..188.5, 949.5..970.5] 重叠'],
    });
    replies.push({
      ok: true,
      page: { uuid: 'page-uuid-1', name: 'P1' },
      parts: [
        { designator: 'R1', lcsc: 'C100' },
        { designator: 'C1', lcsc: 'C200' },
      ],
    });
    const p2 = await script.place({ block_action: 'place', block_id: 1, components: [{ ref: 'C1', x: 180, y: 960 }] }, ctx);
    expect(p2.ok).toBe(true);
    expect(p2.reconciled_from_canvas).toBe(true);
    expect(p2.block.remaining).toEqual([]);
    expect(p2.block.phase).toBe('connect');
  });

  test('4. script escalates D3 blueprint pinout inversion via submit_artifact(status=blocked) and seamlessly resyncs via block_action=status after orchestrator fixes circuit.yaml', async () => {
    const dir = makeTmp('eda-sch-blueprint-resync-');
    const modDir = path.join(dir, '.eda-agent', 'modules', 'T1-power');
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.eda-agent', 'plan.yaml'),
      [
        'project: "电波钟"',
        'version: 1',
        'tasks:',
        '  - id: T1-power',
        '    title: "USB-C 5V 供电"',
        '    in_scope: ["USB-C 输入与 TVS 保护"]',
        '    out_of_scope: []',
        '    depends_on: []',
        '    gate_mode: after_selection_locked',
        '    status: scripting',
        '    target_page: P1_Power_USB',
        '',
      ].join('\n'),
      'utf8',
    );
    const circuitPath = path.join(modDir, 'circuit.yaml');
    const brokenBlueprint = {
      task_id: 'T1-power',
      components: [
        { ref: 'D3', lcsc: 'C2857263', value: 'SMF5.0A' },
        { ref: 'C1', lcsc: 'C440198', value: '10uF' },
        { ref: 'R7', lcsc: 'C25905', value: '1k' },
      ],
      nets: {
        // Inverted D3 polarity: D3.2 wrongly on VBUS_5V, D3.1 wrongly on GND
        VBUS_5V: ['D3.2', 'C1.1', 'R7.1'],
        GND: ['D3.1', 'C1.2', 'R7.2'],
      },
    };
    fs.writeFileSync(circuitPath, JSON.stringify(brokenBlueprint), 'utf8');

    const post = async (url, body) => {
      if (url === '/api/eda/sch/place' && body.preview_only) {
        return {
          ok: true,
          preview_only: true,
          page: 'P1_Power_USB',
          draft_plan: {
            micro_blocks: [
              { refs: ['D3', 'C1'], logical_block_id: 1 },
              { refs: ['R7'], logical_block_id: 2 },
            ],
            wiring_guide: { power_flags: [{ net: 'VBUS_5V' }, { net: 'GND' }], net_ports: [] },
          },
        };
      }
      if (url === '/api/eda/sch/place') {
        return { ok: true, placed: body.components };
      }
      if (url === '/api/eda/sch/connect') {
        return { ok: true, created: { wires: 2, flags: 2 } };
      }
      if (url === '/api/eda/inspect/netlist') {
        return {
          ok: true,
          netlist_source: 'schematic',
          physical: {
            uuid: 'page-uuid-t1',
            name: 'P1_Power_USB',
            refs: ['D3', 'C1'],
            groups: { 'D3.1': 0, 'C1.1': 0, 'D3.2': 1, 'C1.2': 1 },
          },
          components: [
            {
              designator: 'D3',
              page: 'P1_Power_USB',
              pins: [
                { pin: '1', net: 'VBUS_5V' },
                { pin: '2', net: 'GND' },
              ],
            },
            {
              designator: 'C1',
              page: 'P1_Power_USB',
              pins: [
                { pin: '1', net: 'VBUS_5V' },
                { pin: '2', net: 'GND' },
              ],
            },
          ],
        };
      }
      return { ok: true };
    };

    const script = registerSchScript(
      { on: () => {}, appendEntry: () => {} },
      post,
      'P1_Power_USB',
      'page-uuid-t1',
      'T1-power',
      { managedByCotGuard: true },
    );
    const ctx = { cwd: dir, page: 'P1_Power_USB', signal: undefined };

    // 1. Preview & place Block 1 [D3, C1]
    expect((await script.place({ preview_only: true }, ctx)).ok).toBe(true);
    expect((await script.place({ block_action: 'place', block_id: 1 }, ctx)).ok).toBe(true);

    // 2. Trying to wire real pinout (D3.1->VBUS_5V, D3.2->GND) is blocked by stale inverted blueprint
    const badConnect = await script.connect(
      {
        flags: [
          { net: 'VBUS_5V', pin: 'D3.1' },
          { net: 'GND', pin: 'D3.2' },
        ],
      },
      ctx,
    );
    expect(badConnect.ok).toBe(false);
    expect(badConnect.error).toContain('status="blocked"');
    expect(badConnect.error).toContain('blueprint_net_conflict');

    // 3. Script escalates via executeSubmitArtifact(status="blocked") -> bypasses beforeSubmit, records blocker, wakes parent!
    const notifiedPayloads = [];
    const fakeRt = {
      env: { agentRole: 'script', currentSessionId: 'sess-script-t1' },
      script,
      async postJson(endpoint, body) {
        expect(endpoint).toBe('/api/workflow/artifact');
        return submitModuleArtifact(dir, body);
      },
      async postPinionJson(endpoint, body) {
        expect(endpoint).toBe('/api/eda/subsession');
        notifiedPayloads.push(body);
        // Pinion wraps response inside `{ ok: true, data: ... }` envelope
        return { ok: true, data: { ok: true, notified: true, parent_session_id: 'sess-orch-1' } };
      },
    };
    const escRes = await executeSubmitArtifact(
      fakeRt,
      {
        task_id: 'T1-power',
        status: 'blocked',
        blocker_kind: 'blueprint_net_conflict',
        summary: 'D3(SMF5.0A) 实测 1=C, 2=A，但 circuit.yaml nets 写反',
        suggested_fix: 'VBUS_5V 改为 D3.1，GND 改为 D3.2',
      },
      undefined,
      { cwd: dir },
    );
    expect(escRes.isError).toBeFalsy();
    const escBody = JSON.parse(escRes.content[0].text);
    expect(escBody.blocked).toBe(true);
    expect(escBody.status).toBe('blocked');
    expect(escBody.parent_callback_scheduled).toBe(true);
    expect(escBody.next_step).toContain('自动回调唤醒主会话');
    expect(notifiedPayloads).toHaveLength(1);
    expect(notifiedPayloads[0].gate_action).toBe('script_blocked');
    expect(notifiedPayloads[0].new_status).toBe('blocked');
    expect(notifiedPayloads[0].verdict).toBe('blueprint_net_conflict');
    // Plan task stays scripting (NEVER falsely marked completed!)
    const planText = fs.readFileSync(path.join(dir, '.eda-agent', 'plan.yaml'), 'utf8');
    expect(planText).toContain('status: scripting');
    expect(planText).not.toContain('status: completed');

    // 4. Orchestrator fixes circuit.yaml (D3.1->VBUS_5V, D3.2->GND)
    const fixedBlueprint = {
      ...brokenBlueprint,
      nets: {
        VBUS_5V: ['D3.1', 'C1.1', 'R7.1'],
        GND: ['D3.2', 'C1.2', 'R7.2'],
      },
    };
    fs.writeFileSync(circuitPath, JSON.stringify(fixedBlueprint), 'utf8');

    // Blind connect before status resync still fails safely and points to block_action="status"
    const preSyncConnect = await script.connect({ flags: [{ net: 'VBUS_5V', pin: 'D3.1' }] }, ctx);
    expect(preSyncConnect.ok).toBe(false);
    expect(preSyncConnect.error).toContain('block_action="status"');

    // 5. Explicit block_action="status" resyncs blueprint hash & wiring cleanly (NO DEADLOCK!)
    const synced = await script.place({ block_action: 'status' }, ctx);
    expect(synced.ok).toBe(true);
    expect(synced.blueprint_resynced).toBe(true);
    expect(synced.changed_nets).toEqual(['GND', 'VBUS_5V']);
    expect(synced.block.phase).toBe('connect');
    const vbusWiring = synced.block.wiring.filter((w) => w.net === 'VBUS_5V').flatMap((w) => w.pins);
    const gndWiring = synced.block.wiring.filter((w) => w.net === 'GND').flatMap((w) => w.pins);
    expect(vbusWiring).toContain('D3.1');
    expect(gndWiring).toContain('D3.2');

    // 6. Connecting with fixed pinout now succeeds and advances cleanly to Block 2!
    const okConnect = await script.connect(
      {
        flags: [
          { net: 'VBUS_5V', pins: ['D3.1', 'C1.1'] },
          { net: 'GND', pins: ['D3.2', 'C1.2'] },
        ],
      },
      ctx,
    );
    expect(okConnect.ok).toBe(true);
    expect(okConnect.block.block_id).toBe(2);
    expect(okConnect.block.refs).toEqual(['R7']);
  });
});
