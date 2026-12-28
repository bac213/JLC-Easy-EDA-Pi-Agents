import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';

import {
  GENESIS_HASH,
  OPS_LEDGER_SCHEMA,
  canonicalJson,
  classifyApiEndpoint,
  computeEntryHash,
  createWorkspaceOpsLedger,
  getOpsLedgerPath,
  sanitizeForAudit,
  sha256Hex,
  summarizeResponseForAudit,
  verifyOpsLedgerFile,
  verifyOpsLedgerLines,
} from '../dist/runtime/opsLedger.js';
import { startDaemon } from '../dist/server.js';

const mm = (v) => Math.round(v * 1e6);

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockPcbCli() {
  const frame = {
    minXNm: mm(22),
    minYNm: mm(15.5),
    maxXNm: mm(28),
    maxYNm: mm(20.5),
  };
  const mockScene = {
    target: { project: 'proj-ops-1', pcb: 'pcb-ops-1', tab: 'tab-ops-1' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(50), maxYNm: mm(35) },
    outlineId: 'outline_1',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: mm(50), yNm: 0 },
      { xNm: mm(50), yNm: mm(35) },
      { xNm: 0, yNm: mm(35) },
    ],
    layers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: [],
    parts: [
      {
        id: 'comp_U1',
        ref: 'U1',
        name: 'SOIC8',
        layer: 1,
        rotation: 0,
        xNm: mm(25),
        yNm: mm(18),
        fixed: false,
        addIntoBom: true,
        frame,
        bounds: frame,
        pins: [
          {
            id: 'u1p1',
            number: '1',
            net: 'VDD_3V3',
            layer: 1,
            xNm: mm(22),
            yNm: mm(18),
            bounds: { minXNm: mm(21.6), minYNm: mm(17.5), maxXNm: mm(22.4), maxYNm: mm(18.5) },
          },
          {
            id: 'u1p2',
            number: '2',
            net: 'GND',
            layer: 1,
            xNm: mm(28),
            yNm: mm(18),
            bounds: { minXNm: mm(27.6), minYNm: mm(17.5), maxXNm: mm(28.4), maxYNm: mm(18.5) },
          },
        ],
      },
    ],
    tracks: [
      {
        id: 't1',
        net: 'VDD_3V3',
        layer: 1,
        widthNm: mm(0.25),
        a: { xNm: mm(15), yNm: mm(18) },
        b: { xNm: mm(22), yNm: mm(18) },
      },
    ],
    vias: [
      {
        id: 'v1',
        net: 'GND',
        xNm: mm(29),
        yNm: mm(18),
        holeNm: mm(0.3),
        diameterNm: mm(0.6),
      },
    ],
    obstacles: [],
    pours: [],
  };

  return {
    async callCliCommand(cmd, args) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'mock-pcb-1', status: 'alive', headless: false, title: 'MockPCB' }];
      }
      if (cmd === 'doc.api' || cmd === 'doc.format') {
        return { total: 1, matches: [{ name: 'PCB_Layer' }] };
      }
      if (cmd === 'invoke') {
        const code = String(args?.code ?? '');
        if (code.includes('piLayout.capture')) {
          return { scene: mockScene, stamp: 'mock-stamp-ops-1' };
        }
        if (code.includes('piLayout.applyPatch')) {
          return { ok: true, createdPourIds: ['pour_1'], createdTrackIds: [], createdViaIds: [] };
        }
        if (code.includes('getDfmAvailability')) {
          return { available: false, reason: 'NOT_PRIVATE' };
        }
        if (code.includes('dmt_SelectControl?.getCurrentDocumentInfo')) {
          return { ok: true, switched: false, created: false, pcbUuid: 'pcb-ops-1', tabId: 'tab-ops-1' };
        }
        return { ok: true, value: { ok: true, board: 'MockPCB' }, rolledBack: false };
      }
      return { ok: true };
    },
  };
}

test('1. canonicalJson & computeEntryHash match exact SHA-256 contract bit-for-bit', () => {
  assert.equal(GENESIS_HASH, 'GENESIS');
  assert.equal(OPS_LEDGER_SCHEMA, 'eda-ops-ledger/v1');

  const a = canonicalJson({ z: 1, a: [1, undefined, { d: 4, b: undefined, c: 'hi' }], m: undefined });
  const b = canonicalJson({ a: [1, undefined, { c: 'hi', d: 4 }], z: 1 });
  assert.equal(a, '{"a":[1,null,{"c":"hi","d":4}],"z":1}');
  assert.equal(a, b);

  const payloadWithoutEntryHash = {
    schema: 'eda-ops-ledger/v1',
    seq: 1,
    ts: '2026-12-28T00:00:00.000Z',
    trace_id: 'trace-1',
    session_id: 'sess-1',
    role: 'pcb_floorplan',
    module_id: 'mod-power',
    dispatch_epoch: 2,
    method: 'POST',
    endpoint: '/api/eda/pcb/tools/run',
    category: 'pcb_micro',
    mutating: true,
    status: 200,
    ok: true,
    duration_ms: 42,
    request: { tool_id: 'pour.gnd_plane', apply: true },
    response_summary: { ok: true, applied: true },
    response_sha256: sha256Hex('{"ok":true,"applied":true}'),
    prev_hash: GENESIS_HASH,
  };

  const expected = crypto
    .createHash('sha256')
    .update(`${GENESIS_HASH}\n${canonicalJson(payloadWithoutEntryHash)}`, 'utf8')
    .digest('hex');
  assert.equal(computeEntryHash(GENESIS_HASH, payloadWithoutEntryHash), expected);
});

test('2. sanitizeForAudit redacts secrets, omits large base64/plain blobs, guards cycles/depth, and respects replay caps', () => {
  const bigImg = `data:image/png;base64,${'A'.repeat(600)}`;
  const bigPdf = `data:application/pdf;base64,${'B'.repeat(600)}`;
  const smallImg = 'data:image/png;base64,abc123';
  const bigPlain = 'X'.repeat(32769);

  const circular = { label: 'root' };
  circular.self = circular;
  const sharedLeaf = { x: 1, y: 2 };

  const input = {
    api_key: 'sk-live-123',
    apiKey: 'sk-live-456',
    controlSecret: 'top-secret',
    identityToken: 'tok-abc',
    Authorization: 'Bearer xyz',
    password: 'pw',
    passwd: 'pw2',
    cookie: 'sid=999',
    credentials: { user: 'a', pass: 'b' },
    private_key: '-----BEGIN KEY-----',
    nested: {
      x_eda_identity_token: 'nested-tok',
      safe: 'keep-me',
    },
    screenshot: bigImg,
    datasheetPdf: bigPdf,
    tinyIcon: smallImg,
    hugeText: bigPlain,
    circular,
    dagA: sharedLeaf,
    dagB: sharedLeaf,
    noisyArr: Array.from({ length: 520 }, (_, i) => i),
    placements: Array.from({ length: 1200 }, (_, i) => ({ ref: `R${i}` })),
  };

  const out = sanitizeForAudit(input);
  assert.equal(out.api_key, '[REDACTED]');
  assert.equal(out.apiKey, '[REDACTED]');
  assert.equal(out.controlSecret, '[REDACTED]');
  assert.equal(out.identityToken, '[REDACTED]');
  assert.equal(out.Authorization, '[REDACTED]');
  assert.equal(out.password, '[REDACTED]');
  assert.equal(out.passwd, '[REDACTED]');
  assert.equal(out.cookie, '[REDACTED]');
  assert.equal(out.credentials, '[REDACTED]');
  assert.equal(out.private_key, '[REDACTED]');
  assert.equal(out.nested.x_eda_identity_token, '[REDACTED]');
  assert.equal(out.nested.safe, 'keep-me');

  // Large data URIs and plain strings > 32768 omitted with exact metadata
  assert.deepEqual(out.screenshot, {
    __omitted_blob: true,
    bytes: Buffer.byteLength(bigImg, 'utf8'),
    sha256: sha256Hex(bigImg),
    preview: bigImg.slice(0, 120),
  });
  assert.deepEqual(out.datasheetPdf, {
    __omitted_blob: true,
    bytes: Buffer.byteLength(bigPdf, 'utf8'),
    sha256: sha256Hex(bigPdf),
    preview: bigPdf.slice(0, 120),
  });
  assert.equal(out.tinyIcon, smallImg);
  assert.deepEqual(out.hugeText, {
    __omitted_blob: true,
    bytes: Buffer.byteLength(bigPlain, 'utf8'),
    sha256: sha256Hex(bigPlain),
    preview: bigPlain.slice(0, 120),
  });

  // Circular vs shared DAG
  assert.equal(out.circular.self, '[CIRCULAR]');
  assert.deepEqual(out.dagA, { x: 1, y: 2 });
  assert.deepEqual(out.dagB, { x: 1, y: 2 });

  // Non-critical array capped at 500 with tail sentinel; replay-critical placements kept up to 2000
  assert.equal(out.noisyArr.length, 501);
  assert.deepEqual(out.noisyArr[500], { __truncated_items: 20 });
  assert.equal(out.placements.length, 1200);

  // Request payload mode keeps up to 2000 even for generic arrays
  const reqOut = sanitizeForAudit({ genericList: Array.from({ length: 1500 }, (_, i) => i) }, { isRequest: true });
  assert.equal(reqOut.genericList.length, 1500);

  // Depth limit <= 16
  let deep = { leaf: true };
  for (let i = 0; i < 20; i += 1) deep = { child: deep };
  const deepSanitized = sanitizeForAudit(deep);
  let cursor = deepSanitized;
  for (let i = 0; i <= 16; i += 1) {
    assert.equal(typeof cursor, 'object');
    cursor = cursor.child;
  }
  assert.equal(cursor, '[MAX_DEPTH]');
});

test('3. classifyApiEndpoint & summarizeResponseForAudit classify routes and summarize responses accurately', () => {
  // Ignored noisy/auth endpoints
  for (const [m, ep] of [
    ['GET', '/health'],
    ['POST', '/api/agent/identity/register'],
    ['GET', '/api/agent/whoami'],
    ['GET', '/api/eda/audit/ledger'],
    ['GET', '/api/eda/projects'],
    ['GET', '/api/eda/environment'],
    ['POST', '/api/eda/pcb/overview'],
    ['GET', '/api/eda/pcb/proposals'],
    ['GET', '/api/eda/pcb/workflow-status'],
    ['GET', '/api/eda/pcb/ticket-context'],
    ['GET', '/api/eda/eprj3/tree'],
    ['GET', '/api/eda/eprj3/file'],
    ['GET', '/api/eda/eprj3/git'],
    ['GET', '/api/eda/worktrees'],
    ['GET', '/api/memory/parts'],
    ['GET', '/api/knowledge/lessons'],
    ['GET', '/api/parts/catalog'],
  ]) {
    assert.equal(classifyApiEndpoint(m, ep).track, false, `Expected track=false for ${m} ${ep}`);
  }

  // SCH write & sandbox/dry_run overrides
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/sch/place', {}), {
    track: true,
    category: 'sch_write',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/sch/place', { dry_run: true }), {
    track: true,
    category: 'sch_write',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/sch/connect', { block_action: 'sandbox' }), {
    track: true,
    category: 'sch_write',
    mutating: false,
  });

  // SCH verify
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/sch/audit'), {
    track: true,
    category: 'sch_verify',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('GET', '/api/eda/sch/electrical-verify'), {
    track: true,
    category: 'sch_verify',
    mutating: false,
  });

  // Library build
  assert.deepEqual(classifyApiEndpoint('GET', '/api/eda/lib/manifest'), {
    track: true,
    category: 'lib_build',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/lib/build-device'), {
    track: true,
    category: 'lib_build',
    mutating: true,
  });

  // PCB sandbox, land, micro, verify
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/blocks/build'), {
    track: true,
    category: 'pcb_sandbox',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/patch', { action: 'apply' }), {
    track: true,
    category: 'pcb_land',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/patch', { action: 'undo' }), {
    track: true,
    category: 'pcb_land',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/patch', { action: 'review_staged' }), {
    track: true,
    category: 'pcb_verify',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'cli.board_info' }), {
    track: true,
    category: 'pcb_micro',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'pour.gnd_plane', apply: true }), {
    track: true,
    category: 'pcb_micro',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/tools/run', { mode: 'cli_script', script: 'return 1;' }), {
    track: true,
    category: 'pcb_micro',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/constraints', { action: 'read' }), {
    track: true,
    category: 'pcb_micro',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/constraints', { action: 'upsert' }), {
    track: true,
    category: 'pcb_micro',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/pcb/dfm'), {
    track: true,
    category: 'pcb_verify',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('GET', '/api/workflow/plan'), {
    track: true,
    category: 'workflow',
    mutating: false,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/workflow/plan'), {
    track: true,
    category: 'workflow',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/knowledge/lessons/record'), {
    track: true,
    category: 'knowledge',
    mutating: true,
  });
  assert.deepEqual(classifyApiEndpoint('POST', '/api/eda/custom-mutation'), {
    track: true,
    category: 'other',
    mutating: true,
  });

  // Response summary strips huge geometry and truncates summary to 300 chars
  const summary = summarizeResponseForAudit({
    ok: true,
    verdict: 'pass',
    checkpointId: 'ckpt-42',
    applied: true,
    rolled_back: false,
    findings: [{ a: 1 }, { a: 2 }],
    repair_tickets: [{ id: 'rt1' }],
    created_ids: ['p1', 'p2', 'p3'],
    savedPath: 'E:/ws/out.json',
    summary: 'S'.repeat(450),
    hugeGeometry: Array.from({ length: 5000 }, (_, i) => ({ x: i, y: i })),
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.verdict, 'pass');
  assert.equal(summary.checkpoint_id, 'ckpt-42');
  assert.equal(summary.applied, true);
  assert.equal(summary.rolled_back, false);
  assert.equal(summary.findings_count, 2);
  assert.equal(summary.repair_tickets_count, 1);
  assert.equal(summary.created_ids_count, 3);
  assert.equal(summary.savedPath, 'E:/ws/out.json');
  assert.equal(summary.summary.length, 300);
  assert.equal('hugeGeometry' in summary, false);
});

test('4. Concurrent appends (12 simultaneous promises), restart continuity (13..15), and single-byte tamper detection', async () => {
  const tmpWs = makeTmpDir('eda-ops-ledger-unit-');
  try {
    const ledger1 = createWorkspaceOpsLedger({ defaultWorkspaceDir: tmpWs });

    // 12 simultaneous appends
    const batch1 = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        ledger1.append(tmpWs, {
          session_id: 'sess-concurrent',
          role: 'pcb_floorplan',
          module_id: 'mod-1',
          dispatch_epoch: 1,
          method: 'POST',
          endpoint: '/api/eda/pcb/tools/run',
          category: 'pcb_micro',
          mutating: idx % 2 === 0,
          status: 200,
          ok: true,
          duration_ms: 10 + idx,
          request: { step: idx + 1 },
          response_summary: { ok: true, applied: idx % 2 === 0 },
          response_sha256: sha256Hex(`resp-${idx + 1}`),
        }),
      ),
    );
    await ledger1.flushAll();

    assert.equal(batch1.length, 12);
    assert.deepEqual(
      batch1.map((e) => e.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    assert.equal(batch1[0].prev_hash, GENESIS_HASH);
    for (let i = 1; i < batch1.length; i += 1) {
      assert.equal(batch1[i].prev_hash, batch1[i - 1].entry_hash);
    }

    const ledgerPath = getOpsLedgerPath(tmpWs);
    const v1 = await verifyOpsLedgerFile(ledgerPath);
    assert.equal(v1.valid, true);
    assert.equal(v1.total_entries, 12);
    assert.equal(v1.last_seq, 12);
    assert.equal(v1.head_hash, batch1[11].entry_hash);
    assert.equal(v1.broken_seq, null);

    // Restart continuity: fresh ledger instance appends seq 13..15
    const ledger2 = createWorkspaceOpsLedger({ defaultWorkspaceDir: tmpWs });
    const batch2 = await Promise.all(
      [13, 14, 15].map((n) =>
        ledger2.append(tmpWs, {
          session_id: 'sess-restart',
          role: 'pcb_review',
          method: 'POST',
          endpoint: '/api/eda/pcb/patch',
          category: 'pcb_land',
          mutating: true,
          status: 200,
          ok: true,
          duration_ms: 25,
          request: { action: 'apply', step: n },
          response_summary: { ok: true, applied: true },
          response_sha256: sha256Hex(`resp-${n}`),
        }),
      ),
    );
    await ledger2.flushAll();

    assert.deepEqual(
      batch2.map((e) => e.seq),
      [13, 14, 15],
    );
    assert.equal(batch2[0].prev_hash, batch1[11].entry_hash);

    const v2 = await verifyOpsLedgerFile(ledgerPath);
    assert.equal(v2.valid, true);
    assert.equal(v2.total_entries, 15);
    assert.equal(v2.last_seq, 15);
    assert.equal(v2.head_hash, batch2[2].entry_hash);
    assert.equal(v2.broken_seq, null);

    // Single-byte tamper detection at seq 7 (mutating one byte inside request payload)
    const originalContent = fs.readFileSync(ledgerPath, 'utf8');
    const lines = originalContent.trimEnd().split('\n');
    assert.equal(lines.length, 15);

    const tamperedLine7 = lines[6].replace('"step":7', '"step":8');
    assert.notEqual(tamperedLine7, lines[6]);
    const tamperedPath7 = path.join(tmpWs, 'tampered-7.jsonl');
    fs.writeFileSync(
      tamperedPath7,
      [...lines.slice(0, 6), tamperedLine7, ...lines.slice(7)].join('\n') + '\n',
      'utf8',
    );
    const vt7 = await verifyOpsLedgerFile(tamperedPath7);
    assert.equal(vt7.valid, false);
    assert.equal(vt7.broken_seq, 7);

    // Single-byte tamper detection at seq 14 (flipping 1 hex char in entry_hash)
    const parsed14 = JSON.parse(lines[13]);
    const flippedChar = parsed14.entry_hash[0] === 'a' ? 'b' : 'a';
    const tamperedLine14 = lines[13].replace(
      parsed14.entry_hash,
      flippedChar + parsed14.entry_hash.slice(1),
    );
    const vt14 = verifyOpsLedgerLines([...lines.slice(0, 13), tamperedLine14, lines[14]]);
    assert.equal(vt14.valid, false);
    assert.equal(vt14.broken_seq, 14);

    // Single-byte syntax corruption at seq 4
    const brokenJsonLines = [...lines];
    brokenJsonLines[3] = brokenJsonLines[3].slice(0, 20) + '@' + brokenJsonLines[3].slice(21);
    const vt4 = verifyOpsLedgerLines(brokenJsonLines);
    assert.equal(vt4.valid, false);
    assert.equal(vt4.broken_seq, 4);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('5. Live HTTP daemon smoke: tracked routes log to ops-ledger.jsonl, noisy/auth routes skipped, GET /api/eda/audit/ledger obeys RBAC & verifies', async () => {
  const tmpWs = makeTmpDir('eda-ops-ledger-http-ws-');
  const tmpPi = makeTmpDir('eda-ops-ledger-http-pi-');
  const dbPath = path.join(tmpPi, 'tool-library-ops.db');
  const prevEdaPort = process.env.EDA_PORT;
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;

  let daemon;
  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: makeMockPcbCli(),
      toolLibraryDbPath: dbPath,
    });
    const base = `http://127.0.0.1:${daemon.port}`;
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };

    // Noisy/auth probes that MUST NOT be written to ops-ledger.jsonl
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);

    const reg = async (role, sid, extra = {}) => {
      const r = await fetch(`${base}/api/agent/identity/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eda-control-secret': daemon.controlSecret },
        body: JSON.stringify({ sessionId: sid, role, cwd: tmpWs, ...extra }),
      });
      const j = await r.json();
      assert.equal(r.status, 200, `register ${role} failed: ${JSON.stringify(j)}`);
      return j.identityToken;
    };

    const revTok = await reg('pcb_review', 'sid-ops-rev');
    const fpTok = await reg('pcb_floorplan', 'sid-ops-fp', { moduleId: 'mod-pwr', dispatchEpoch: 3 });

    const whoamiRes = await fetch(`${base}/api/agent/whoami`, {
      headers: { 'x-eda-identity-token': revTok },
    });
    assert.equal(whoamiRes.status, 200);

    const envRes = await fetch(`${base}/api/eda/environment`, {
      headers: { 'x-eda-identity-token': revTok },
    });
    assert.equal(envRes.status, 200);

    // Unauthenticated GET /api/eda/audit/ledger MUST be 403 in strict mode
    const unauthLedger = await fetch(`${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&verify=1`);
    assert.equal(unauthLedger.status, 403);
    const unauthJson = await unauthLedger.json();
    assert.equal(unauthJson.code, 'missing_agent_identity');

    // Ledger should not exist yet because only skipped/auth endpoints were called
    const emptyLedgerRes = await fetch(`${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&verify=1`, {
      headers: { 'x-eda-identity-token': revTok },
    });
    assert.equal(emptyLedgerRes.status, 200);
    const emptyLedger = await emptyLedgerRes.json();
    assert.equal(emptyLedger.ok, true);
    assert.equal(emptyLedger.exists, false);
    assert.equal(emptyLedger.total, 0);
    assert.equal(emptyLedger.verification.valid, true);

    const postJson = async (urlPath, body, headers) => {
      const r = await fetch(`${base}${urlPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };

    // 1. Tracked non-mutating verification: POST /api/eda/pcb/dfm as pcb_review
    const dfmRes = await postJson(
      '/api/eda/pcb/dfm',
      { cwd: tmpWs, board_material: 'FR4', custom_api_key: 'sk-should-be-redacted' },
      { 'x-eda-identity-token': revTok },
    );
    assert.equal(dfmRes.status, 200, `dfm failed: ${JSON.stringify(dfmRes.data)}`);

    // 2. Tracked mutating micro-op: POST /api/eda/pcb/tools/run (pour.gnd_plane, apply=true) as pcb_floorplan
    const pourRes = await postJson(
      '/api/eda/pcb/tools/run',
      {
        mode: 'tool',
        tool_id: 'pour.gnd_plane',
        params: { net: 'GND', layers: [2] },
        apply: true,
        cwd: tmpWs,
      },
      { 'x-eda-identity-token': fpTok },
    );
    assert.equal(pourRes.status, 200, `pour failed: ${JSON.stringify(pourRes.data)}`);

    // 3. Tracked mutating workflow write as human_ui
    const wfRes = await postJson(
      '/api/workflow/plan',
      {
        cwd: tmpWs,
        plan_yaml: [
          'project: OpsLedgerSmoke',
          'summary: Audit ledger smoke test',
          'power_rails:',
          '  - name: VDD_3V3',
          '    voltage: 3.3V',
          'tasks:',
          '  - id: T1-power',
          '    title: Power stage',
          '    status: pending',
          '    in_scope: [LDO]',
          '    out_of_scope: []',
          '    depends_on: []',
        ].join('\n') + '\n',
      },
      humanHeaders,
    );
    assert.equal(wfRes.status, 200, `workflow/plan failed: ${JSON.stringify(wfRes.data)}`);

    // Query ledger with verify=1 (authenticated via signed token)
    const ledgerRes = await fetch(`${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&verify=1`, {
      headers: { 'x-eda-identity-token': revTok },
    });
    assert.equal(ledgerRes.status, 200);
    const ledgerData = await ledgerRes.json();
    assert.equal(ledgerData.ok, true);
    assert.equal(ledgerData.exists, true);
    assert.equal(ledgerData.verification.valid, true);
    assert.equal(ledgerData.verification.total_entries, 3);
    assert.equal(ledgerData.total, 3);
    assert.equal(ledgerData.entries.length, 3);

    // Ensure none of the skipped endpoints appear
    const endpoints = ledgerData.entries.map((e) => e.endpoint);
    assert.deepEqual(endpoints, [
      '/api/eda/pcb/dfm',
      '/api/eda/pcb/tools/run',
      '/api/workflow/plan',
    ]);
    assert.equal(endpoints.includes('/health'), false);
    assert.equal(endpoints.includes('/api/agent/identity/register'), false);
    assert.equal(endpoints.includes('/api/eda/audit/ledger'), false);

    // Check entry metadata, secret redaction, identity fields, and human_ui handling
    const [e1, e2, e3] = ledgerData.entries;
    assert.equal(e1.seq, 1);
    assert.equal(e1.prev_hash, GENESIS_HASH);
    assert.equal(e1.category, 'pcb_verify');
    assert.equal(e1.mutating, false);
    assert.equal(e1.role, 'pcb_review');
    assert.equal(e1.session_id, 'sid-ops-rev');
    assert.equal(e1.request.custom_api_key, '[REDACTED]');

    assert.equal(e2.seq, 2);
    assert.equal(e2.prev_hash, e1.entry_hash);
    assert.equal(e2.category, 'pcb_micro');
    assert.equal(e2.mutating, true);
    assert.equal(e2.role, 'pcb_floorplan');
    assert.equal(e2.session_id, 'sid-ops-fp');
    assert.equal(e2.module_id, 'mod-pwr');
    assert.equal(e2.dispatch_epoch, 3);
    assert.equal(e2.response_summary.applied, true);

    assert.equal(e3.seq, 3);
    assert.equal(e3.prev_hash, e2.entry_hash);
    assert.equal(e3.category, 'workflow');
    assert.equal(e3.mutating, true);
    assert.equal(e3.role, 'human_ui');

    // Query filters: mutatingOnly=1, sessionId, limit
    const mutOnlyRes = await fetch(
      `${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&mutatingOnly=1`,
      { headers: humanHeaders },
    );
    assert.equal(mutOnlyRes.status, 200);
    const mutOnly = await mutOnlyRes.json();
    assert.equal(mutOnly.total, 2);
    assert.deepEqual(
      mutOnly.entries.map((e) => e.seq),
      [2, 3],
    );

    const bySessionRes = await fetch(
      `${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&sessionId=sid-ops-fp`,
      { headers: humanHeaders },
    );
    assert.equal(bySessionRes.status, 200);
    const bySession = await bySessionRes.json();
    assert.equal(bySession.total, 1);
    assert.equal(bySession.entries[0].seq, 2);

    const limitedRes = await fetch(
      `${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&limit=2`,
      { headers: humanHeaders },
    );
    assert.equal(limitedRes.status, 200);
    const limited = await limitedRes.json();
    assert.equal(limited.total, 3);
    assert.deepEqual(
      limited.entries.map((e) => e.seq),
      [2, 3],
    );

    const futureSinceRes = await fetch(
      `${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&since=${encodeURIComponent('2099-01-01T00:00:00.000Z')}`,
      { headers: humanHeaders },
    );
    assert.equal(futureSinceRes.status, 200);
    const futureSince = await futureSinceRes.json();
    assert.equal(futureSince.total, 0);
    assert.deepEqual(futureSince.entries, []);

    const epochSinceRes = await fetch(
      `${base}/api/eda/audit/ledger?cwd=${encodeURIComponent(tmpWs)}&since=0`,
      { headers: humanHeaders },
    );
    assert.equal(epochSinceRes.status, 200);
    const epochSince = await epochSinceRes.json();
    assert.equal(epochSince.total, 3);

    // Close daemon (flushes ledger) and verify on-disk file directly
    await daemon.close();
    daemon = null;

    const diskPath = path.join(tmpWs, '.eda-agent', 'history', 'ops-ledger.jsonl');
    assert.equal(fs.existsSync(diskPath), true);
    const diskVerify = await verifyOpsLedgerFile(diskPath);
    assert.equal(diskVerify.valid, true);
    assert.equal(diskVerify.total_entries, 3);
    assert.equal(diskVerify.broken_seq, null);
  } finally {
    if (daemon) await daemon.close();
    if (prevEdaPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevEdaPort;
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});
