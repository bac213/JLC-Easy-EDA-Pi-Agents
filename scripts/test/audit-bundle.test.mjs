import { afterAll, beforeAll, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import {
  BUNDLE_SCHEMA,
  GENESIS_HASH,
  LEDGER_SCHEMA,
  REPLAY_PLAN_SCHEMA,
  REPRO_CASE_SCHEMA,
  canonicalJson,
  computeLedgerEntryHash,
  createZipBuffer,
  diffBundles,
  inspectBundle,
  readZipEntries,
  replayBundle,
  runCli,
  sha256Hex,
  verifyBundle,
  verifyLedgerText,
} from '../audit-bundle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, '..', 'audit-bundle.mjs');

/**
 * Helper: build a valid hash-chained `eda-ops-ledger/v1` JSONL text.
 */
function buildSignedLedger(rawRecords) {
  let prevHash = GENESIS_HASH;
  const entries = [];
  for (let i = 0; i < rawRecords.length; i++) {
    const base = {
      schema: LEDGER_SCHEMA,
      seq: i + 1,
      prev_hash: prevHash,
      ts: `2026-12-28T09:00:0${i}Z`,
      ...rawRecords[i],
    };
    const entryHash = computeLedgerEntryHash(base);
    const full = { ...base, entry_hash: entryHash };
    entries.push(full);
    prevHash = entryHash;
  }
  const text = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  return {
    text,
    entries,
    entry_count: entries.length,
    tail_hash: entries.length > 0 ? entries[entries.length - 1].entry_hash : GENESIS_HASH,
  };
}

/**
 * Helper: synthesize a valid, cryptographically consistent `eda-audit-bundle/v1` ZIP buffer.
 */
function buildSignedBundle(overrides = {}) {
  const ledger =
    overrides.ledger !== undefined
      ? overrides.ledger
      : buildSignedLedger([
          {
            session_id: 'sess-sch-1',
            role: 'schematic',
            module_id: 'mod_pwr',
            kind: 'mutate',
            category: 'schematic_net',
            method: 'POST',
            endpoint: '/api/eda/schematic/apply',
            ok: true,
          },
          {
            session_id: 'sess-sch-1',
            role: 'schematic',
            module_id: 'mod_pwr',
            kind: 'mutate',
            category: 'schematic_place',
            method: 'POST',
            endpoint: '/api/eda/schematic/place',
            ok: true,
          },
          {
            session_id: 'sess-audit-1',
            role: 'audit',
            kind: 'verify_gate',
            category: 'sch_drc',
            method: 'POST',
            endpoint: '/api/eda/schematic/drc',
            ok: true,
            verdict: 'PASS',
          },
        ]);

  const replayPlan = overrides.replayPlan ?? {
    schema: REPLAY_PLAN_SCHEMA,
    source: 'ops-ledger',
    project_cwd: 'E:/projects/demo-board',
    generated_at: '2026-12-28T09:10:00Z',
    steps: [
      {
        step: 1,
        source: 'ops-ledger',
        ts: '2026-12-28T09:00:00Z',
        session_id: 'sess-sch-1',
        role: 'schematic',
        module_id: 'mod_pwr',
        kind: 'mutate',
        category: 'schematic_net',
        method: 'POST',
        endpoint: '/api/eda/schematic/apply',
        tool_name: 'eda_schematic_apply',
        body: {
          cwd: 'E:/projects/demo-board',
          nested: { workspacePath: 'E:/projects/demo-board' },
          ops: [{ op: 'add_net', name: 'VCC_3V3' }],
        },
        query: { workspacePath: 'E:/projects/demo-board', dryRun: '0' },
        expected_status: 200,
        expected_ok: true,
        ledger_seq: 1,
        ledger_entry_hash: ledger?.entries?.[0]?.entry_hash,
        replayable: true,
      },
      {
        step: 2,
        source: 'ops-ledger',
        ts: '2026-12-28T09:00:01Z',
        session_id: 'sess-sch-1',
        role: 'schematic',
        module_id: 'mod_pwr',
        kind: 'mutate',
        category: 'schematic_place',
        method: 'POST',
        endpoint: '/api/eda/schematic/place',
        tool_name: 'eda_schematic_place',
        body: { cwd: 'E:/projects/demo-board', refDes: 'U1', x: 100, y: 200 },
        expected_status: 200,
        expected_ok: true,
        ledger_seq: 2,
        ledger_entry_hash: ledger?.entries?.[1]?.entry_hash,
        replayable: true,
      },
      {
        step: 3,
        source: 'timeline',
        ts: '2026-12-28T09:00:02Z',
        session_id: 'sess-orch-1',
        role: 'orchestrator',
        kind: 'mutate',
        category: 'external_side_effect',
        method: 'POST',
        endpoint: '/api/eda/manual/sync',
        expected_ok: true,
        replayable: false,
        skip_reason: 'non_deterministic_ui_sync',
      },
      {
        step: 4,
        source: 'ops-ledger',
        ts: '2026-12-28T09:00:03Z',
        session_id: 'sess-audit-1',
        role: 'audit',
        kind: 'verify_gate',
        category: 'sch_drc',
        method: 'POST',
        endpoint: '/api/eda/schematic/drc',
        tool_name: 'eda_schematic_drc',
        body: { cwd: 'E:/projects/demo-board', strict: true },
        expected_status: 200,
        expected_ok: true,
        expected_verdict: 'PASS',
        ledger_seq: 3,
        ledger_entry_hash: ledger?.entries?.[2]?.entry_hash,
        replayable: true,
      },
    ],
  };

  const sessionTree = overrides.sessionTree ?? {
    roots: [
      {
        id: 'sess-orch-1',
        role: 'orchestrator',
        model: 'claude-sonnet-4',
        stats: { assistantTurns: 4, totalTokens: 40000 },
        children: [
          {
            id: 'sess-sch-1',
            role: 'schematic',
            model: 'claude-sonnet-4',
            module_id: 'mod_pwr',
            stats: { assistantTurns: 6, totalTokens: 60000 },
            children: [],
          },
          {
            id: 'sess-audit-1',
            role: 'audit',
            model: 'gemini-2.5-pro',
            stats: { assistantTurns: 2, totalTokens: 20000 },
            children: [],
          },
        ],
      },
    ],
  };

  const timelineEvents = overrides.timelineEvents ?? [
    { ts: '2026-12-28T09:00:00Z', type: 'turn_start', session_id: 'sess-orch-1' },
    {
      ts: '2026-12-28T09:00:01Z',
      type: 'tool_result',
      tool_name: 'eda_schematic_apply',
      ok: false,
      error_kind: 'hard',
      error_message: 'Pin conflict on U1.3',
    },
    {
      ts: '2026-12-28T09:00:02Z',
      type: 'tool_result',
      tool_name: 'eda_schematic_apply',
      ok: false,
      error_kind: 'soft',
      error_message: 'Duplicate label warning',
    },
    {
      ts: '2026-12-28T09:00:03Z',
      type: 'tool_result',
      tool_name: 'eda_part_search',
      is_error: true,
      error_message: 'Timeout querying catalog',
    },
    {
      ts: '2026-12-28T09:00:04Z',
      type: 'tool_result',
      tool_name: 'eda_schematic_drc',
      ok: true,
    },
  ];

  const promptHashes = overrides.promptHashes ?? {
    'prompts/orchestrator.md': sha256Hex('orch-v1'),
    'prompts/schematic.md': sha256Hex('sch-v1'),
    'prompts/audit.md': sha256Hex('audit-v1'),
  };

  const summary = {
    assistantTurns: 12,
    totalTokens: 120000,
    cacheHitRate: 0.72,
    costTotal: 0.45,
    durationMs: 95000,
    toolCalls: 30,
    toolHardErrors: 2,
    toolSoftErrors: 1,
    toolSuccessRate: 0.9,
    circuitBreakerCount: 2,
    compactionCount: 1,
    abortedTurns: 0,
    errorTurns: 1,
    ...(overrides.summary ?? {}),
  };

  const verdicts = overrides.verdicts ?? {
    sch_drc: 'FAIL',
    sch_audit: 'WARN',
    pcb_drc: 'PASS',
    pcb_dfm: 'PASS',
    pcb_sim: 'UNKNOWN',
  };

  const reproCase = overrides.reproCase ?? {
    schema: REPRO_CASE_SCHEMA,
    case_id: overrides.caseId ?? 'case-demo-001',
    project_name: 'DemoPowerBoard',
    domain: 'power_electronics',
    initial_prompts: ['Design a 24V to 3.3V buck converter'],
    target_pages: ['Power', 'MCU'],
    roles_used: overrides.rolesUsed ?? ['orchestrator', 'schematic', 'audit'],
    models_used: overrides.modelsUsed ?? ['claude-sonnet-4', 'gemini-2.5-pro'],
    prompt_hashes: promptHashes,
    baseline_kpis: summary,
    baseline_verdicts: verdicts,
  };

  const payloadFiles = new Map();
  payloadFiles.set('operations/replay-plan.json', Buffer.from(`${JSON.stringify(replayPlan, null, 2)}\n`, 'utf8'));
  payloadFiles.set('repro/repro-case.json', Buffer.from(`${JSON.stringify(reproCase, null, 2)}\n`, 'utf8'));
  payloadFiles.set('sessions/tree.json', Buffer.from(`${JSON.stringify(sessionTree, null, 2)}\n`, 'utf8'));
  payloadFiles.set(
    'timeline.jsonl',
    Buffer.from(timelineEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'),
  );
  if (ledger !== null) {
    payloadFiles.set('operations/ops-ledger.jsonl', Buffer.from(ledger.text, 'utf8'));
  }
  if (overrides.extraPayloadFiles) {
    for (const [k, v] of Object.entries(overrides.extraPayloadFiles)) {
      payloadFiles.set(k, Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'));
    }
  }

  const manifestFiles = [];
  for (const [filePath, buf] of [...payloadFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    manifestFiles.push({
      path: filePath,
      bytes: buf.length,
      sha256: sha256Hex(buf),
    });
  }

  const manifest = {
    schema: BUNDLE_SCHEMA,
    bundle_id: overrides.bundleId ?? 'bundle-baseline-001',
    exported_at: overrides.exportedAt ?? '2026-12-28T09:15:00Z',
    scope: 'full_project',
    project: {
      name: 'DemoPowerBoard',
      key: 'demo-power-board',
      cwd: 'E:/projects/demo-board',
      domain: 'power_electronics',
    },
    environment: {
      daemonVersion: '0.3.2-rc.2',
      platform: 'win32',
      prompt_hashes: promptHashes,
    },
    sessions_count: 3,
    timeline_events_count: timelineEvents.length,
    replay_steps_count: replayPlan.steps.length,
    summary,
    verdicts,
    ledger_verification:
      ledger !== null
        ? {
            valid: true,
            entry_count: ledger.entry_count,
            tail_hash: ledger.tail_hash,
          }
        : { valid: true, entry_count: 0, tail_hash: null },
    files: manifestFiles,
  };

  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const shaLines = [`${sha256Hex(manifestBuf)}  manifest.json`];
  for (const mf of manifestFiles) {
    shaLines.push(`${mf.sha256}  ${mf.path}`);
  }
  const shaSumsBuf = Buffer.from(`${shaLines.join('\n')}\n`, 'utf8');

  const allEntries = new Map();
  allEntries.set('manifest.json', manifestBuf);
  allEntries.set('SHA256SUMS.txt', shaSumsBuf);
  for (const [k, v] of payloadFiles.entries()) {
    allEntries.set(k, v);
  }

  return {
    zipBuffer: createZipBuffer(allEntries, overrides.zipOptions),
    entries: allEntries,
    manifest,
    ledger,
  };
}

// ---------------------------------------------------------------------------
// 1. ZIP & Canonical JSON / Ledger Unit Tests
// ---------------------------------------------------------------------------

describe('ZIP reader/writer & ledger primitives', () => {
  test('round-trips Stored (0), Deflate (8), and UTF-8 filenames', () => {
    const longText = 'EDA-AUDIT-DATA-'.repeat(400);
    const zip = createZipBuffer([
      { name: 'stored.txt', data: 'plain stored payload', compress: false },
      { name: 'deflated.txt', data: longText, compress: true },
      { name: '中文目录/原理图_v1.json', data: '{"ok":true}', compress: true },
    ]);

    const entries = readZipEntries(zip);
    assert.equal(entries.size, 3);
    assert.equal(entries.get('stored.txt').toString('utf8'), 'plain stored payload');
    assert.equal(entries.get('deflated.txt').toString('utf8'), longText);
    assert.equal(entries.get('中文目录/原理图_v1.json').toString('utf8'), '{"ok":true}');
  });

  test('rejects Zip-Slip paths (../, absolute, backslash, drive letter)', () => {
    const evilPaths = ['../evil.txt', 'a/../../escape.txt', '/etc/passwd', 'dir\\evil.txt', 'C:/Windows/win.ini'];
    for (const badPath of evilPaths) {
      const evilZip = createZipBuffer([{ name: badPath, data: 'pwn' }], { allowUnsafePaths: true });
      assert.throws(() => readZipEntries(evilZip), /Unsafe ZIP entry path/);
      const v = verifyBundle(evilZip);
      assert.equal(v.valid, false);
      assert.match(v.errors[0], /Unsafe ZIP entry path/);
    }
  });

  test('canonicalJson sorts keys lexicographically, omits undefined object keys, preserves array order', () => {
    const input = {
      z: 1,
      a: 2,
      B: 3,
      skip: undefined,
      nested: { b: true, a: [3, undefined, { d: 1, c: 2, e: undefined }] },
    };
    assert.equal(
      canonicalJson(input),
      '{"B":3,"a":2,"nested":{"a":[3,null,{"c":2,"d":1}],"b":true},"z":1}',
    );
  });

  test('verifyLedgerText validates valid hash-chained ledger and detects tampering', () => {
    const ledger = buildSignedLedger([
      { op: 'a', val: 1 },
      { op: 'b', val: 2 },
      { op: 'c', val: 3 },
    ]);

    const okRes = verifyLedgerText(ledger.text);
    assert.equal(okRes.valid, true);
    assert.equal(okRes.entry_count, 3);
    assert.equal(okRes.tail_hash, ledger.tail_hash);

    // Tamper payload in entry #2 without updating hash
    const lines = ledger.text.trim().split('\n');
    const tampered2 = JSON.parse(lines[1]);
    tampered2.val = 999;
    lines[1] = JSON.stringify(tampered2);
    const badHashRes = verifyLedgerText(lines.join('\n') + '\n');
    assert.equal(badHashRes.valid, false);
    assert.ok(badHashRes.errors.some((e) => e.includes('entry_hash mismatch')));

    // Recompute entry #2 hash only -> entry #3 prev_hash chain breaks!
    tampered2.entry_hash = computeLedgerEntryHash(tampered2);
    lines[1] = JSON.stringify(tampered2);
    const brokenChainRes = verifyLedgerText(lines.join('\n') + '\n');
    assert.equal(brokenChainRes.valid, false);
    assert.ok(brokenChainRes.errors.some((e) => e.includes('prev_hash chain break')));
  });
});

// ---------------------------------------------------------------------------
// 2. verifyBundle Integrity Tests
// ---------------------------------------------------------------------------

describe('verifyBundle', () => {
  test('passes on valid signed bundle with hash-chained ops-ledger.jsonl', () => {
    const { zipBuffer, ledger } = buildSignedBundle();
    const res = verifyBundle(zipBuffer);
    assert.equal(res.valid, true, `Unexpected errors: ${res.errors.join('; ')}`);
    assert.equal(res.schema, BUNDLE_SCHEMA);
    assert.equal(res.files_checked, 5);
    assert.equal(res.sha256sums_count, 6); // 5 files + manifest.json
    assert.equal(res.unmanifested_files.length, 0);
    assert.equal(res.ledger.present, true);
    assert.equal(res.ledger.valid, true);
    assert.equal(res.ledger.entry_count, 3);
    assert.equal(res.ledger.tail_hash, ledger.tail_hash);
  });

  test('fails when a single byte of any manifested file is tampered with', () => {
    const { entries } = buildSignedBundle();
    const orig = entries.get('timeline.jsonl');
    const tampered = Buffer.from(orig);
    tampered[0] = tampered[0] === 0x7b ? 0x20 : 0x7b; // flip 1 byte (same length!)
    entries.set('timeline.jsonl', tampered);

    const res = verifyBundle(createZipBuffer(entries));
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('SHA-256 mismatch') && e.includes('timeline.jsonl')));
    assert.ok(res.errors.some((e) => e.includes('SHA256SUMS.txt hash mismatch') && e.includes('timeline.jsonl')));
  });

  test('fails when manifest.json itself is modified without updating SHA256SUMS.txt', () => {
    const { entries, manifest } = buildSignedBundle();
    const forgedManifest = { ...manifest, bundle_id: 'forged-id' };
    entries.set('manifest.json', Buffer.from(`${JSON.stringify(forgedManifest, null, 2)}\n`, 'utf8'));

    const res = verifyBundle(createZipBuffer(entries));
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('SHA256SUMS.txt hash mismatch') && e.includes('manifest.json')));
  });

  test('fails when a single ledger entry is tampered with EVEN IF manifest & SHA256SUMS are re-signed', () => {
    const { entries, manifest } = buildSignedBundle();
    const lines = entries.get('operations/ops-ledger.jsonl').toString('utf8').trim().split('\n');
    const row = JSON.parse(lines[1]);
    row.endpoint = '/api/eda/schematic/tampered';
    lines[1] = JSON.stringify(row);
    const newLedgerBuf = Buffer.from(lines.join('\n') + '\n', 'utf8');
    entries.set('operations/ops-ledger.jsonl', newLedgerBuf);

    // Re-sign manifest.files and SHA256SUMS.txt to simulate ZIP-level re-signing attacker
    const newFiles = manifest.files.map((f) =>
      f.path === 'operations/ops-ledger.jsonl'
        ? { path: f.path, bytes: newLedgerBuf.length, sha256: sha256Hex(newLedgerBuf) }
        : f,
    );
    const newManifest = { ...manifest, files: newFiles };
    const newManifestBuf = Buffer.from(`${JSON.stringify(newManifest, null, 2)}\n`, 'utf8');
    entries.set('manifest.json', newManifestBuf);
    const sums = [`${sha256Hex(newManifestBuf)}  manifest.json`, ...newFiles.map((f) => `${f.sha256}  ${f.path}`)];
    entries.set('SHA256SUMS.txt', Buffer.from(`${sums.join('\n')}\n`, 'utf8'));

    const res = verifyBundle(createZipBuffer(entries));
    assert.equal(res.valid, false);
    assert.equal(res.ledger.valid, false);
    assert.ok(res.errors.some((e) => e.includes('entry_hash mismatch')));
  });

  test('fails when an unmanifested file is injected into the ZIP', () => {
    const { entries } = buildSignedBundle();
    entries.set('injected/backdoor.txt', Buffer.from('surprise', 'utf8'));

    const res = verifyBundle(createZipBuffer(entries));
    assert.equal(res.valid, false);
    assert.deepEqual(res.unmanifested_files, ['injected/backdoor.txt']);
    assert.ok(res.errors.some((e) => e.includes('Unmanifested extra file')));
  });

  test('passes on valid bundle when optional operations/ops-ledger.jsonl is omitted', () => {
    const { zipBuffer } = buildSignedBundle({ ledger: null });
    const res = verifyBundle(zipBuffer);
    assert.equal(res.valid, true, `Unexpected errors: ${res.errors.join('; ')}`);
    assert.equal(res.ledger.present, false);
    assert.equal(res.ledger.valid, true);
  });

  test('fails when ledger chain is internally valid but tail_hash mismatches manifest.ledger_verification', () => {
    const { entries, manifest } = buildSignedBundle();
    const altLedger = buildSignedLedger([{ op: 'rewritten_history', ok: true }]);
    const altLedgerBuf = Buffer.from(altLedger.text, 'utf8');
    entries.set('operations/ops-ledger.jsonl', altLedgerBuf);

    // Update manifest.files + SHA256SUMS.txt, but leave stale ledger_verification in manifest
    const newFiles = manifest.files.map((f) =>
      f.path === 'operations/ops-ledger.jsonl'
        ? { path: f.path, bytes: altLedgerBuf.length, sha256: sha256Hex(altLedgerBuf) }
        : f,
    );
    const newManifest = { ...manifest, files: newFiles };
    const newManifestBuf = Buffer.from(`${JSON.stringify(newManifest, null, 2)}\n`, 'utf8');
    entries.set('manifest.json', newManifestBuf);
    const sums = [`${sha256Hex(newManifestBuf)}  manifest.json`, ...newFiles.map((f) => `${f.sha256}  ${f.path}`)];
    entries.set('SHA256SUMS.txt', Buffer.from(`${sums.join('\n')}\n`, 'utf8'));

    const res = verifyBundle(createZipBuffer(entries));
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('entry_count mismatch')));
    assert.ok(res.errors.some((e) => e.includes('tail_hash mismatch')));
  });

  test('fails cleanly when raw stored ZIP bytes are corrupted (CRC-32 mismatch)', () => {
    const { zipBuffer } = buildSignedBundle({ zipOptions: { compress: false } });
    const corrupted = Buffer.from(zipBuffer);
    const idx = corrupted.indexOf(Buffer.from('DemoPowerBoard'));
    assert.ok(idx > 0);
    corrupted[idx] ^= 0x01;

    const res = verifyBundle(corrupted);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('CRC-32 mismatch')));
  });
});

// ---------------------------------------------------------------------------
// 3. inspectBundle Tests
// ---------------------------------------------------------------------------

describe('inspectBundle', () => {
  test('extracts project metadata, KPIs, prompt hashes, session tree, failing tools, verdicts, and replay summary', () => {
    const { zipBuffer } = buildSignedBundle();
    const info = inspectBundle(zipBuffer);

    assert.equal(info.bundle.valid, true);
    assert.equal(info.project.name, 'DemoPowerBoard');
    assert.equal(info.kpis.assistantTurns, 12);
    assert.equal(info.kpis.totalTokens, 120000);
    assert.equal(info.kpis.cacheHitRate, 0.72);
    assert.equal(info.kpis.circuitBreakerCount, 2);
    assert.equal(Object.keys(info.prompt_hashes).length, 3);

    // Session tree
    assert.equal(info.sessions.count, 3);
    assert.equal(info.sessions.tree.length, 1);
    assert.equal(info.sessions.tree[0].id, 'sess-orch-1');
    assert.equal(info.sessions.tree[0].children.length, 2);

    // Top failing tools from timeline.jsonl
    assert.equal(info.timeline.top_failing_tools.length, 2);
    assert.equal(info.timeline.top_failing_tools[0].tool, 'eda_schematic_apply');
    assert.equal(info.timeline.top_failing_tools[0].total_errors, 2);
    assert.equal(info.timeline.top_failing_tools[0].hard_errors, 1);
    assert.equal(info.timeline.top_failing_tools[0].soft_errors, 1);
    assert.equal(info.timeline.top_failing_tools[1].tool, 'eda_part_search');
    assert.equal(info.timeline.top_failing_tools[1].total_errors, 1);

    // Verdicts & replay plan counts
    assert.equal(info.verdicts.sch_drc.status, 'FAIL');
    assert.equal(info.verdicts.pcb_drc.status, 'PASS');
    assert.equal(info.replay_plan.total_steps, 4);
    assert.equal(info.replay_plan.mutate_count, 3);
    assert.equal(info.replay_plan.verify_gate_count, 1);
    assert.equal(info.replay_plan.replayable_count, 3);
    assert.equal(info.replay_plan.non_replayable_count, 1);
  });
});

// ---------------------------------------------------------------------------
// 4. diffBundles Tests
// ---------------------------------------------------------------------------

describe('diffBundles', () => {
  test('computes KPI deltas, prompt hash changes, role/model diffs, and verdict transitions', () => {
    const baseline = buildSignedBundle({
      bundleId: 'bundle-base',
      summary: {
        assistantTurns: 20,
        totalTokens: 200000,
        cacheHitRate: 0.65,
        costTotal: 1.0,
        durationMs: 120000,
        toolCalls: 40,
        toolHardErrors: 4,
        toolSoftErrors: 2,
        toolSuccessRate: 0.85,
        circuitBreakerCount: 3,
      },
      promptHashes: {
        'prompts/orchestrator.md': sha256Hex('orch-v1'),
        'prompts/schematic.md': sha256Hex('sch-v1'),
        'prompts/legacy.md': sha256Hex('legacy-v1'),
      },
      rolesUsed: ['orchestrator', 'schematic', 'audit'],
      modelsUsed: ['claude-sonnet-4'],
      verdicts: {
        sch_drc: 'FAIL',
        sch_audit: 'PASS',
        pcb_drc: 'PASS',
        pcb_dfm: 'WARN',
        pcb_sim: 'UNKNOWN',
      },
    });

    const candidate = buildSignedBundle({
      bundleId: 'bundle-cand',
      summary: {
        assistantTurns: 15,
        totalTokens: 150000,
        cacheHitRate: 0.82,
        costTotal: 0.72,
        durationMs: 90000,
        toolCalls: 36,
        toolHardErrors: 1,
        toolSoftErrors: 1,
        toolSuccessRate: 0.9444,
        circuitBreakerCount: 0,
      },
      promptHashes: {
        'prompts/orchestrator.md': sha256Hex('orch-v1'), // UNCHANGED
        'prompts/schematic.md': sha256Hex('sch-v2'), // CHANGED
        'prompts/pcb.md': sha256Hex('pcb-v1'), // ADDED
      },
      rolesUsed: ['orchestrator', 'schematic', 'pcb_layout'],
      modelsUsed: ['claude-sonnet-4', 'gemini-2.5-pro'],
      verdicts: {
        sch_drc: 'PASS', // FAIL -> PASS = IMPROVED
        sch_audit: 'FAIL', // PASS -> FAIL = REGRESSED
        pcb_drc: 'PASS', // PASS -> PASS = UNCHANGED
        pcb_dfm: 'PASS', // WARN -> PASS = IMPROVED
        pcb_sim: 'PASS', // UNKNOWN -> PASS = CHANGED
      },
    });

    const diff = diffBundles(baseline.zipBuffer, candidate.zipBuffer);

    // KPI deltas
    assert.equal(diff.kpis.totalTokens.delta, -50000);
    assert.equal(diff.kpis.totalTokens.pct_change, -25);
    assert.equal(diff.kpis.cacheHitRate.delta, 0.17);
    assert.equal(diff.kpis.costTotal.delta, -0.28);
    assert.equal(diff.kpis.durationMs.delta, -30000);
    assert.equal(diff.kpis.assistantTurns.delta, -5);
    assert.equal(diff.kpis.toolCalls.delta, -4);
    assert.equal(diff.kpis.toolTotalErrors.delta, -4);
    assert.equal(diff.kpis.circuitBreakerCount.delta, -3);

    // Prompt hash diffs
    assert.deepEqual(diff.prompt_hashes.changed, ['prompts/schematic.md']);
    assert.deepEqual(diff.prompt_hashes.added, ['prompts/pcb.md']);
    assert.deepEqual(diff.prompt_hashes.removed, ['prompts/legacy.md']);
    assert.deepEqual(diff.prompt_hashes.unchanged, ['prompts/orchestrator.md']);

    // Roles & models
    assert.deepEqual(diff.roles_and_models.roles.added, ['pcb_layout']);
    assert.deepEqual(diff.roles_and_models.roles.removed, ['audit']);
    assert.deepEqual(diff.roles_and_models.models.added, ['gemini-2.5-pro']);

    // Verdicts
    assert.equal(diff.verdicts.by_gate.sch_drc.status, 'IMPROVED');
    assert.equal(diff.verdicts.by_gate.sch_audit.status, 'REGRESSED');
    assert.equal(diff.verdicts.by_gate.pcb_drc.status, 'UNCHANGED');
    assert.equal(diff.verdicts.by_gate.pcb_dfm.status, 'IMPROVED');
    assert.equal(diff.verdicts.by_gate.pcb_sim.status, 'CHANGED');
    assert.equal(diff.verdicts.summary.improved, 2);
    assert.equal(diff.verdicts.summary.regressed, 1);
    assert.equal(diff.verdicts.summary.changed, 1);
    assert.equal(diff.verdicts.summary.unchanged, 1);
    assert.equal(diff.verdicts.summary.has_regressions, true);
  });
});

// ---------------------------------------------------------------------------
// 5. replayBundle (--dry-run and --live against real local mock HTTP server)
// ---------------------------------------------------------------------------

describe('replayBundle & CLI integration', () => {
  let server;
  let baseUrl;
  let tmpDir;
  const CONTROL_SECRET = 'test-control-secret-999';
  let serverMode = 'match';
  let recordedRegisters = [];
  let recordedRequests = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-bundle-test-'));

    server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;

      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (urlObj.pathname === '/health' && req.method === 'GET') {
        return send(200, { ok: true, service: 'mock-eda-daemon' });
      }

      if (urlObj.pathname === '/api/agent/identity/register' && req.method === 'POST') {
        if (req.headers['x-eda-control-secret'] !== CONTROL_SECRET) {
          return send(403, { ok: false, error: 'invalid control secret' });
        }
        const token = `tok-${body.role}-${body.moduleId ?? 'root'}-${recordedRegisters.length + 1}`;
        recordedRegisters.push({ body, token });
        return send(200, { ok: true, identityToken: token, identity: body });
      }

      const token = req.headers['x-eda-identity-token'];
      if (!token || typeof token !== 'string' || !token.startsWith('tok-')) {
        return send(403, { ok: false, error: 'missing identity token' });
      }

      recordedRequests.push({
        method: req.method,
        pathname: urlObj.pathname,
        query: Object.fromEntries(urlObj.searchParams.entries()),
        token,
        body,
      });

      if (urlObj.pathname === '/api/eda/schematic/apply') {
        if (serverMode === 'drift_step1') {
          return send(200, { ok: false, error: 'simulated drift on step 1' });
        }
        return send(200, { ok: true, applied: 1 });
      }

      if (urlObj.pathname === '/api/eda/schematic/place') {
        return send(200, { ok: true, placed: 'U1' });
      }

      if (urlObj.pathname === '/api/eda/schematic/drc') {
        if (serverMode === 'drift_drc') {
          return send(200, { ok: true, verdict: 'FAIL', errors: 3 });
        }
        return send(200, { ok: true, verdict: 'PASS', errors: 0 });
      }

      return send(404, { ok: false, error: 'not found' });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('refuses to replay tampered bundle unless allowUnverified is set', async () => {
    const { entries } = buildSignedBundle();
    entries.set('injected.txt', Buffer.from('tamper', 'utf8'));
    const tamperedZip = createZipBuffer(entries);

    const refused = await replayBundle(tamperedZip, { live: false });
    assert.equal(refused.ok, false);
    assert.equal(refused.aborted, true);
    assert.equal(refused.exit_code, 1);
    assert.equal(refused.reason, 'bundle_verification_failed');

    const forced = await replayBundle(tamperedZip, { live: false, allowUnverified: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.mode, 'dry-run');
    assert.ok(forced.warnings.length > 0);
  });

  test('dry-run checks daemon /health without executing mutations', async () => {
    recordedRegisters = [];
    recordedRequests = [];
    const { zipBuffer } = buildSignedBundle();

    const res = await replayBundle(zipBuffer, { daemon: baseUrl });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'dry-run');
    assert.equal(res.exit_code, 0);
    assert.equal(res.health.reachable, true);
    assert.equal(res.health.status, 200);
    assert.equal(res.summary.total, 4);
    assert.equal(res.summary.mutate_count, 3);
    assert.equal(res.summary.verify_gate_count, 1);
    assert.equal(res.summary.replayable, 3);
    assert.equal(res.summary.skipped, 1);
    assert.equal(recordedRegisters.length, 0);
    assert.equal(recordedRequests.length, 0);
  });

  test('live replay reuses identity tokens per (role, module_id), rewrites target-cwd, and exits 0 on MATCH', async () => {
    serverMode = 'match';
    recordedRegisters = [];
    recordedRequests = [];
    const { zipBuffer } = buildSignedBundle();
    const reportPath = path.join(tmpDir, 'reports', 'replay-match.json');

    const res = await replayBundle(zipBuffer, {
      live: true,
      daemon: baseUrl,
      controlSecret: CONTROL_SECRET,
      targetCwd: 'E:/sandbox/repro-target',
      reportPath,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exit_code, 0);
    assert.equal(res.summary.executed, 3);
    assert.equal(res.summary.matched, 3);
    assert.equal(res.summary.drifted, 0);
    assert.equal(res.summary.failed, 0);
    assert.equal(res.summary.skipped, 1);

    // Token reuse check: step 1 & step 2 share (schematic, mod_pwr) -> only 2 register calls total!
    assert.equal(recordedRegisters.length, 2);
    assert.equal(recordedRegisters[0].body.role, 'schematic');
    assert.equal(recordedRegisters[0].body.moduleId, 'mod_pwr');
    assert.equal(recordedRegisters[1].body.role, 'audit');

    // Step 1 & 2 used exact same identity token; step 4 used audit token
    assert.equal(recordedRequests.length, 3);
    assert.equal(recordedRequests[0].token, recordedRequests[1].token);
    assert.notEqual(recordedRequests[0].token, recordedRequests[2].token);

    // Target CWD rewriting in body (root + nested) and query
    assert.equal(recordedRequests[0].body.cwd, 'E:/sandbox/repro-target');
    assert.equal(recordedRequests[0].body.nested.workspacePath, 'E:/sandbox/repro-target');
    assert.equal(recordedRequests[0].query.workspacePath, 'E:/sandbox/repro-target');
    assert.equal(recordedRequests[1].body.cwd, 'E:/sandbox/repro-target');
    assert.equal(recordedRequests[2].body.cwd, 'E:/sandbox/repro-target');

    // Report written to disk
    assert.equal(fs.existsSync(reportPath), true);
    const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(saved.ok, true);
    assert.equal(saved.summary.matched, 3);
  });

  test('live replay detects verdict DRIFT and exits 2', async () => {
    serverMode = 'drift_drc';
    recordedRegisters = [];
    recordedRequests = [];
    const { zipBuffer } = buildSignedBundle();

    const res = await replayBundle(zipBuffer, {
      live: true,
      daemon: baseUrl,
      controlSecret: CONTROL_SECRET,
    });

    assert.equal(res.ok, false);
    assert.equal(res.exit_code, 2);
    assert.equal(res.summary.matched, 2);
    assert.equal(res.summary.drifted, 1);
    assert.equal(res.summary.skipped, 1);
    const drcStep = res.steps.find((s) => s.step === 4);
    assert.equal(drcStep.outcome, 'DRIFT');
    assert.equal(drcStep.expected_verdict, 'PASS');
    assert.equal(drcStep.observed_verdict, 'FAIL');
  });

  test('live replay with --stop-on-drift halts immediately on first drift', async () => {
    serverMode = 'drift_step1';
    recordedRegisters = [];
    recordedRequests = [];
    const { zipBuffer } = buildSignedBundle();

    const res = await replayBundle(zipBuffer, {
      live: true,
      daemon: baseUrl,
      controlSecret: CONTROL_SECRET,
      stopOnDrift: true,
    });

    assert.equal(res.ok, false);
    assert.equal(res.exit_code, 2);
    assert.equal(res.stopped_early, true);
    assert.equal(res.stopped_at_step, 1);
    assert.equal(res.summary.executed, 1);
    assert.equal(res.summary.drifted, 1);
    assert.equal(res.summary.not_run, 3);
    assert.equal(recordedRequests.length, 1);
  });

  test('CLI runCli commands (verify, inspect, diff, replay) return exact exit codes, JSON & human text', async () => {
    const baseBundle = buildSignedBundle({ bundleId: 'cli-base' });
    const candBundle = buildSignedBundle({
      bundleId: 'cli-cand',
      summary: { totalTokens: 100000 },
      verdicts: { sch_drc: 'PASS', sch_audit: 'WARN', pcb_drc: 'PASS', pcb_dfm: 'PASS', pcb_sim: 'UNKNOWN' },
    });

    const basePath = path.join(tmpDir, 'base.zip');
    const candPath = path.join(tmpDir, 'cand.zip');
    const reportPath = path.join(tmpDir, 'cli-report.json');
    fs.writeFileSync(basePath, baseBundle.zipBuffer);
    fs.writeFileSync(candPath, candBundle.zipBuffer);

    const invokeCli = async (argv) => {
      const out = [];
      const err = [];
      const code = await runCli(argv, {
        stdout: (s) => out.push(String(s)),
        stderr: (s) => err.push(String(s)),
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    // 1. verify --json -> exit 0
    const rVerify = await invokeCli(['verify', basePath, '--json']);
    assert.equal(rVerify.code, 0);
    assert.equal(JSON.parse(rVerify.stdout).valid, true);

    // 2. inspect --json -> exit 0
    const rInspect = await invokeCli(['inspect', basePath, '--json']);
    assert.equal(rInspect.code, 0);
    assert.equal(JSON.parse(rInspect.stdout).bundle.bundle_id, 'cli-base');

    // 3. diff --json -> exit 0
    const rDiff = await invokeCli(['diff', basePath, candPath, '--json']);
    assert.equal(rDiff.code, 0);
    const diffJson = JSON.parse(rDiff.stdout);
    assert.equal(diffJson.kpis.totalTokens.delta, -20000);
    assert.equal(diffJson.verdicts.by_gate.sch_drc.status, 'IMPROVED');

    // 4. replay --live (MATCH) -> exit 0
    serverMode = 'match';
    const rReplay = await invokeCli([
      'replay', basePath, '--live', '--daemon', baseUrl, '--control-secret', CONTROL_SECRET, '--report', reportPath, '--json',
    ]);
    assert.equal(rReplay.code, 0);
    assert.equal(JSON.parse(rReplay.stdout).ok, true);
    assert.equal(fs.existsSync(reportPath), true);

    // 5. replay --live (DRIFT) -> exit 2
    serverMode = 'drift_drc';
    const rDrift = await invokeCli([
      'replay', basePath, '--live', '--daemon', baseUrl, '--control-secret', CONTROL_SECRET, '--json',
    ]);
    assert.equal(rDrift.code, 2);

    // 6. verify tampered bundle -> exit 1
    const { entries } = buildSignedBundle({ bundleId: 'cli-tampered' });
    entries.set('sneaky.txt', Buffer.from('bad', 'utf8'));
    const tamperedPath = path.join(tmpDir, 'tampered.zip');
    fs.writeFileSync(tamperedPath, createZipBuffer(entries));
    const rTampered = await invokeCli(['verify', tamperedPath, '--json']);
    assert.equal(rTampered.code, 1);
    assert.equal(JSON.parse(rTampered.stdout).valid, false);

    // 7. Human-readable (non-JSON) output for all 4 commands
    const hVerify = await invokeCli(['verify', basePath]);
    assert.equal(hVerify.code, 0);
    assert.match(hVerify.stdout, /VALID/);

    const hInspect = await invokeCli(['inspect', basePath]);
    assert.equal(hInspect.code, 0);
    assert.match(hInspect.stdout, /KPI Summary/);
    assert.match(hInspect.stdout, /32k CoT Breakers/);
    assert.match(hInspect.stdout, /Top Failing Tools/);

    const hDiff = await invokeCli(['diff', basePath, candPath]);
    assert.equal(hDiff.code, 0);
    assert.match(hDiff.stdout, /KPI Comparison/);
    assert.match(hDiff.stdout, /IMPROVED/);

    const hReplay = await invokeCli(['replay', basePath, '--dry-run', '--daemon', baseUrl]);
    assert.equal(hReplay.code, 0);
    assert.match(hReplay.stdout, /DRY-RUN/);
    assert.match(hReplay.stdout, /\[MUTATE\]/);
    assert.match(hReplay.stdout, /\[GATE\]/);
  });

  test('CLI Bun subprocess invocation verifies exit codes 0 / 1 / 2 end-to-end', async () => {
    const baseBundle = buildSignedBundle({ bundleId: 'bun-subproc-base' });
    const basePath = path.join(tmpDir, 'bun-base.zip');
    fs.writeFileSync(basePath, baseBundle.zipBuffer);

    const { stdout: verifyOut } = await execFileAsync(process.execPath, [CLI_PATH, 'verify', basePath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(verifyOut).valid, true);

    serverMode = 'drift_drc';
    let driftExitCode = 0;
    try {
      await execFileAsync(
        process.execPath,
        [CLI_PATH, 'replay', basePath, '--live', '--daemon', baseUrl, '--control-secret', CONTROL_SECRET, '--json'],
        { encoding: 'utf8' },
      );
    } catch (err) {
      driftExitCode = err.code;
    }
    assert.equal(driftExitCode, 2);
  }, 30000);
});
