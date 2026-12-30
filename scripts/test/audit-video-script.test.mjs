import { afterEach, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BUNDLE_SCHEMA,
  GENESIS_HASH,
  LEDGER_SCHEMA,
  REPLAY_PLAN_SCHEMA,
  REPRO_CASE_SCHEMA,
  computeLedgerEntryHash,
  createZipBuffer,
  exportVideoScript,
  replayBundle,
  runCli,
  sha256Hex,
} from '../audit-bundle.mjs';
import { VIDEO_SCRIPT_SCHEMA } from '../audit-video-script.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'audit-video-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 1x1 transparent PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function buildSignedVideoBundle(overrides = {}) {
  let prevHash = GENESIS_HASH;
  const rawLedger = [
    {
      session_id: 's1',
      role: 'orchestrator',
      kind: 'mutate',
      category: 'workflow',
      method: 'POST',
      endpoint: '/api/workflow/plan',
      ok: true,
    },
    {
      session_id: 's2',
      role: 'script',
      kind: 'mutate',
      category: 'sch',
      method: 'POST',
      endpoint: '/api/eda/sch/block-commit',
      ok: false,
    },
    {
      session_id: 's2',
      role: 'script',
      kind: 'mutate',
      category: 'sch',
      method: 'POST',
      endpoint: '/api/eda/sch/block-commit',
      ok: true,
    },
    {
      session_id: 's2',
      role: 'script',
      kind: 'verify_gate',
      category: 'sch_drc',
      method: 'POST',
      endpoint: '/api/eda/inspect/drc',
      ok: true,
      verdict: 'PASS',
    },
    {
      session_id: 's3',
      role: 'pcb_floorplan',
      kind: 'mutate',
      category: 'pcb',
      method: 'POST',
      endpoint: '/api/eda/pcb/tools/run',
      ok: true,
    },
    {
      session_id: 's3',
      role: 'pcb_floorplan',
      kind: 'mutate',
      category: 'feedback',
      method: 'POST',
      endpoint: '/api/knowledge/lessons/feedback',
      ok: true,
    },
  ];
  const ledgerEntries = rawLedger.map((r, i) => {
    const base = {
      schema: LEDGER_SCHEMA,
      seq: i + 1,
      prev_hash: prevHash,
      ts: `2026-12-30T00:0${i}:00.000Z`,
      ...r,
    };
    const entry_hash = computeLedgerEntryHash(base);
    prevHash = entry_hash;
    return { ...base, entry_hash };
  });
  const ledgerText = ledgerEntries.map((e) => JSON.stringify(e)).join('\n') + '\n';

  const replayPlan = {
    schema: REPLAY_PLAN_SCHEMA,
    source: 'daemon_ledger',
    project_cwd: 'E:/tmp/demo',
    generated_at: '2026-12-30T00:10:00.000Z',
    steps: ledgerEntries.map((e, i) => ({
      step: i + 1,
      source: 'daemon_ledger',
      ts: e.ts,
      session_id: e.session_id,
      role: e.role,
      kind: e.kind,
      category: e.category,
      method: e.method,
      endpoint: e.endpoint,
      body: e.endpoint === '/api/eda/pcb/tools/run' ? { tool_id: 'route.rust_3d' } : { cwd: 'E:/tmp/demo' },
      expected_status: e.ok ? 200 : 400,
      expected_ok: e.ok,
      ...(e.verdict ? { expected_verdict: e.verdict } : {}),
      replayable: true,
    })),
  };

  const tree = [
    { sessionId: 's1', name: 'Orchestrator', agentRole: 'orchestrator', designDomain: 'sch', primaryModel: 'vendor-a/model-1' },
    { sessionId: 's2', name: 'Script', agentRole: 'script', designDomain: 'sch', primaryModel: 'vendor-b/model-2' },
    { sessionId: 's3', name: 'PCB', agentRole: 'pcb_floorplan', designDomain: 'pcb', primaryModel: 'vendor-c/model-3' },
  ];

  const xssTitle = overrides.xssTitle ?? 'ok';
  const timeline = [
    {
      seq: 1,
      ts: '2026-12-30T00:00:00.000Z',
      tsMs: Date.parse('2026-12-30T00:00:00.000Z'),
      sessionId: 's1',
      role: 'orchestrator',
      kind: 'assistant_text',
      text: xssTitle,
    },
    {
      seq: 2,
      ts: '2026-12-30T00:01:00.000Z',
      tsMs: Date.parse('2026-12-30T00:01:00.000Z'),
      sessionId: 's2',
      role: 'script',
      kind: 'tool_result',
      toolName: 'eda_sch_place',
      isError: true,
      resultPreview: `bad coord </script><img src=x onerror=alert(1)> ${xssTitle}`,
    },
    {
      seq: 3,
      ts: '2026-12-30T00:01:30.000Z',
      tsMs: Date.parse('2026-12-30T00:01:30.000Z'),
      sessionId: 's2',
      role: 'script',
      kind: 'cot_circuit_breaker',
      isError: true,
      text: '思考流静默超过 360s',
    },
    {
      seq: 4,
      ts: '2026-12-30T00:02:00.000Z',
      tsMs: Date.parse('2026-12-30T00:02:00.000Z'),
      sessionId: 's2',
      role: 'script',
      kind: 'tool_result',
      toolName: 'eda_sch_place',
      isError: false,
      mediaRefs: ['media/frame-sch.png'],
    },
    {
      seq: 5,
      ts: '2026-12-30T00:03:00.000Z',
      tsMs: Date.parse('2026-12-30T00:03:00.000Z'),
      sessionId: 's3',
      role: 'pcb_floorplan',
      kind: 'compaction',
      text: '上下文压缩',
    },
    {
      seq: 6,
      ts: '2026-12-30T00:04:00.000Z',
      tsMs: Date.parse('2026-12-30T00:04:00.000Z'),
      sessionId: 's3',
      role: 'pcb_floorplan',
      kind: 'tool_result',
      toolName: 'eda_pcb_tool_run',
      isError: false,
      mediaRefs: ['media/frame-pcb.png'],
    },
  ];

  const payload = new Map([
    ['operations/ops-ledger.jsonl', Buffer.from(ledgerText, 'utf8')],
    ['operations/replay-plan.json', Buffer.from(JSON.stringify(replayPlan, null, 2), 'utf8')],
    ['repro/repro-case.json', Buffer.from(JSON.stringify({ schema: REPRO_CASE_SCHEMA, case_id: 'demo' }), 'utf8')],
    ['sessions/tree.json', Buffer.from(JSON.stringify(tree, null, 2), 'utf8')],
    ['timeline.jsonl', Buffer.from(timeline.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')],
    ['media/frame-sch.png', TINY_PNG],
    ['media/frame-pcb.png', TINY_PNG],
  ]);

  const files = [...payload.entries()].map(([p, buf]) => ({
    path: p,
    bytes: buf.length,
    sha256: sha256Hex(buf),
  }));

  const manifest = {
    schema: BUNDLE_SCHEMA,
    bundle_id: 'aud_video_demo_001',
    exported_at: '2026-12-30T00:10:00.000Z',
    scope: 'project',
    project: { name: overrides.projectName ?? 'Demo 555', cwd: 'E:/tmp/demo', domain: 'mixed' },
    environment: { platform: 'win32/x64' },
    sessions_count: 3,
    timeline_events_count: timeline.length,
    replay_steps_count: replayPlan.steps.length,
    summary: {
      assistantTurns: 42,
      totalTokens: 1_234_567,
      cacheHitRate: 0.91,
      costTotal: 0.25,
      durationMs: 125_000,
      toolCalls: 12,
      toolHardErrors: 1,
      toolSoftErrors: 0,
      toolSuccessRate: 0.9167,
      circuitBreakerCount: 1,
      compactionCount: 1,
    },
    verdicts: { sch_drc: 'pass', pcb_dfm: 'pass' },
    ledger_verification: {
      present: true,
      valid: true,
      entry_count: ledgerEntries.length,
      tail_hash: prevHash,
    },
    files,
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  payload.set('manifest.json', manifestBuf);

  const shaLines = [...payload.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([p, buf]) => `${sha256Hex(buf)}  ${p}`);
  payload.set('SHA256SUMS.txt', Buffer.from(shaLines.join('\n') + '\n', 'utf8'));

  if (overrides.tamper) {
    payload.set('timeline.jsonl', Buffer.from('{"corrupted":true}\n', 'utf8'));
  }

  return createZipBuffer(payload);
}

describe('audit-video-script exporter', () => {
  test('exports complete storyboard, shots JSON, SRT, XSS-safe player HTML, shell scripts & media', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'bundle.zip');
    const outDir = path.join(dir, 'out');
    fs.writeFileSync(zipPath, buildSignedVideoBundle({ projectName: '555 <Demo>' }));

    const res = await exportVideoScript(zipPath, {
      outDir,
      delayMs: 300,
      errorHoldMs: 900,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exit_code, 0);
    assert.equal(res.schema, VIDEO_SCRIPT_SCHEMA);
    assert.equal(res.bundle_valid, true);
    assert.equal(res.summary.chapters, 3);
    // Default skips /api/knowledge/lessons/feedback & verify_gate (/api/eda/inspect/drc)
    assert.equal(res.summary.replay_steps, 4);
    assert.equal(res.media_extracted, 2);

    for (const rel of [
      'replay-shots.json',
      'storyboard.md',
      'subtitles.srt',
      'player.html',
      'replay-run.ps1',
      'replay-run.sh',
      'media/frame-sch.png',
      'media/frame-pcb.png',
    ]) {
      assert.equal(fs.existsSync(path.join(outDir, rel)), true, `missing ${rel}`);
    }

    const shots = JSON.parse(fs.readFileSync(path.join(outDir, 'replay-shots.json'), 'utf8'));
    const tags = shots.highlights.map((h) => h.tag);
    assert.ok(tags.includes('error_recovered'), `expected error_recovered in ${tags}`);
    assert.ok(tags.includes('breaker'), `expected breaker in ${tags}`);
    assert.ok(tags.includes('recovered'), `expected recovered in ${tags}`);
    assert.ok(tags.includes('compaction'), `expected compaction in ${tags}`);
    assert.ok(tags.includes('progress'), `expected progress milestone in ${tags}`);
    assert.equal(shots.steps.find((s) => s.endpoint === '/api/eda/pcb/tools/run').label, 'PCB 工具 route.rust_3d');

    const md = fs.readFileSync(path.join(outDir, 'storyboard.md'), 'utf8');
    assert.ok(md.includes('思考熔断'));
    assert.ok(md.includes('上下文压缩'));
    assert.ok(md.includes('踩坑(后已自愈)'));
    assert.ok(md.includes('vendor-c/model-3'));

    const srt = fs.readFileSync(path.join(outDir, 'subtitles.srt'), 'utf8');
    assert.ok(srt.includes('00:00:00,000 --> 00:00:02,500'));

    const html = fs.readFileSync(path.join(outDir, 'player.html'), 'utf8');
    assert.ok(!html.includes('</script><img src=x'), 'raw XSS payload must be escaped');
    assert.ok(html.includes('\\u003c/script\\u003e'), 'script tag must be unicode-escaped');
    assert.ok(html.includes('&lt;Demo&gt;'), 'title must be HTML-escaped');
    assert.ok(html.includes("ch.model ? ch.model.split('/').pop() : '—'"), 'null model must render dash instead of a');
    const dataMatch = html.match(/<script id="videoData" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(dataMatch, 'player.html must embed videoData JSON');
    JSON.parse(dataMatch[1]);
    const scriptMatch = html.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/body>/);
    assert.ok(scriptMatch, 'player.html must embed inline player script');
    // Must parse cleanly as valid JavaScript (catches accidental template-literal newlines)
    new Function(scriptMatch[1]);

    const ps1 = fs.readFileSync(path.join(outDir, 'replay-run.ps1'), 'utf8');
    const sh = fs.readFileSync(path.join(outDir, 'replay-run.sh'), 'utf8');
    assert.ok(ps1.startsWith('\uFEFF'), 'replay-run.ps1 should include UTF-8 BOM for Windows PowerShell 5.1');
    assert.ok(ps1.includes("Label = 'SCH 总编排 (orchestrator)'"), 'replay-run.ps1 labels must be single-quoted');
    assert.ok(ps1.includes('$env:EDA_CONTROL_SECRET'));
    assert.ok(ps1.includes('--only-mutate'));
    assert.ok(ps1.includes('Remove-Item'));
    assert.ok(sh.includes('EDA_CONTROL_SECRET'));
    assert.ok(sh.includes('rm -f -- "$EVENTS_OUT"'));
    assert.ok(!/sk-[A-Za-z0-9]{16,}/.test(sh) && !/sk-[A-Za-z0-9]{16,}/.test(ps1));
  });

  test('refuses tampered bundle without --allow-unverified and respects --skip-media', async () => {
    const dir = makeTempDir();
    const tamperedPath = path.join(dir, 'tampered.zip');
    fs.writeFileSync(tamperedPath, buildSignedVideoBundle({ tamper: true }));

    const refused = await exportVideoScript(tamperedPath, { outDir: path.join(dir, 'out1') });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'bundle_verification_failed');

    const cleanPath = path.join(dir, 'clean.zip');
    fs.writeFileSync(cleanPath, buildSignedVideoBundle());
    const outDir = path.join(dir, 'out-nomedia');
    const ok = await exportVideoScript(cleanPath, { outDir, skipMedia: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.media_extracted, 0);
    assert.equal(fs.existsSync(path.join(outDir, 'media')), false);
  });

  test('CLI video-script subcommand works end-to-end', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'bundle.zip');
    const outDir = path.join(dir, 'cli-out');
    fs.writeFileSync(zipPath, buildSignedVideoBundle());

    const stdout = [];
    const stderr = [];
    const code = await runCli(
      ['video-script', zipPath, '--out', outDir, '--include-verify', '--json'],
      { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) },
    );
    assert.equal(code, 0, stderr.join('\n'));
    const parsed = JSON.parse(stdout.join('\n'));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.replay_steps, 5);
  });

  test('replayBundle supports --only-mutate, step range, skip-endpoints, pacing sleeps & NDJSON eventsOut', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'bundle.zip');
    const eventsPath = path.join(dir, 'events.jsonl');
    fs.writeFileSync(zipPath, buildSignedVideoBundle());

    const calls = [];
    const sleeps = [];
    const fakeFetch = async (url, init) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/agent/identity/register')) {
        return new Response(JSON.stringify({ ok: true, identityToken: 'tok-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const isExpectedFail = String(url).endsWith('/api/eda/sch/block-commit') && calls.filter((u) => u.endsWith('/api/eda/sch/block-commit')).length === 1;
      return new Response(JSON.stringify({ ok: !isExpectedFail }), {
        status: isExpectedFail ? 400 : 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const res = await replayBundle(zipPath, {
      live: true,
      daemon: 'http://127.0.0.1:49620',
      controlSecret: 'test-secret',
      onlyMutate: true,
      fromStep: 2,
      toStep: 5,
      skipEndpoints: '/api/knowledge/lessons/feedback',
      delayMs: 250,
      errorHoldMs: 750,
      eventsOut: eventsPath,
      fetchImpl: fakeFetch,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    assert.equal(res.ok, true);
    // Selected steps: #2 (block-commit, expected_ok=false), #3 (block-commit, ok), #5 (pcb tool, ok)
    // Excluded: #1 (<2), #4 (verify_gate), #6 (>5 & skipEndpoints)
    assert.equal(res.summary.total, 3);
    assert.equal(res.summary.matched, 3);
    // Between step #2->#3 (error beat: 250+750=1000) and #3->#5 (normal: 250); no trailing sleep after #5
    assert.deepEqual(sleeps, [1000, 250]);

    const events = fs
      .readFileSync(eventsPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((e) => e.step),
      [2, 3, 5],
    );
  });

  test('replayBundle --canvas-only drops workflow/metadata ops while keeping real SCH/PCB canvas mutations', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipPath, buildSignedVideoBundle());

    const res = await replayBundle(zipPath, {
      live: false,
      canvasOnly: true,
    });

    assert.equal(res.ok, true);
    // Keeps #2, #3 (block-commit) and #5 (pcb/tools/run tool_id=route.rust_3d); drops #1 (plan), #4 (drc), #6 (feedback)
    assert.deepEqual(
      res.steps.map((s) => s.step),
      [2, 3, 5],
    );
  });

  test('replayBundle --canvas-only keeps args.moves/setState_ PCB scripts and drops read_only probes', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'moves.zip');
    const plan = {
      schema: REPLAY_PLAN_SCHEMA,
      source: 'daemon_ledger',
      project_cwd: 'E:/tmp/demo',
      generated_at: '2026-12-30T00:00:00.000Z',
      steps: [
        { step: 1, kind: 'mutate', method: 'POST', endpoint: '/api/eda/pcb/tools/run', body: { read_only: true, script: 'return Object.keys(eda.pcb_Component)' }, replayable: true, expected_ok: true },
        { step: 2, kind: 'mutate', method: 'POST', endpoint: '/api/eda/pcb/tools/run', body: { read_only: false, script: 'const c = await eda.pcb_PrimitiveComponent.getAll(); await c[0].setState_X(100);' }, replayable: true, expected_ok: true },
        { step: 3, kind: 'mutate', method: 'POST', endpoint: '/api/eda/pcb/tools/run', body: { script: 'return eda.pcb_Drc.getDrcResult()' }, replayable: true, expected_ok: true },
      ],
    };
    const payload = new Map([
      ['operations/replay-plan.json', Buffer.from(JSON.stringify(plan), 'utf8')],
    ]);
    const files = [...payload.entries()].map(([p, buf]) => ({ path: p, bytes: buf.length, sha256: sha256Hex(buf) }));
    payload.set('manifest.json', Buffer.from(JSON.stringify({ schema: BUNDLE_SCHEMA, bundle_id: 'aud_moves', exported_at: '2026-12-30T00:00:00.000Z', scope: 'project', project: { name: 'moves' }, files }), 'utf8'));
    const shaLines = [...payload.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, buf]) => `${sha256Hex(buf)}  ${p}`);
    payload.set('SHA256SUMS.txt', Buffer.from(shaLines.join('\n') + '\n', 'utf8'));
    fs.writeFileSync(zipPath, createZipBuffer(payload));

    const res = await replayBundle(zipPath, { live: false, canvasOnly: true });
    assert.deepEqual(res.steps.map((s) => s.step), [2]);
  });

  test('replayBundle --follow-camera switches tab pre-step and calls zoomToAllPrimitives post-step', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipPath, buildSignedVideoBundle());

    const events = [];
    const fakeFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/agent/identity/register')) {
        return new Response(JSON.stringify({ ok: true, identityToken: 'tok-cam' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.endsWith('/api/eda/pcb/tools/run') && init?.body) {
        const parsed = JSON.parse(String(init.body));
        if (parsed.mode === 'cli_script' && parsed.read_only === true) {
          events.push(String(parsed.script).includes('const wantPcb = true;') ? 'cam' : 'cam-other');
          return new Response(JSON.stringify({ ok: true, result: { ok: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        events.push('step');
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const res = await replayBundle(zipPath, {
      live: true,
      canvasOnly: true,
      followCamera: true,
      fromStep: 5,
      toStep: 5,
      controlSecret: 'test-sec',
      fetchImpl: fakeFetch,
    });

    assert.equal(res.ok, true);
    assert.deepEqual(events, ['cam', 'step', 'cam']);
  });

  test('replayBundle --normalize-anon-nets drops stale $1N/$2N filters on route.rust_3d', async () => {
    const dir = makeTempDir();
    const zipPath = path.join(dir, 'anon.zip');
    const plan = {
      schema: REPLAY_PLAN_SCHEMA,
      source: 'daemon_ledger',
      project_cwd: 'E:/tmp/demo',
      generated_at: '2026-12-30T00:00:00.000Z',
      steps: [
        {
          step: 1,
          kind: 'mutate',
          method: 'POST',
          endpoint: '/api/eda/pcb/tools/run',
          body: { mode: 'tool', tool_id: 'route.rust_3d', params: { allow_vias: true, nets: ['VDD_BAT', '$2N29', '$1N87'] } },
          replayable: true,
          expected_ok: true,
        },
        {
          step: 2,
          kind: 'mutate',
          method: 'POST',
          endpoint: '/api/eda/pcb/tools/run',
          body: { mode: 'tool', tool_id: 'route.ripup_nets', params: { nets: ['VDD_BAT', '$2N29'] } },
          replayable: true,
          expected_ok: true,
        },
      ],
    };
    const payload = new Map([['operations/replay-plan.json', Buffer.from(JSON.stringify(plan), 'utf8')]]);
    const files = [...payload.entries()].map(([p, buf]) => ({ path: p, bytes: buf.length, sha256: sha256Hex(buf) }));
    payload.set('manifest.json', Buffer.from(JSON.stringify({ schema: BUNDLE_SCHEMA, bundle_id: 'aud_anon', exported_at: '2026-12-30T00:00:00.000Z', scope: 'project', project: { name: 'anon' }, files }), 'utf8'));
    const shaLines = [...payload.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, buf]) => `${sha256Hex(buf)}  ${p}`);
    payload.set('SHA256SUMS.txt', Buffer.from(shaLines.join('\n') + '\n', 'utf8'));
    fs.writeFileSync(zipPath, createZipBuffer(payload));

    const bodies = [];
    const fakeFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/agent/identity/register')) {
        return new Response(JSON.stringify({ ok: true, identityToken: 'tok-a' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const parsed = JSON.parse(String(init.body));
      if (parsed.mode === 'cli_script' && parsed.read_only === true) {
        return new Response(
          JSON.stringify({ ok: true, result: { value: { ok: true, nets: ['GND', 'VDD_BAT', '$2N99', '$1N307'] } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      bodies.push(parsed);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const res = await replayBundle(zipPath, {
      live: true,
      normalizeAnonNets: true,
      controlSecret: 'test-sec',
      fetchImpl: fakeFetch,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(bodies[0].params.nets, ['VDD_BAT', '$2N99', '$1N307']);
    assert.deepEqual(bodies[1].params.nets, ['VDD_BAT']);
  });
});
