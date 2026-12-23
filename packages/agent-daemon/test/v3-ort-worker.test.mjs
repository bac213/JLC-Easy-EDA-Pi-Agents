import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'ort-v3-worker' });
test.after(() => loader.unregister());
const {
  OrtWorkerManager,
  encodeBinaryFrame,
  tryDecodeBinaryFrame,
  evaluateVramAdmission,
  sha256File,
  DEFAULT_VRAM_WARN_BYTES,
  DEFAULT_VRAM_HARD_LIMIT_BYTES,
  ORT_SESSION_VRAM_FACTOR,
  estimateSessionVramBytes,
} = await loader.import('../src/ml/ortWorkerManager.ts', import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Binary frame codec round-trips header + raw Float32 payload losslessly', () => {
  const arr = new Float32Array([1.5, -2.25, 3.75, 0.125]);
  const pay = Buffer.from(arr.buffer);
  const frame = encodeBinaryFrame({ op: 'infer', model_id: 'm1' }, pay);
  assert.equal(tryDecodeBinaryFrame(frame.subarray(0, 6)), null); // incomplete
  const dec = tryDecodeBinaryFrame(frame);
  assert.ok(dec);
  assert.equal(dec.consumed, frame.length);
  assert.deepEqual(dec.header, { op: 'infer', model_id: 'm1' });
  const out = new Float32Array(dec.payload.buffer, dec.payload.byteOffset, 4);
  assert.deepEqual([...out], [1.5, -2.25, 3.75, 0.125]);
});

test('VRAM admission guard enforces 12.0 GB warn and 13.5 GB hard GPU->CPU downgrade', () => {
  const ok = evaluateVramAdmission(8_000_000_000);
  assert.equal(ok.allowGpu, true);
  assert.equal(ok.warning, undefined);

  const warn = evaluateVramAdmission(DEFAULT_VRAM_WARN_BYTES + 100_000_000);
  assert.equal(warn.allowGpu, true);
  assert.ok(warn.warning && warn.warning.includes('warn threshold'));

  const hard = evaluateVramAdmission(DEFAULT_VRAM_HARD_LIMIT_BYTES);
  assert.equal(hard.allowGpu, false);
  assert.ok(hard.forcedCpuReason && hard.forcedCpuReason.includes('forcing CPUExecutionProvider'));
});

test('OrtWorkerManager enforces SHA-256 verification, 13.5 GB CPU downgrade, binary echo & 60s idle auto-unload', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ort-worker-test-'));
  test.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const fakeModelPath = path.join(tmpDir, 'dummy.onnx');
  writeFileSync(fakeModelPath, Buffer.from('FAKE_ONNX_MODEL_BYTES'));
  const goodSha = await sha256File(fakeModelPath);

  // Tiny deterministic mock Python worker speaking the exact binary-frame protocol
  const mockWorkerPath = path.join(tmpDir, 'mock_worker.py');
  writeFileSync(
    mockWorkerPath,
    [
      'import json, struct, sys',
      'si, so = sys.stdin.buffer, sys.stdout.buffer',
      'def rx():',
      '    b = si.read(4)',
      '    if not b: return None',
      '    hl = struct.unpack(">I", b)[0]',
      '    h = json.loads(si.read(hl).decode())',
      '    pl = struct.unpack(">I", si.read(4))[0]',
      '    p = si.read(pl) if pl else b""',
      '    return h, p',
      'def tx(h, p=b""):',
      '    hb = json.dumps(h).encode()',
      '    so.write(struct.pack(">I", len(hb)) + hb + struct.pack(">I", len(p)) + p)',
      '    so.flush()',
      'while True:',
      '    f = rx()',
      '    if f is None: break',
      '    h, p = f',
      '    if h["op"] == "shutdown":',
      '        tx({"ok": True})',
      '        break',
      '    if h["op"] == "ping":',
      '        tx({"ok": True, "providers": ["CPUExecutionProvider"], "ort_version": "mock-1.0"})',
      '    elif h["op"] == "infer":',
      '        prov = h["providers"][0]',
      '        tx({"ok": True, "provider_used": prov, "outputs": [{"name": "echo", "dtype": "float32", "shape": [2], "byteOffset": 0, "byteLength": len(p)}]}, p)',
    ].join('\n'),
  );

  // Simulate VRAM at 14.0 GB (> 13.5 GB hard ceiling) -> MUST force CPU even though model prefers CUDA!
  const mgr = new OrtWorkerManager({
    workerScriptPath: mockWorkerPath,
    idleUnloadMs: 120,
    probeVramUsedBytes: async () => 14_000_000_000,
  });

  // 1) Bad SHA-256 must fail closed before spawning worker
  mgr.registerModel({
    id: 'bad_sha_model',
    family: 'pcb_critic_v2',
    onnxPath: fakeModelPath,
    expectedSha256: '0'.repeat(64),
  });
  const badRes = await mgr.infer('bad_sha_model', []);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.code, 'SHA256_MISMATCH');
  assert.equal(mgr.getStats().running, false);

  // 2) Valid SHA-256 + 14 GB VRAM -> must force CPU + return exact binary echo
  mgr.registerModel({
    id: 'good_model',
    family: 'subcircuit_flow_v3',
    onnxPath: fakeModelPath,
    expectedSha256: goodSha,
    preferredProviders: ['cuda', 'directml', 'cpu'],
  });
  const ping = await mgr.ping();
  assert.equal(ping.ok, true);
  assert.equal(ping.ortVersion, 'mock-1.0');

  const input = new Float32Array([42.5, -7.25]);
  const res = await mgr.infer('good_model', [
    { name: 'x', dtype: 'float32', shape: [2], data: input },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.providerUsed, 'cpu');
  assert.ok(res.warning && res.warning.includes('forcing CPUExecutionProvider'));
  const echoed = new Float32Array(
    res.outputs.echo.bytes.buffer,
    res.outputs.echo.bytes.byteOffset,
    2,
  );
  assert.deepEqual([...echoed], [42.5, -7.25]);
  assert.equal(mgr.getStats().running, true);

  // 3) Idle auto-unload timer must automatically release worker process!
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(mgr.getStats().running, false);
  assert.ok(mgr.getStats().unloadCount >= 1);
});

test('Real ort_worker.py CPU smoke check on production subcircuit_gnn.onnx (skips cleanly if no ORT venv)', async (t) => {
  const venvPy = [
    path.resolve(__dirname, '../../../.venv-ort/Scripts/python.exe'),
    path.resolve(__dirname, '../../../.venv/Scripts/python.exe'),
    path.resolve(__dirname, '../../../tools/pcb-gnn-lab/.venv/Scripts/python.exe'),
  ].find((p) => existsSync(p));
  const prodOnnx = path.resolve(__dirname, '../../agent-assets/models/pcb-gnn/subcircuit_gnn.onnx');
  if (!venvPy || !existsSync(prodOnnx)) {
    t.skip('No local ORT venv or production ONNX available');
    return;
  }
  const mgr = new OrtWorkerManager({
    pythonBin: venvPy,
    idleUnloadMs: 5_000,
    probeVramUsedBytes: async () => 14_500_000_000, // Force CPU so we never touch training GPU!
  });
  test.after(async () => {
    await mgr.unload('test_end');
  });
  const ping = await mgr.ping();
  assert.equal(ping.ok, true);
  if (!ping.ortVersion) {
    t.skip('onnxruntime not installed in venv');
    return;
  }
  assert.ok(ping.providers.includes('CPUExecutionProvider'));
});

test('Wave-3 S4 实测 F: stale worker late stdout/exit from timed-out epoch is dropped cleanly', async () => {
  const workers = [];
  const makeMockWorker = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.exitCode = null;
    proc.stdin = {
      write(_buf, cb) {
        if (cb) cb(null);
        return true;
      },
      end() {},
    };
    proc.kill = () => {
      proc.killed = true;
    };
    workers.push(proc);
    return proc;
  };

  const mgr = new OrtWorkerManager({
    requestTimeoutMs: 60,
    idleUnloadMs: 5_000,
    spawnWorker: () => makeMockWorker(),
  });
  test.after(async () => {
    await mgr.unload('test_end');
  });

  // 1) First ping hangs and times out at 60ms -> spawns worker[0] and unloads/bumps epoch
  await assert.rejects(() => mgr.ping(), /timed out/);
  assert.equal(workers.length, 1);

  // 2) Second ping spawns worker[1]. At +10ms old worker[0] emits late `providers=['old']` + spoofed req_id + exit;
  //    at +25ms new worker[1] emits `providers=['new']`. Manager MUST ignore old worker[0] and return ['new']!
  const p2 = mgr.ping();
  setTimeout(() => {
    workers[0].stdout.emit('data', encodeBinaryFrame({ ok: true, providers: ['old'], request_id: 1 }));
    workers[0].stdout.emit('data', encodeBinaryFrame({ ok: true, providers: ['old_spoof'], request_id: 2 }));
    workers[0].emit('exit', 1, null);
  }, 10);
  setTimeout(() => {
    workers[1].stdout.emit('data', encodeBinaryFrame({ ok: true, providers: ['new'], request_id: 2 }));
  }, 25);

  const res2 = await p2;
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.providers, ['new']);
  assert.equal(workers.length, 2);
});

// ============================================================================
// P1-A2: unload()/shutdown() must reject in-flight requests immediately (no 20 s wait)
// ============================================================================
function makeHangingMockWorker(registry) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.killSignals = [];
  proc.stdin = {
    destroyed: false,
    writable: true,
    write(_buf, cb) {
      if (cb) cb(null);
      return true;
    },
    end() {},
  };
  proc.kill = (sig) => {
    proc.killed = true;
    proc.killSignals.push(sig ?? 'SIGTERM');
  };
  registry.push(proc);
  return proc;
}

for (const method of ['unload', 'shutdown']) {
  test(`P1-A2: OrtWorkerManager.${method}() immediately rejects pending request instead of waiting for the 20s timeout`, async () => {
    const workers = [];
    const mgr = new OrtWorkerManager({
      requestTimeoutMs: 20_000,
      idleUnloadMs: 60_000,
      spawnWorker: () => makeHangingMockWorker(workers),
    });
    const inflight = mgr.ping();
    const settled = inflight.then(
      () => ({ ok: true }),
      (err) => ({ ok: false, err }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(workers.length, 1);
    const started = Date.now();
    await mgr[method]('test_reload');
    const out = await settled;
    const elapsed = Date.now() - started;
    assert.equal(out.ok, false);
    assert.match(String(out.err?.message), /ORT worker unloaded\/reloaded/);
    assert.ok(elapsed < 1500, `pending must reject right away, took ${elapsed}ms`);
    // Busy worker cannot read a shutdown frame -> killed immediately.
    assert.deepEqual(workers[0].killSignals, ['SIGKILL']);
    assert.equal(mgr.getStats().running, false);

    // Late frames from the unloaded epoch are dropped and the manager can serve again on a fresh worker.
    workers[0].stdout.emit('data', encodeBinaryFrame({ ok: true, providers: ['stale'], request_id: 1 }));
    const next = mgr.ping();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(workers.length, 2);
    workers[1].stdout.emit('data', encodeBinaryFrame({ ok: true, providers: ['fresh'], request_id: 2 }));
    assert.deepEqual((await next).providers, ['fresh']);
    await mgr.unload('test_end');
  });
}

// ============================================================================
// P1-A3: Node-side VRAM reservation for a not-yet-resident Session
// ============================================================================
test('P1-A3: estimateSessionVramBytes uses ~2.5x ONNX bytes with a 128 MB floor', () => {
  assert.equal(estimateSessionVramBytes(1_000), 128 * 1024 * 1024);
  assert.equal(estimateSessionVramBytes(0), 128 * 1024 * 1024);
  assert.equal(estimateSessionVramBytes(Number.NaN), 128 * 1024 * 1024);
  assert.equal(estimateSessionVramBytes(400 * 1024 * 1024), 1000 * 1024 * 1024);
  assert.equal(ORT_SESSION_VRAM_FACTOR, 2.5);
});

test('P1-A3: evaluateVramAdmission(used + estimatedNewSession >= hard) forces CPU even when used is below the hard limit', () => {
  const hard = DEFAULT_VRAM_HARD_LIMIT_BYTES;
  const below = hard - 50_000_000; // 13.45 GB: under the limit by itself
  assert.equal(evaluateVramAdmission(below).allowGpu, true);
  const reserved = evaluateVramAdmission(below, DEFAULT_VRAM_WARN_BYTES, hard, 256 * 1024 * 1024);
  assert.equal(reserved.allowGpu, false);
  assert.ok(reserved.forcedCpuReason.includes('estimated new session'));
  assert.ok(reserved.forcedCpuReason.includes('forcing CPUExecutionProvider'));
  // plenty of room -> GPU allowed
  assert.equal(evaluateVramAdmission(4_000_000_000, DEFAULT_VRAM_WARN_BYTES, hard, 256 * 1024 * 1024).allowGpu, true);
  // unknown VRAM stays permissive
  assert.equal(evaluateVramAdmission(null, DEFAULT_VRAM_WARN_BYTES, hard, 1e12).allowGpu, true);
});

function writeEvictingMockWorker(tmpDir) {
  const mockWorkerPath = path.join(tmpDir, 'mock_vram_worker.py');
  writeFileSync(
    mockWorkerPath,
    [
      'import json, struct, sys',
      'si, so = sys.stdin.buffer, sys.stdout.buffer',
      'resident = []',
      'def rx():',
      '    b = si.read(4)',
      '    if not b: return None',
      '    hl = struct.unpack(">I", b)[0]',
      '    h = json.loads(si.read(hl).decode())',
      '    pl = struct.unpack(">I", si.read(4))[0]',
      '    p = si.read(pl) if pl else b""',
      '    return h, p',
      'def tx(h, p=b""):',
      '    hb = json.dumps(h).encode()',
      '    so.write(struct.pack(">I", len(hb)) + hb + struct.pack(">I", len(p)) + p)',
      '    so.flush()',
      'while True:',
      '    f = rx()',
      '    if f is None: break',
      '    h, p = f',
      '    if h["op"] == "shutdown":',
      '        tx({"ok": True})',
      '        break',
      '    if h["op"] == "ping":',
      '        tx({"ok": True, "request_id": h.get("request_id"), "providers": ["CPUExecutionProvider"], "ort_version": "mock-1.0", "loaded_sessions": len(resident), "max_sessions": 1, "estimated_vram_bytes": 0, "vram_budget_bytes": 1024, "evictions_total": 0})',
      '    elif h["op"] == "infer":',
      '        prov = h["providers"][0]',
      '        evicted = []',
      '        key = h["onnx_path"]',
      '        if prov != "cpu" and key not in resident:',
      '            resident.append(key)',
      '            while len(resident) > 1:',
      '                evicted.append({"onnx_path": resident.pop(0), "reason": "max_sessions"})',
      '        resp = {"ok": True, "request_id": h.get("request_id"), "provider_used": prov, "outputs": [{"name": "echo", "dtype": "float32", "shape": [1], "byteOffset": 0, "byteLength": len(p)}]}',
      '        if evicted: resp["evicted"] = evicted',
      '        tx(resp, p)',
    ].join('\n'),
  );
  return mockWorkerPath;
}

test('P1-A3: Node reserves estimated Session VRAM before loading -> CPU fallback near the hard limit; resident/evicted models tracked', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ort-vram-reserve-'));
  test.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const modelA = path.join(tmpDir, 'a.onnx');
  const modelB = path.join(tmpDir, 'b.onnx');
  writeFileSync(modelA, Buffer.from('MODEL_A_BYTES'));
  writeFileSync(modelB, Buffer.from('MODEL_B_BYTES'));
  const mockWorkerPath = writeEvictingMockWorker(tmpDir);

  let vramUsed = DEFAULT_VRAM_HARD_LIMIT_BYTES - 50_000_000; // 13.45 GB, 50 MB under the hard limit
  const mgr = new OrtWorkerManager({
    workerScriptPath: mockWorkerPath,
    idleUnloadMs: 60_000,
    probeVramUsedBytes: async () => vramUsed,
  });
  test.after(async () => {
    await mgr.unload('test_end');
  });
  mgr.registerModel({ id: 'a', family: 'pcb_critic_v2', onnxPath: modelA, preferredProviders: ['cuda', 'cpu'] });
  mgr.registerModel({ id: 'b', family: 'pcb_critic_v2', onnxPath: modelB, preferredProviders: ['cuda', 'cpu'] });
  const input = [{ name: 'x', dtype: 'float32', shape: [1], data: new Float32Array([1]) }];

  // 1) 13.45 GB + >=128 MB estimate >= 13.5 GB -> must NOT create a GPU Session: forced CPU
  const r1 = await mgr.infer('a', input);
  assert.equal(r1.ok, true);
  assert.equal(r1.providerUsed, 'cpu');
  assert.ok(r1.warning.includes('estimated new session'));
  assert.equal(mgr.getStats().gpuResidentModels, 0);

  // 2) VRAM freed -> GPU admitted and the model becomes resident
  vramUsed = 4_000_000_000;
  const r2 = await mgr.infer('a', input);
  assert.equal(r2.providerUsed, 'cuda');
  assert.equal(mgr.getStats().gpuResidentModels, 1);

  // 3) Resident model needs no extra reservation: 13.45 GB (< 13.5 GB) still allows its GPU Session
  vramUsed = DEFAULT_VRAM_HARD_LIMIT_BYTES - 50_000_000;
  const r3 = await mgr.infer('a', input);
  assert.equal(r3.providerUsed, 'cuda');
  assert.equal(r3.warning?.includes('forcing CPUExecutionProvider') ?? false, false);

  // 4) A second, new model at the same pressure is reserved against -> CPU
  const r4 = await mgr.infer('b', input);
  assert.equal(r4.providerUsed, 'cpu');

  // 5) With headroom model b loads on GPU; worker (max_sessions=1) evicts a -> Node drops a's residency
  vramUsed = 4_000_000_000;
  const r5 = await mgr.infer('b', input);
  assert.equal(r5.providerUsed, 'cuda');
  assert.equal(mgr.getStats().gpuResidentModels, 1);
  // a must be reserved against again (evicted from the worker)
  vramUsed = DEFAULT_VRAM_HARD_LIMIT_BYTES - 50_000_000;
  const r6 = await mgr.infer('a', input);
  assert.equal(r6.providerUsed, 'cpu');

  // 7) ping surfaces worker session diagnostics
  const ping = await mgr.ping();
  assert.deepEqual(ping.sessions, {
    loadedSessions: 1,
    maxSessions: 1,
    estimatedVramBytes: 0,
    vramBudgetBytes: 1024,
    evictionsTotal: 0,
  });
});

// ============================================================================
// P1-A3: real ort_worker.py Session LRU cache (pure-python; no onnxruntime needed)
// ============================================================================
function runPython(args, opts = {}) {
  return spawnSync('python', args, { encoding: 'utf8', timeout: 20_000, windowsHide: true, ...opts });
}

const PY_AVAILABLE = (() => {
  try {
    return runPython(['--version']).status === 0;
  } catch {
    return false;
  }
})();

test('P1-A3: ort_worker.py SessionCache evicts LRU by max_sessions and by estimated VRAM budget', { skip: !PY_AVAILABLE && 'python not available' }, () => {
  const scriptsDir = path.resolve(__dirname, '../scripts');
  const code = [
    'import json, os, sys',
    `sys.path.insert(0, ${JSON.stringify(scriptsDir)})`,
    'import ort_worker as w',
    'out = {}',
    'MB = 1024 * 1024',
    'def load(c, key, est):',
    '    fits = c.make_room(est)',
    '    c.put(key, object(), "cuda" if est else "cpu", est)',
    '    return fits',
    '# --- max_sessions=2: LRU order respected (touching A makes B the oldest) ---',
    'c = w.SessionCache(max_sessions=2, vram_budget_bytes=10_000 * MB)',
    'load(c, ("A", "", ("CUDAExecutionProvider",)), 128 * MB)',
    'load(c, ("B", "", ("CUDAExecutionProvider",)), 128 * MB)',
    'c.get(("A", "", ("CUDAExecutionProvider",)))',
    'load(c, ("C", "", ("CUDAExecutionProvider",)), 128 * MB)',
    'out["count_keys"] = sorted(k[0] for k in c.sessions)',
    'out["count_evicted"] = [e["onnx_path"] for e in c.take_evicted()]',
    'out["count_diag"] = c.diagnostics()',
    '# --- VRAM budget 300 MB: a 3rd 128 MB session pushes out the oldest GPU session ---',
    'c = w.SessionCache(max_sessions=10, vram_budget_bytes=300 * MB)',
    'load(c, ("A", "", ()), 128 * MB)',
    'load(c, ("B", "", ()), 128 * MB)',
    'fits3 = load(c, ("C", "", ()), 128 * MB)',
    'out["budget_keys"] = sorted(k[0] for k in c.sessions)',
    'out["budget_fits3"] = fits3',
    'out["budget_reason"] = [e["reason"] for e in c.take_evicted()]',
    'out["budget_est"] = c.estimated_vram_bytes',
    '# --- a single session larger than the whole budget cannot fit: caller must fall back to CPU ---',
    'c = w.SessionCache(max_sessions=3, vram_budget_bytes=200 * MB)',
    'load(c, ("A", "", ()), 128 * MB)',
    'out["oversize_fits"] = c.make_room(500 * MB)',
    'out["oversize_left"] = len(c)',
    '# --- CPU sessions consume no VRAM budget but still count against max_sessions ---',
    'c = w.SessionCache(max_sessions=2, vram_budget_bytes=200 * MB)',
    'load(c, ("cpu1", "", ()), 0)',
    'load(c, ("cpu2", "", ()), 0)',
    'out["cpu_fits_gpu"] = c.make_room(128 * MB)',
    'out["cpu_left"] = len(c)',
    '# --- estimate: floor 128 MB, ~2.5x file size ---',
    'import tempfile',
    'p = os.path.join(tempfile.mkdtemp(), "m.onnx")',
    'open(p, "wb").write(b"x" * 100)',
    'out["est_small"] = w.estimate_session_vram_bytes(p)',
    'open(p, "wb").write(b"x" * (100 * MB))',
    'out["est_large"] = w.estimate_session_vram_bytes(p)',
    '# --- env knobs ---',
    'os.environ["EDA_ORT_MAX_SESSIONS"] = "7"',
    'os.environ["EDA_ORT_SESSION_VRAM_BUDGET_MB"] = "512"',
    'e = w.SessionCache()',
    'out["env_max"] = e.max_sessions',
    'out["env_budget_mb"] = e.vram_budget_bytes // MB',
    'del os.environ["EDA_ORT_MAX_SESSIONS"]',
    'del os.environ["EDA_ORT_SESSION_VRAM_BUDGET_MB"]',
    'out["default_max"] = w.SessionCache().max_sessions',
    'print(json.dumps(out))',
  ].join('\n');
  const res = runPython(['-c', code]);
  assert.equal(res.status, 0, `python failed: ${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  const MB = 1024 * 1024;
  assert.deepEqual(out.count_keys, ['A', 'C']);
  assert.deepEqual(out.count_evicted, ['B']);
  assert.equal(out.count_diag.loaded_sessions, 2);
  assert.equal(out.count_diag.max_sessions, 2);
  assert.equal(out.count_diag.evictions_total, 1);
  assert.equal(out.count_diag.estimated_vram_bytes, 256 * MB);
  assert.deepEqual(out.budget_keys, ['B', 'C']);
  assert.equal(out.budget_fits3, true);
  assert.deepEqual(out.budget_reason, ['vram_budget']);
  assert.equal(out.budget_est, 256 * MB);
  assert.equal(out.oversize_fits, false);
  assert.equal(out.oversize_left, 0);
  assert.equal(out.cpu_fits_gpu, true);
  assert.equal(out.cpu_left, 1);
  assert.equal(out.est_small, 128 * MB);
  assert.equal(out.est_large, 250 * MB);
  assert.equal(out.env_max, 7);
  assert.equal(out.env_budget_mb, 512);
  assert.equal(out.default_max, 3);
});

test('P1-A3: real ort_worker.py keeps the binary-frame protocol and reports session diagnostics on ping/status', { skip: !PY_AVAILABLE && 'python not available' }, async () => {
  const script = path.resolve(__dirname, '../scripts/ort_worker.py');
  const child = spawn('python', ['-u', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, EDA_ORT_MAX_SESSIONS: '2', EDA_ORT_SESSION_VRAM_BUDGET_MB: '1024' },
  });
  test.after(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  });
  let rx = Buffer.alloc(0);
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    for (;;) {
      const dec = tryDecodeBinaryFrame(rx);
      if (!dec) break;
      rx = rx.subarray(dec.consumed);
      waiters.shift()?.(dec);
    }
  });
  const rpc = (header) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('worker rpc timeout')), 15_000);
      waiters.push((dec) => {
        clearTimeout(t);
        resolve(dec);
      });
      child.stdin.write(encodeBinaryFrame(header));
    });
  for (const op of ['ping', 'status']) {
    const dec = await rpc({ op, request_id: 7 });
    assert.equal(dec.header.ok, true);
    assert.equal(dec.header.request_id, 7);
    assert.ok(Array.isArray(dec.header.providers));
    assert.equal(dec.header.loaded_sessions, 0);
    assert.equal(dec.header.max_sessions, 2);
    assert.equal(dec.header.estimated_vram_bytes, 0);
    assert.equal(dec.header.vram_budget_bytes, 1024 * 1024 * 1024);
    assert.equal(dec.header.evictions_total, 0);
    assert.equal(dec.payload.length, 0);
  }
  const bye = await rpc({ op: 'shutdown', request_id: 9 });
  assert.equal(bye.header.ok, true);
});
