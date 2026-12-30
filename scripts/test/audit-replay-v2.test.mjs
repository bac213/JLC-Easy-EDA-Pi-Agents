import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createZipBuffer,
  compileReplayBundle,
  computeLedgerEntryHash,
  GENESIS_HASH,
  replayBundle,
  runCli,
  sha256Hex,
  verifyBundle,
} from '../audit-bundle.mjs';
import {
  CANVAS_REPLAY_SCHEMA,
  CANVAS_SNAPSHOT_SCHEMA,
  compileCanvasReplayV2FromEntries,
  runCanvasReplayV2,
} from '../audit-replay-v2.mjs';

function makeSignedBundle(payloadMap, schema = 'eda-audit-bundle/v1') {
  const manifestFiles = [];
  const checksumLines = [];
  const rawEntries = [];

  for (const [p, content] of Object.entries(payloadMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const hash = sha256Hex(buf);
    manifestFiles.push({ path: p, bytes: buf.length, sha256: hash });
    checksumLines.push(`${hash}  ${p}`);
    rawEntries.push({ path: p, data: buf });
  }

  const manifest = {
    schema,
    bundle_id: 'aud_test_v2_001',
    exported_at: '2026-12-30T10:00:00.000Z',
    project: { name: 'Demo555', domain: 'mixed' },
    environment: { pinion_version: '0.3.2-rc.3', git_commit: '4c6b05f12345' },
    summary: { assistantTurns: 10, totalTokens: 12000 },
    verdicts: {},
    ledger_verification: { present: true, valid: true, entry_count: 1 },
    files: manifestFiles,
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  checksumLines.unshift(`${sha256Hex(manifestBuf)}  manifest.json`);

  return createZipBuffer([
    { path: 'manifest.json', data: manifestBuf },
    { path: 'SHA256SUMS.txt', data: checksumLines.join('\n') + '\n' },
    ...rawEntries,
  ]);
}

function makeLedgerEntry(seq, prevHash, overrides) {
  const base = {
    schema: 'eda-ops-ledger/v1',
    seq,
    ts: `2026-12-30T10:00:0${seq}.000Z`,
    trace_id: `tr_${seq}`,
    session_id: 'sess-1',
    role: 'script',
    module_id: null,
    dispatch_epoch: 1,
    method: 'POST',
    endpoint: '/api/eda/sch/block-sandbox',
    category: 'sch_write',
    mutating: false,
    status: 200,
    ok: true,
    duration_ms: 15,
    request: {},
    response_summary: { ok: true },
    response_sha256: sha256Hex(`r_${seq}`),
    prev_hash: prevHash,
    ...overrides,
  };
  return { ...base, entry_hash: computeLedgerEntryHash(base) };
}

function makeLegacyV1Entries() {
  const sbLedger = makeLedgerEntry(1, GENESIS_HASH, {
    endpoint: '/api/eda/sch/block-sandbox',
    request: {
      target_page: 'P1_Power_USB',
      block_id: 1,
      refs: ['U1', 'C1'],
      work: ['place U1'],
      components: [{ ref: 'U1', x: 100, y: 200, rotation: 0 }],
    },
  });

  const planSteps = [
    {
      step: 1,
      kind: 'mutate',
      role: 'script',
      session_id: 'Sw-7uv5-Dhhz',
      endpoint: '/api/eda/sch/block-commit',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { cwd: 'E:\\old\\ws', target_page: 'P1_Power_USB', block_id: 1, refs: ['U1', 'C1'], work: ['place U1'] },
    },
    {
      step: 2,
      kind: 'mutate',
      role: 'script',
      session_id: 'Sw-7uv5-Dhhz',
      endpoint: '/api/eda/sch/block-commit',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { cwd: 'E:\\old\\ws', target_page: 'P2_LED', block_id: 1, refs: ['U2', 'R10'], work: ['place U2'] },
    },
    {
      step: 3,
      kind: 'mutate',
      role: 'script',
      endpoint: '/api/eda/sch/block-commit',
      method: 'POST',
      replayable: true,
      expected_ok: false,
      body: { target_page: 'P2_LED', block_id: 9 },
    },
    {
      step: 4,
      kind: 'mutate',
      role: 'script',
      endpoint: '/api/eda/sch/edit',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { action: 'delete', ids: ['old_1'] },
    },
    {
      step: 5,
      kind: 'mutate',
      role: 'script',
      endpoint: '/api/eda/sch/tidy',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { target_page: 'P1_Power_USB' },
    },
    {
      step: 6,
      kind: 'mutate',
      role: 'pcb_floorplan',
      endpoint: '/api/eda/pcb/board-outline',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { origin_x_mm: 0, origin_y_mm: 0, width_mm: 50, height_mm: 80 },
    },
    {
      step: 7,
      kind: 'mutate',
      role: 'pcb_floorplan',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { tool_id: 'route.rust_3d', apply: false, cwd: 'E:\\old\\ws', params: { nets: ['$1N87', '$2N29'], layers: [1, 2] } },
    },
    {
      step: 8,
      kind: 'mutate',
      role: 'pcb_floorplan',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { tool_id: 'route.rust_3d', apply: false, params: { nets: ['$1N99', 'VCC'], layers: [1, 2] } },
    },
    {
      step: 9,
      kind: 'mutate',
      role: 'pcb_floorplan',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { tool_id: 'route.ripup_nets', params: { nets: ['$1N87', '$2N1'] } },
    },
    {
      step: 10,
      kind: 'mutate',
      role: 'pcb_floorplan',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { mode: 'cli_script', script: 'readFile("pcb-staged/stg_abc.json")' },
    },
    {
      step: 11,
      kind: 'mutate',
      role: 'pcb_silkscreen',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { tool_id: 'silk.auto_annotations', params: { use_reverse_bars: true } },
    },
    {
      step: 12,
      kind: 'mutate',
      role: 'pcb_silkscreen',
      endpoint: '/api/eda/pcb/tools/run',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { tool_id: 'silk.annotate', params: { delete_text_ids: ['de01a546a0570663'] } },
    },
    {
      step: 13,
      kind: 'mutate',
      role: 'pcb_review',
      endpoint: '/api/eda/pcb/patch',
      method: 'POST',
      replayable: true,
      expected_ok: true,
      body: { action: 'undo' },
    },
  ];

  const legacySessionJsonl = [
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            name: 'eda_sch_place',
            arguments: {
              block_action: 'sandbox',
              block_id: 1,
              components: [{ ref: 'R10', x: 430, y: 260, rotation: 0 }],
            },
          },
          {
            type: 'toolCall',
            name: 'eda_sch_place',
            arguments: {
              block_action: 'sandbox',
              target_page: 'P1_Power_USB',
              block_id: 1,
              components: [{ ref: 'SHOULD_LOSE_TO_LEDGER', x: 1, y: 2, rotation: 0 }],
            },
          },
        ],
      },
    }),
  ].join('\n');

  const timeline = [
    { seq: 1, ts: '2026-12-30T10:00:01Z', role: 'script', kind: 'cot_circuit_breaker', text: '32k breaker' },
    {
      seq: 2,
      ts: '2026-12-30T10:00:02Z',
      role: 'script',
      kind: 'tool_result',
      isError: true,
      toolName: 'eda_sch_place',
      resultPreview: "ENOENT E:\\rwkk\\release\\agent\\workspaces\\649cf844c18807efa12d829ef5d7e448a4ba4f6b51ae8a82cc468bcbd64d07d\\foo.yaml",
    },
    { seq: 3, ts: '2026-12-30T10:00:03Z', role: 'orchestrator', kind: 'compaction', text: 'compacted' },
  ];

  const planYaml = [
    'modules:',
    '  - id: T1-power',
    '    target_page: P1_Power_USB',
    '  - id: T2-led',
    '    target_page: P2_LED',
  ].join('\n');

  const circuitYaml = [
    'components:',
    '  - ref: U1',
    '    lcsc: C12345',
    '    value: TP4056',
    '    package: SOP-8',
    'nets:',
    '  VCC:',
    '    - U1.4',
  ].join('\n');

  return {
    'manifest.json': JSON.stringify({
      schema: 'eda-audit-bundle/v1',
      bundle_id: 'aud_legacy_01',
      project: { name: '555Demo', domain: 'mixed' },
      environment: { pinion_version: '0.3.2-rc.2', git_commit: 'abc1234' },
    }),
    'operations/ops-ledger.jsonl': JSON.stringify(sbLedger) + '\n',
    'operations/replay-plan.json': JSON.stringify({ schema: 'eda-replay-plan/v1', steps: planSteps }),
    'timeline.jsonl': timeline.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'sessions/06-script-Sw-7uv5-Dhhz.jsonl': legacySessionJsonl,
    'workspace/.eda-agent/plan.yaml': planYaml,
    'workspace/.eda-agent/pcb-constraints.yaml': 'default_via_hole_mm: 0.3\n',
    'workspace/.eda-agent/modules/T1-power/circuit.yaml': circuitYaml,
  };
}

describe('compileCanvasReplayV2FromEntries', () => {
  test('compiles legacy v1 bundle into self-contained beauty + director v2 replay', () => {
    const rawMap = makeLegacyV1Entries();
    const entries = new Map(Object.entries(rawMap).map(([k, v]) => [k, Buffer.from(v, 'utf8')]));
    const v2 = compileCanvasReplayV2FromEntries(entries, { bundle_id: 'aud_legacy_01' });

    expect(v2.schema).toBe(CANVAS_REPLAY_SCHEMA);
    expect(v2.version_contract.execution_mode).toBe('tool_compat');
    expect(v2.preflight.pages.map((p) => p.name)).toEqual(['P1_Power_USB', 'P2_LED']);
    expect(v2.preflight.modules).toHaveLength(1);
    expect(v2.preflight.modules[0].module_id).toBe('T1-power');
    expect(v2.preflight.pcb_constraints_yaml).toContain('default_via_hole_mm: 0.3');

    // Sandbox overrides: ledger wins for P1_Power_USB::1, transcript fills P2_LED::1
    const byKey = new Map(v2.preflight.sandbox_overrides.map((s) => [`${s.target_page}::${s.block_id}`, s]));
    expect(byKey.get('P1_Power_USB::1').source).toBe('ops_ledger');
    expect(byKey.get('P1_Power_USB::1').components[0].ref).toBe('U1');
    expect(byKey.get('P2_LED::1').source).toBe('session_transcript');
    expect(byKey.get('P2_LED::1').components[0].ref).toBe('R10');

    // Beauty track normalization & dead-end pruning
    const beauty = v2.tracks.beauty;
    expect(beauty.some((s) => s.origin_step === 3)).toBe(false); // failed step dropped
    expect(beauty.some((s) => s.endpoint === '/api/eda/sch/edit')).toBe(false);
    expect(beauty.some((s) => s.endpoint === '/api/eda/sch/tidy')).toBe(false);
    expect(beauty.some((s) => s.endpoint === '/api/eda/pcb/patch')).toBe(false);
    expect(beauty.some((s) => s.body?.tool_id === 'route.ripup_nets')).toBe(false);
    expect(beauty.some((s) => String(s.body?.script || '').includes('pcb-staged'))).toBe(false);
    expect(beauty.some((s) => s.body?.tool_id === 'silk.annotate')).toBe(false); // empty after delete_text_ids stripped

    const routeShots = beauty.filter((s) => s.body?.tool_id === 'route.rust_3d');
    expect(routeShots).toHaveLength(1); // deduplicated redundant full-board live_non_gnd route
    expect(routeShots[0].nets_policy).toBe('live_non_gnd');
    expect(routeShots[0].body.apply).toBe(true);
    expect(routeShots[0].body.params.nets).toBeUndefined();
    expect(routeShots[0].body.cwd).toBeUndefined();

    const silkShot = beauty.find((s) => s.body?.tool_id === 'silk.auto_annotations');
    expect(silkShot.body.params.use_reverse_bars).toBe(false);
    expect(silkShot.normalized).toContain('use_reverse_bars=false');

    const outlineShot = beauty.find((s) => s.endpoint === '/api/eda/pcb/board-outline');
    expect(outlineShot.camera.mode).toBe('region_mil');
    expect(outlineShot.camera.box_mil.right).toBeCloseTo(54 / 0.0254, 1);

    // Director track preserves drama beats & redacts workspace path
    expect(v2.tracks.director.drama).toHaveLength(3);
    expect(v2.tracks.director.drama[1].detail).toContain('<workspace>/');
    expect(v2.tracks.director.drama[1].detail).not.toContain('649cf844c18807efa12d829ef5d7e448a4ba4f6b51ae8a82cc468bcbd64d07d');
  });

  test('switches execution_mode to native_ir when canvas-snapshot.json is present', () => {
    const rawMap = makeLegacyV1Entries();
    rawMap['operations/canvas-snapshot.json'] = JSON.stringify({
      schema: CANVAS_SNAPSHOT_SCHEMA,
      easyeda_version: '4.1.128',
      meta: { outline_count: 1, track_count: 1 },
      native_ops: [
        { op: 'pcb.board_outline', points_mm: [[0, 0], [50, 0], [50, 80], [0, 80]], line_width_mm: 0.2 },
        { op: 'pcb.add_track', net: 'VCC', layer: 1, width_mm: 0.25, points_mm: [[1, 1], [10, 1]] },
      ],
    });
    const entries = new Map(Object.entries(rawMap).map(([k, v]) => [k, Buffer.from(v, 'utf8')]));
    const v2 = compileCanvasReplayV2FromEntries(entries, {});
    expect(v2.version_contract.execution_mode).toBe('native_ir');
    expect(v2.version_contract.easyeda_version).toBe('4.1.128');
    expect(v2.tracks.beauty).toHaveLength(2);
    expect(v2.tracks.beauty_tool_compat.length).toBeGreaterThan(0);
  });
});

describe('runCanvasReplayV2', () => {
  test('tool_compat runs preflight -> commit -> live pad nets -> pre/post camera', async () => {
    const rawMap = makeLegacyV1Entries();
    const entries = new Map(Object.entries(rawMap).map(([k, v]) => [k, Buffer.from(v, 'utf8')]));
    const v2 = compileCanvasReplayV2FromEntries(entries, { bundle_id: 'aud_legacy_01' });

    const calls = [];
    const mockFetch = async (url, init) => {
      const u = new URL(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ path: u.pathname, body });

      if (u.pathname === '/api/agent/identity/register') {
        return new Response(JSON.stringify({ ok: true, identityToken: `tok_${body.role}` }), { status: 200 });
      }
      if (u.pathname === '/api/eda/pcb/tools/run' && body.mode === 'cli_script' && body.read_only === true) {
        if (String(body.script).includes('pcb_PrimitivePad')) {
          return new Response(JSON.stringify({ ok: true, result: { value: { ok: true, nets: ['GND', '$1N307', 'VCC'] } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { value: { ok: true } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await runCanvasReplayV2(v2, {
      daemon: 'http://127.0.0.1:49999',
      controlSecret: 'test-secret',
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    expect(res.ok).toBe(true);
    expect(res.execution_mode).toBe('tool_compat');
    expect(res.preflight.pages).toBe(2);
    expect(res.preflight.modules_primed).toBe(1);
    expect(res.preflight.sandbox_applied).toBe(2);

    const nonAuth = calls.filter((c) => c.path !== '/api/agent/identity/register');
    const firstEnsureIdx = nonAuth.findIndex((c) => c.path === '/api/eda/sch/ensure-page');
    const previewIdx = nonAuth.findIndex((c) => c.path === '/api/eda/sch/place' && c.body.preview_only === true);
    const sandboxIdx = nonAuth.findIndex((c) => c.path === '/api/eda/sch/block-sandbox');
    const commitIdx = nonAuth.findIndex((c) => c.path === '/api/eda/sch/block-commit');
    expect(firstEnsureIdx).toBeGreaterThanOrEqual(0);
    expect(previewIdx).toBeGreaterThan(firstEnsureIdx);
    expect(sandboxIdx).toBeGreaterThan(previewIdx);
    expect(commitIdx).toBeGreaterThan(sandboxIdx);

    const routeCall = nonAuth.find((c) => c.path === '/api/eda/pcb/tools/run' && c.body.tool_id === 'route.rust_3d');
    expect(routeCall.body.apply).toBe(true);
    expect(routeCall.body.params.nets).toEqual(['$1N307', 'VCC']);

    const cameraCalls = nonAuth.filter(
      (c) => c.path === '/api/eda/pcb/tools/run' && c.body.read_only === true && String(c.body.script).includes('dmt_EditorControl'),
    );
    expect(cameraCalls.length).toBe(res.summary.total * 2); // pre + post
  });

  test('native_ir replays pure geometry via cli_script and surfaces inner errors', async () => {
    const v2 = {
      schema: CANVAS_REPLAY_SCHEMA,
      bundle_id: 'aud_native_01',
      version_contract: { execution_mode: 'native_ir' },
      preflight: { pages: [{ name: 'P1' }], modules: [], sandbox_overrides: [] },
      tracks: {
        beauty: [
          { op: 'pcb.board_outline', points_mm: [[0, 0], [50, 0], [50, 80], [0, 80]], line_width_mm: 0.2 },
          { op: 'pcb.move_component', ref: 'U1', x_mm: 12, y_mm: 24, rotation_deg: 90, layer: 1 },
          { op: 'pcb.add_track', net: 'VCC', layer: 1, width_mm: 0.25, points_mm: [[1, 1], [2, 2]] },
          { op: 'pcb.add_track', net: 'VCC', layer: 1, width_mm: 0.25, points_mm: [[2, 2], [3, 3]] },
          { op: 'pcb.add_via', net: 'GND', x_mm: 5, y_mm: 5, hole_mm: 0.3, diameter_mm: 0.6 },
          { op: 'pcb.add_pour', net: 'GND', layer: 1, points_mm: [[0, 0], [50, 0], [50, 80], [0, 80]], fill_method: 'solid', preserve_silos: false, pour_name: 'GND_T', priority: 0, line_width_mm: 0.254 },
          { op: 'pcb.add_silk_text', layer: 3, x_mm: 5, y_mm: 5, text: '555', font_family: 'default', font_size_mm: 1, line_width_mm: 0.15, align_mode: 5, rotation_deg: 0, mirror: false, reverse: true },
        ],
      },
    };

    const calls = [];
    const mockFetch = async (url, init) => {
      const u = new URL(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ path: u.pathname, body });
      if (u.pathname === '/api/agent/identity/register') {
        return new Response(JSON.stringify({ ok: true, identityToken: 'tok' }), { status: 200 });
      }
      if (body.read_only === false && String(body.script).includes('"op":"pcb.move_component"')) {
        return new Response(JSON.stringify({ ok: true, result: { value: { ok: false, error: 'component not found: U1' } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { value: { ok: true } } }), { status: 200 });
    };

    const res = await runCanvasReplayV2(v2, {
      daemon: 'http://127.0.0.1:49999',
      controlSecret: 'test-secret',
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    expect(res.execution_mode).toBe('native_ir');
    expect(res.ok).toBe(false);
    expect(res.summary.total).toBe(7);
    expect(res.summary.matched).toBe(6);
    expect(res.summary.failed).toBe(1);
    expect(res.results[1].error).toContain('component not found: U1');

    // Never invokes legacy block-commit / route.rust_3d / ensure-page
    expect(calls.some((c) => c.path === '/api/eda/sch/block-commit')).toBe(false);
    expect(calls.some((c) => c.path === '/api/eda/sch/ensure-page')).toBe(false);
    expect(calls.some((c) => c.body?.tool_id === 'route.rust_3d')).toBe(false);

    // Camera only triggers at op-type transitions (6 distinct types * 2 = 12, NOT 14)
    const camCalls = calls.filter((c) => c.body?.read_only === true);
    expect(camCalls.length).toBe(12);

    // Silk text script forces reverse=false regardless of input
    const silkScript = calls.find((c) => c.body?.read_only === false && String(c.body?.script).includes('"op":"pcb.add_silk_text"')).body.script;
    expect(silkScript).toContain('false, // force reverse=false');
  });
});

describe('CLI compile-replay, v2 manifest acceptance, and --track beauty', () => {
  test('accepts eda-audit-bundle/v2 manifest, compiles offline, and dry-runs --track beauty', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-replay-v2-test-'));
    try {
      const legacy = makeLegacyV1Entries();
      delete legacy['manifest.json'];
      const zipBuf = makeSignedBundle(legacy, 'eda-audit-bundle/v2');
      const zipPath = path.join(tmpDir, 'bundle-v2.zip');
      const outPath = path.join(tmpDir, 'canvas-replay.json');
      fs.writeFileSync(zipPath, zipBuf);

      const v = verifyBundle(zipPath);
      expect(v.valid).toBe(true);
      expect(v.schema).toBe('eda-audit-bundle/v2');

      const outLines = [];
      const errLines = [];
      const code = await runCli(['compile-replay', zipPath, '--out', outPath], {
        stdout: (m) => outLines.push(m),
        stderr: (m) => errLines.push(m),
      });
      expect(code).toBe(0);
      expect(errLines).toHaveLength(0);
      expect(fs.existsSync(outPath)).toBe(true);
      const compiled = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(compiled.schema).toBe(CANVAS_REPLAY_SCHEMA);

      const dry = await replayBundle(zipPath, { track: 'beauty' });
      expect(dry.ok).toBe(true);
      expect(dry.mode).toBe('dry-run');
      expect(dry.schema).toBe(CANVAS_REPLAY_SCHEMA);
      expect(dry.execution_mode).toBe('tool_compat');
      expect(dry.preflight.pages).toBe(2);

      // Tamper refusal
      const tampered = Buffer.from(zipBuf);
      tampered[Math.floor(tampered.length / 2)] ^= 0x01;
      const tamperedPath = path.join(tmpDir, 'tampered.zip');
      fs.writeFileSync(tamperedPath, tampered);
      expect(() => compileReplayBundle(tamperedPath)).toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
