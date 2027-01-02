/**
 * Hard-isolated PCB Script Sandbox (`node:worker_threads` + pure-VM-realm `node:vm`).
 *
 * Defense-in-depth security guarantees (hardened against Red-Team P0-1 & P1-7):
 * 1. Dedicated Worker thread with strict V8 `resourceLimits` (64 MB old-gen heap cap),
 *    Worker concurrency semaphore (max 3 concurrent Workers), and hard wall-clock `worker.terminate()`.
 * 2. ZERO host-realm objects or functions are ever injected into the VM context!
 *    `snapshot` and `params` cross into the VM ONLY as JSON strings (primitives).
 *    The entire helper SDK (`pcb`, `geometry`, `patchBuilder`, `blockBuilder`, `log`) is
 *    constructed and frozen strictly INSIDE the VM realm via `vm.Script`, with
 *    `codeGeneration: { strings: false, wasm: false }` and `microtaskMode: 'afterEvaluate'`.
 *    User code is compiled via `vm.compileFunction` (eliminating IIFE strict-mode breakout),
 *    and output crosses back ONLY as a bounded JSON string (<= 2 MB).
 * 3. Pure data-in / data-out contract: never touches live EDA canvas, filesystem, or network;
 *    post-validates `maxOps` on raw returned objects as well as builder calls.
 */
import { Worker } from 'node:worker_threads';
import { countPatchOperations, type PcbPatch } from './pcbPatch.js';
import type { Scene } from './scene.js';

export interface SandboxPinSnapshot {
  number: string;
  net: string;
  layer: number;
  xMm: number;
  yMm: number;
  dxMm: number;
  dyMm: number;
  widthMm: number;
  heightMm: number;
  boundsMm: { minX: number; minY: number; maxX: number; maxY: number };
  holeWidthMm?: number;
  holeHeightMm?: number;
  metallized?: boolean;
}

export interface SandboxHoleSnapshot {
  id: string;
  layer: number;
  kind: 'npth' | 'slot' | 'via' | 'cutout' | 'copper';
  net?: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  boundsMm: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface SandboxPartSnapshot {
  id: string;
  ref: string;
  name: string;
  layer: number;
  rotation: number;
  rotationDeg: number;
  locked: boolean;
  lockedReason?: string;
  dnp: boolean;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  boundsMm: { minX: number; minY: number; maxX: number; maxY: number };
  pins: SandboxPinSnapshot[];
  holes: SandboxHoleSnapshot[];
}

export interface SandboxPcbSnapshot {
  boardMm: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
  boardPolygonMm: Array<[number, number]>;
  boardHolesMm: Array<Array<[number, number]>>;
  lockedRefs: string[];
  parts: SandboxPartSnapshot[];
  nets: Record<string, Array<{ ref: string; pin: string; xMm: number; yMm: number }>>;
}

export interface SandboxRunOptions {
  scriptSource: string;
  scene: Scene;
  lockedRefs?: Iterable<string>;
  params?: Record<string, unknown>;
  timeoutMs?: number;
  maxOps?: number;
}

export interface SandboxRunResult {
  ok: boolean;
  durationMs: number;
  logs: string[];
  resultKind?: 'block' | 'patch' | 'analyze';
  blockDraft?: Record<string, unknown>;
  patchDraft?: PcbPatch;
  analysis?: unknown;
  error?: string;
}

const MAX_CONCURRENT_WORKERS = 3;
const MAX_OUTPUT_JSON_BYTES = 2 * 1024 * 1024;
let activeWorkers = 0;
const workerWaitQueue: Array<() => void> = [];

async function acquireWorkerSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers++;
    return;
  }
  await new Promise<void>((resolve) => workerWaitQueue.push(resolve));
  activeWorkers++;
}

function releaseWorkerSlot(): void {
  activeWorkers = Math.max(0, activeWorkers - 1);
  const next = workerWaitQueue.shift();
  if (next) next();
}

const FORBIDDEN_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bprocess\b/, reason: '禁止访问 process' },
  { re: /\brequire\s*\(/, reason: '禁止调用 require()' },
  { re: /\bimport\s*\(/, reason: '禁止动态 import()' },
  { re: /\bglobalThis\b|\bglobal\b/, reason: '禁止访问全局对象' },
  { re: /\bFunction\b|\beval\s*\(/, reason: '禁止动态代码求值 eval/Function' },
  { re: /\b__proto__\b|\bconstructor\b|\bprototype\b/, reason: '禁止访问原型链逃逸属性' },
  { re: /\bchild_process\b|\bworker_threads\b|\bfetch\s*\(|\bWebAssembly\b/, reason: '禁止访问系统/网络能力' },
  { re: /\bProxy\b|\bReflect\b/, reason: '禁止 Proxy/Reflect 元编程拦截' },
  { re: /\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}/, reason: '禁止 Unicode 标识符转义绕过' },
];

/**
 * Lexer-safe comment stripper: ignores `//` and `/* ... *\/` that occur inside
 * single/double/template string literals so `"/*"` cannot hide executable code.
 */
function stripCommentsPreservingStrings(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote: string | null = null;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function staticAuditSandboxScript(scriptSource: string): { ok: boolean; error?: string } {
  if (typeof scriptSource !== 'string' || !scriptSource.trim()) {
    return { ok: false, error: '脚本源码不能为空' };
  }
  if (scriptSource.length > 64_000) {
    return { ok: false, error: '脚本源码超出 64 KB 上限' };
  }
  const stripped = stripCommentsPreservingStrings(scriptSource);
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.re.test(stripped)) {
      return { ok: false, error: `沙盒安全策略拦截：${rule.reason}` };
    }
  }
  return { ok: true };
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function buildSandboxPcbSnapshot(
  scene: Scene,
  lockedRefs?: Iterable<string>,
): SandboxPcbSnapshot {
  const lockedSet = new Set<string>();
  for (const r of lockedRefs ?? []) {
    const k = String(r ?? '').trim().toUpperCase();
    if (k) lockedSet.add(k);
  }

  // Null-prototype map prevents prototype collisions on nets named `constructor`/`toString`.
  const nets: Record<string, Array<{ ref: string; pin: string; xMm: number; yMm: number }>> =
    Object.create(null);
  const parts: SandboxPartSnapshot[] = scene.parts.map((p) => {
    const isLocked = p.fixed || lockedSet.has(p.ref.trim().toUpperCase());
    if (isLocked) lockedSet.add(p.ref.trim().toUpperCase());
    const pins: SandboxPinSnapshot[] = p.pins.map((pin) => {
      const px = round4(pin.xNm / 1e6);
      const py = round4(pin.yNm / 1e6);
      if (pin.net) {
        if (!Object.hasOwn(nets, pin.net)) nets[pin.net] = [];
        nets[pin.net].push({ ref: p.ref, pin: pin.number, xMm: px, yMm: py });
      }
      const pMinX = round4(pin.bounds.minXNm / 1e6);
      const pMinY = round4(pin.bounds.minYNm / 1e6);
      const pMaxX = round4(pin.bounds.maxXNm / 1e6);
      const pMaxY = round4(pin.bounds.maxYNm / 1e6);
      return {
        number: pin.number,
        net: pin.net,
        layer: pin.layer,
        xMm: px,
        yMm: py,
        dxMm: round4((pin.xNm - p.xNm) / 1e6),
        dyMm: round4((pin.yNm - p.yNm) / 1e6),
        widthMm: round4(pMaxX - pMinX),
        heightMm: round4(pMaxY - pMinY),
        boundsMm: { minX: pMinX, minY: pMinY, maxX: pMaxX, maxY: pMaxY },
        ...(pin.holeWidthNm ? { holeWidthMm: round4(pin.holeWidthNm / 1e6) } : {}),
        ...(pin.holeHeightNm ? { holeHeightMm: round4(pin.holeHeightNm / 1e6) } : {}),
        ...(pin.metallized !== undefined ? { metallized: pin.metallized } : {}),
      };
    });
    const holes: SandboxHoleSnapshot[] = (p.holes ?? []).map((h) => {
      const hMinX = round4(h.bounds.minXNm / 1e6);
      const hMinY = round4(h.bounds.minYNm / 1e6);
      const hMaxX = round4(h.bounds.maxXNm / 1e6);
      const hMaxY = round4(h.bounds.maxYNm / 1e6);
      return {
        id: h.id,
        layer: h.layer,
        kind: h.kind,
        ...(h.net ? { net: h.net } : {}),
        xMm: round4((hMinX + hMaxX) / 2),
        yMm: round4((hMinY + hMaxY) / 2),
        widthMm: round4(hMaxX - hMinX),
        heightMm: round4(hMaxY - hMinY),
        boundsMm: { minX: hMinX, minY: hMinY, maxX: hMaxX, maxY: hMaxY },
      };
    });
    const minX = round4(p.bounds.minXNm / 1e6);
    const minY = round4(p.bounds.minYNm / 1e6);
    const maxX = round4(p.bounds.maxXNm / 1e6);
    const maxY = round4(p.bounds.maxYNm / 1e6);
    const lockedReason = lockedSet.has(p.ref.trim().toUpperCase())
      ? 'pcb-constraints.yaml'
      : p.fixedReason;
    return {
      id: p.id,
      ref: p.ref,
      name: p.name ?? '',
      layer: p.layer,
      rotation: p.rotation,
      rotationDeg: p.rotation,
      locked: isLocked,
      ...(isLocked && lockedReason ? { lockedReason } : {}),
      dnp: p.addIntoBom === false,
      xMm: round4(p.xNm / 1e6),
      yMm: round4(p.yNm / 1e6),
      widthMm: round4(maxX - minX),
      heightMm: round4(maxY - minY),
      boundsMm: { minX, minY, maxX, maxY },
      pins,
      holes,
    };
  });

  const minX = round4(scene.board.minXNm / 1e6);
  const minY = round4(scene.board.minYNm / 1e6);
  const maxX = round4(scene.board.maxXNm / 1e6);
  const maxY = round4(scene.board.maxYNm / 1e6);
  const boardPolygonMm: Array<[number, number]> =
    scene.boardPolygon && scene.boardPolygon.length >= 3
      ? scene.boardPolygon.map((pt) => [round4(pt.xNm / 1e6), round4(pt.yNm / 1e6)])
      : [
          [minX, minY],
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY],
        ];
  const boardHolesMm: Array<Array<[number, number]>> = (scene.boardHoles ?? []).map((hole) =>
    hole.map((pt) => [round4(pt.xNm / 1e6), round4(pt.yNm / 1e6)]),
  );

  return {
    boardMm: {
      minX,
      minY,
      maxX,
      maxY,
      width: round4(maxX - minX),
      height: round4(maxY - minY),
    },
    boardPolygonMm,
    boardHolesMm,
    lockedRefs: [...lockedSet].sort(),
    parts,
    nets,
  };
}

/**
 * Code executed STRICTLY INSIDE the VM realm to build the frozen SDK purely from VM-realm
 * intrinsics and primitive JSON string inputs — ZERO host-realm references ever cross in!
 */
const VM_REALM_SDK_JS = `
'use strict';
(function(snapJson, paramsJson, maxOps, maxOutputBytes) {
  function deepFreeze(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    Object.freeze(obj);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(obj[keys[i]]);
    }
    return obj;
  }

  function safeStr(val) {
    if (typeof val === 'string') return val;
    try { return JSON.stringify(val); } catch { return String(val); }
  }

  const snap = JSON.parse(snapJson);
  const params = deepFreeze(JSON.parse(paramsJson || '{}'));
  const logs = [];

  const partByRef = Object.create(null);
  for (let i = 0; i < snap.parts.length; i++) {
    const p = snap.parts[i];
    partByRef[String(p.ref).toUpperCase()] = p;
  }
  const netsMap = Object.create(null);
  const rawNetKeys = Object.keys(snap.nets || {});
  for (let i = 0; i < rawNetKeys.length; i++) {
    netsMap[rawNetKeys[i]] = snap.nets[rawNetKeys[i]];
  }
  const lockedSet = new Set((snap.lockedRefs || []).map((r) => String(r).toUpperCase()));

  const pcbApi = deepFreeze({
    board: snap.boardMm,
    boardPolygon: snap.boardPolygonMm,
    boardHoles: snap.boardHolesMm,
    lockedRefs: snap.lockedRefs,
    parts: snap.parts,
    nets: netsMap,
    part(ref) {
      const k = String(ref || '').trim().toUpperCase();
      return Object.hasOwn(partByRef, k) ? partByRef[k] : null;
    },
    partsByRefs(refs) {
      if (!Array.isArray(refs)) return [];
      const out = [];
      for (let i = 0; i < refs.length; i++) {
        const k = String(refs[i] || '').trim().toUpperCase();
        if (Object.hasOwn(partByRef, k)) out.push(partByRef[k]);
      }
      return out;
    },
    net(name) {
      const k = String(name || '');
      return Object.hasOwn(netsMap, k) ? netsMap[k] : [];
    },
    partsOnNet(name) {
      const k = String(name || '');
      const pins = Object.hasOwn(netsMap, k) ? netsMap[k] : [];
      const seen = new Set();
      const out = [];
      for (let i = 0; i < pins.length; i++) {
        const rk = String(pins[i].ref).toUpperCase();
        if (!seen.has(rk) && Object.hasOwn(partByRef, rk)) {
          seen.add(rk);
          out.push(partByRef[rk]);
        }
      }
      return out;
    },
    pinsOf(ref) {
      const k = String(ref || '').trim().toUpperCase();
      return Object.hasOwn(partByRef, k) ? partByRef[k].pins : [];
    },
    isLocked(ref) {
      return lockedSet.has(String(ref || '').trim().toUpperCase());
    },
  });

  const geometryApi = deepFreeze({
    distance(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); },
    manhattan(ax, ay, bx, by) { return Math.abs(bx - ax) + Math.abs(by - ay); },
    expandBox(b, pad) {
      if (!b || typeof b !== 'object') throw new TypeError('expandBox requires box object');
      return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad };
    },
    rectOverlap(a, b, gap = 0) {
      return !(a.maxX + gap <= b.minX || b.maxX + gap <= a.minX || a.maxY + gap <= b.minY || b.maxY + gap <= a.minY);
    },
    rectGap(a, b) {
      const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
      const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
      return Math.hypot(dx, dy);
    },
    rotatePoint(x, y, deg, cx = 0, cy = 0) {
      const rad = (deg * Math.PI) / 180;
      const dx = x - cx, dy = y - cy;
      const c = Math.cos(rad), s = Math.sin(rad);
      return { x: +(cx + dx * c - dy * s).toFixed(4), y: +(cy + dx * s + dy * c).toFixed(4) };
    },
    rotateBox(w, h, deg) {
      const rad = (deg * Math.PI) / 180;
      const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
      return { width: +(w * c + h * s).toFixed(4), height: +(w * s + h * c).toFixed(4) };
    },
    obbOverlap(a, b, gap = 0) {
      if (!a || !b) return false;
      const toObb = (o) => (typeof o.halfW === 'number' && typeof o.halfH === 'number'
        ? { cx: o.cx, cy: o.cy, halfW: o.halfW, halfH: o.halfH, angleDeg: o.angleDeg || 0 }
        : { cx: (o.minX + o.maxX) * 0.5, cy: (o.minY + o.maxY) * 0.5, halfW: (o.maxX - o.minX) * 0.5, halfH: (o.maxY - o.minY) * 0.5, angleDeg: 0 });
      const oa = toObb(a), ob = toObb(b);
      const rA = (oa.angleDeg * Math.PI) / 180, cA = Math.cos(rA), sA = Math.sin(rA);
      const rB = (ob.angleDeg * Math.PI) / 180, cB = Math.cos(rB), sB = Math.sin(rB);
      const dx = oa.cx - ob.cx, dy = oa.cy - ob.cy;
      const axes = [[cA, sA], [-sA, cA], [cB, sB], [-sB, cB]];
      for (const [ax, ay] of axes) {
        const dist = Math.abs(dx * ax + dy * ay);
        const pA = oa.halfW * Math.abs(cA * ax + sA * ay) + oa.halfH * Math.abs(-sA * ax + cA * ay);
        const pB = ob.halfW * Math.abs(cB * ax + sB * ay) + ob.halfH * Math.abs(-sB * ax + cB * ay);
        if (dist - (pA + pB) >= gap - 1e-6) return false;
      }
      return true;
    },
    circularPoints(cfg) {
      const { count, radiusMm, cx = 0, cy = 0, startDeg = 0, endDeg = 360, inward = true } = cfg || {};
      const n = Math.max(1, Math.min(500, Math.floor(count || 1)));
      const span = endDeg - startDeg;
      const closed = Math.abs(Math.abs(span) - 360) < 1e-6;
      const step = closed ? span / n : (n > 1 ? span / (n - 1) : 0);
      const pts = [];
      for (let i = 0; i < n; i++) {
        const ang = startDeg + step * i;
        const rad = (ang * Math.PI) / 180;
        const x = +(cx + radiusMm * Math.cos(rad)).toFixed(4);
        const y = +(cy + radiusMm * Math.sin(rad)).toFixed(4);
        const rot = (((Math.round(inward ? ang + 180 : ang) % 360) + 360) % 360);
        pts.push({ index: i, xMm: x, yMm: y, angleDeg: +ang.toFixed(3), rotationDeg: rot });
      }
      return pts;
    },
    linearPoints(cfg) {
      const { count, pitchMm, startX = 0, startY = 0, axis = 'x' } = cfg || {};
      const n = Math.max(1, Math.min(500, Math.floor(count || 1)));
      const pts = [];
      for (let i = 0; i < n; i++) {
        pts.push({
          index: i,
          xMm: +(startX + (axis === 'x' ? i * pitchMm : 0)).toFixed(4),
          yMm: +(startY + (axis === 'y' ? i * pitchMm : 0)).toFixed(4),
        });
      }
      return pts;
    },
    gridPoints(cfg) {
      const { count, cols, pitchXMm, pitchYMm, startX = 0, startY = 0 } = cfg || {};
      const n = Math.max(1, Math.min(500, Math.floor(count || 1)));
      const c = Math.max(1, Math.floor(cols || Math.ceil(Math.sqrt(n))));
      const pts = [];
      for (let i = 0; i < n; i++) {
        const col = i % c;
        const row = Math.floor(i / c);
        pts.push({
          index: i,
          col,
          row,
          xMm: +(startX + col * pitchXMm).toFixed(4),
          yMm: +(startY - row * pitchYMm).toFixed(4),
        });
      }
      return pts;
    },
    findOpenSlot(cfg) {
      const { anchorX, anchorY, widthMm, heightMm, occupiedBoxes = [], gapMm = 0.35, stepMm = 0.5, maxRadiusMm = 25 } = cfg || {};
      const hw = widthMm / 2, hh = heightMm / 2;
      const fits = (cx, cy) => {
        const box = { minX: cx - hw, minY: cy - hh, maxX: cx + hw, maxY: cy + hh };
        for (let i = 0; i < occupiedBoxes.length; i++) {
          const o = occupiedBoxes[i];
          if (!(box.maxX + gapMm <= o.minX || o.maxX + gapMm <= box.minX || box.maxY + gapMm <= o.minY || o.maxY + gapMm <= box.minY)) {
            return false;
          }
        }
        return true;
      };
      const steps = Math.ceil(maxRadiusMm / Math.max(0.1, stepMm));
      for (let r = 0; r <= steps; r++) {
        for (let gx = -r; gx <= r; gx++) {
          for (let gy = -r; gy <= r; gy++) {
            if (Math.max(Math.abs(gx), Math.abs(gy)) !== r) continue;
            const cx = +(anchorX + gx * stepMm).toFixed(4);
            const cy = +(anchorY + gy * stepMm).toFixed(4);
            if (fits(cx, cy)) return { xMm: cx, yMm: cy, distMm: +Math.hypot(cx - anchorX, cy - anchorY).toFixed(4) };
          }
        }
      }
      return null;
    },
  });

  let opCount = 0;
  function bumpOp(n) {
    opCount += (n || 1);
    if (opCount > maxOps) {
      throw new Error('操作计数超出沙盒配额 maxOps=' + maxOps);
    }
  }

  const patchOps = {
    moveParts: [],
    addTracks: [],
    deleteTrackIds: [],
    addVias: [],
    deleteViaIds: [],
    addPours: [],
    addFills: [],
    addRegions: [],
    moveDesignators: [],
    rebuildCopper: false,
  };

  const patchBuilder = Object.freeze({
    movePart(ref, xMm, yMm, rotationDeg, layer) {
      bumpOp(1);
      patchOps.moveParts.push({
        ref: String(ref),
        xMm: Number(xMm),
        yMm: Number(yMm),
        ...(rotationDeg !== undefined ? { rotationDeg: Number(rotationDeg) } : {}),
        ...(layer !== undefined ? { layer: Number(layer) } : {}),
      });
    },
    addTrack(net, layer, widthMm, pointsMm, lock = false) {
      const pts = Array.isArray(pointsMm) ? pointsMm : [];
      bumpOp(Math.max(1, pts.length - 1));
      patchOps.addTracks.push({
        net: String(net),
        layer: Number(layer),
        widthMm: Number(widthMm),
        pointsMm: pts.map((pt) => [Number(pt[0]), Number(pt[1])]),
        ...(lock ? { lock: true } : {}),
      });
    },
    addVia(net, xMm, yMm, holeMm = 0.3, diameterMm = 0.6) {
      bumpOp(1);
      patchOps.addVias.push({
        net: String(net),
        xMm: Number(xMm),
        yMm: Number(yMm),
        holeMm: Number(holeMm),
        diameterMm: Number(diameterMm),
      });
    },
    addPour(net, layer, polygonMm, opts = {}) {
      bumpOp(1);
      patchOps.addPours.push({
        net: String(net),
        layer: Number(layer),
        polygonMm: (Array.isArray(polygonMm) ? polygonMm : []).map((pt) => [Number(pt[0]), Number(pt[1])]),
        ...(opts && typeof opts === 'object' ? opts : {}),
      });
    },
    addRegion(layer, polygonMm, ruleTypes = [6, 7, 8], regionName = '') {
      bumpOp(1);
      patchOps.addRegions.push({
        layer: Number(layer),
        polygonMm: (Array.isArray(polygonMm) ? polygonMm : []).map((pt) => [Number(pt[0]), Number(pt[1])]),
        ruleTypes: Array.isArray(ruleTypes) && ruleTypes.length ? ruleTypes.map(Number) : [6, 7, 8],
        ...(regionName ? { regionName: String(regionName) } : {}),
      });
    },
    moveDesignator(ref, xMm, yMm, rotationDeg) {
      bumpOp(1);
      patchOps.moveDesignators.push({
        ref: String(ref),
        xMm: Number(xMm),
        yMm: Number(yMm),
        ...(rotationDeg !== undefined ? { rotationDeg: Number(rotationDeg) } : {}),
      });
    },
    rebuildCopper() {
      bumpOp(1);
      patchOps.rebuildCopper = true;
    },
    build(label) {
      const out = { source: 'sandbox_script', ...(label ? { label: String(label) } : {}) };
      if (patchOps.moveParts.length) out.moveParts = patchOps.moveParts.slice();
      if (patchOps.addTracks.length) out.addTracks = patchOps.addTracks.slice();
      if (patchOps.deleteTrackIds.length) out.deleteTrackIds = patchOps.deleteTrackIds.slice();
      if (patchOps.addVias.length) out.addVias = patchOps.addVias.slice();
      if (patchOps.deleteViaIds.length) out.deleteViaIds = patchOps.deleteViaIds.slice();
      if (patchOps.addPours.length) out.addPours = patchOps.addPours.slice();
      if (patchOps.addFills.length) out.addFills = patchOps.addFills.slice();
      if (patchOps.addRegions.length) out.addRegions = patchOps.addRegions.slice();
      if (patchOps.moveDesignators.length) out.moveDesignators = patchOps.moveDesignators.slice();
      if (patchOps.rebuildCopper) out.rebuildCopper = true;
      return out;
    },
  });

  function round4(n) {
    return Math.round(n * 10000) / 10000;
  }

  function normDeg(deg) {
    const d = Number(deg);
    if (!Number.isFinite(d)) return 0;
    return ((d % 360) + 360) % 360;
  }

  function exactCosSinDeg(deg) {
    const d = normDeg(deg);
    if (d === 0) return [1, 0];
    if (d === 90) return [0, 1];
    if (d === 180) return [-1, 0];
    if (d === 270) return [0, -1];
    const rad = (d * Math.PI) / 180;
    return [Math.cos(rad), Math.sin(rad)];
  }

  // Exact EasyEDA Pro native M_y relative transform (identical to pose.ts):
  // A_EDA(rot, 1) = R(rot), A_EDA(rot, 2) = R(rot) * M_y where M_y(x, y) = (x, -y).
  // Same-layer delta: R(targetRot - origRot).
  // Cross-layer transition (Top<->Bottom): R(targetRot + origRot) * M_y.
  function computePartRelativeTransform(origLayer, origRotDeg, targetLayer, targetRotDeg) {
    const orig = normDeg(origRotDeg);
    const next = normDeg(targetRotDeg);
    const flipped = (Number(targetLayer) === 2 ? 2 : 1) !== (Number(origLayer) === 2 ? 2 : 1);
    const effRotDeg = flipped ? (next + orig) % 360 : (((next - orig) % 360) + 360) % 360;
    const cs = exactCosSinDeg(effRotDeg);
    return { flipped, effRotDeg, cos: cs[0], sin: cs[1] };
  }

  function transformPartOffset(dx, dy, xf) {
    const ly = xf.flipped ? -dy : dy;
    return [dx * xf.cos - ly * xf.sin, dx * xf.sin + ly * xf.cos];
  }

  function findPartAndPin(ref, pinNumber, callerName) {
    const refKey = String(ref == null ? '' : ref).trim().toUpperCase();
    if (!refKey || !Object.hasOwn(partByRef, refKey)) {
      throw new Error(callerName + ': 未找到器件 ' + String(ref));
    }
    const part = partByRef[refKey];
    const pinStr = String(pinNumber == null ? '' : pinNumber).trim();
    if (!pinStr) {
      throw new Error(callerName + ': 引脚编号不能为空（器件 ' + part.ref + '）');
    }
    let pin = null;
    for (let i = 0; i < part.pins.length; i++) {
      if (String(part.pins[i].number).trim() === pinStr) {
        pin = part.pins[i];
        break;
      }
    }
    if (!pin) {
      const pinUpper = pinStr.toUpperCase();
      for (let i = 0; i < part.pins.length; i++) {
        if (String(part.pins[i].number).trim().toUpperCase() === pinUpper) {
          pin = part.pins[i];
          break;
        }
      }
    }
    if (!pin) {
      const avail = part.pins.slice(0, 12).map((p) => p.number).join(', ');
      throw new Error(
        callerName + ': 器件 ' + part.ref + ' 未找到引脚 "' + pinStr + '"（可用引脚: ' + avail + '）',
      );
    }
    return { part, pin };
  }

  function computePinOffsetRaw(part, pin, rotationDeg, layer) {
    const targetLayer = Number(layer) === 2 ? 2 : 1;
    const origLayer = Number(part.layer) === 2 ? 2 : 1;
    const origRot = part.rotationDeg !== undefined ? part.rotationDeg : part.rotation;
    const xf = computePartRelativeTransform(origLayer, origRot, targetLayer, rotationDeg);
    const rawDx = pin.dxMm !== undefined ? Number(pin.dxMm) : (Number(pin.xMm) - Number(part.xMm));
    const rawDy = pin.dyMm !== undefined ? Number(pin.dyMm) : (Number(pin.yMm) - Number(part.yMm));
    return transformPartOffset(rawDx, rawDy, xf);
  }

  const blockParts = [];
  function placePartInternal(ref, xMm, yMm, rotationDeg, layer) {
    bumpOp(1);
    blockParts.push({
      ref: String(ref),
      xMm: Number(xMm),
      yMm: Number(yMm),
      rotationDeg: Number(rotationDeg),
      layer: Number(layer) === 2 ? 2 : 1,
    });
  }

  const blockBuilder = Object.freeze({
    place(ref, xMm, yMm, rotationDeg = 0, layer = 1) {
      placePartInternal(ref, xMm, yMm, rotationDeg, layer);
    },
    getPinOffset(ref, pinNumber, rotationDeg = 0, layer = 1) {
      const rotNum = Number(rotationDeg);
      if (!Number.isFinite(rotNum)) {
        throw new Error('getPinOffset: rotationDeg 必须为有限数值');
      }
      const targetLayer = Number(layer) === 2 ? 2 : 1;
      const found = findPartAndPin(ref, pinNumber, 'getPinOffset');
      const off = computePinOffsetRaw(found.part, found.pin, rotNum, targetLayer);
      const dxMm = round4(off[0]);
      const dyMm = round4(off[1]);
      const angleDeg = Math.hypot(off[0], off[1]) < 1e-9
        ? 0
        : round4((((Math.atan2(off[1], off[0]) * 180) / Math.PI) % 360 + 360) % 360);
      return { dxMm, dyMm, angleDeg };
    },
    placeByPin(ref, pinNumber, targetPinXMm, targetPinYMm, optsOrRot = 0, layerArg) {
      const tx = Number(targetPinXMm);
      const ty = Number(targetPinYMm);
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
        throw new Error('placeByPin: targetPinXMm / targetPinYMm 必须为有限数值');
      }
      const found = findPartAndPin(ref, pinNumber, 'placeByPin');
      let resolvedLayer = 1;
      let resolvedRot = 0;
      if (optsOrRot !== null && typeof optsOrRot === 'object') {
        resolvedLayer = optsOrRot.layer !== undefined
          ? (Number(optsOrRot.layer) === 2 ? 2 : 1)
          : (layerArg !== undefined ? (Number(layerArg) === 2 ? 2 : 1) : 1);
        if (optsOrRot.rotationDeg !== undefined) {
          const r = Number(optsOrRot.rotationDeg);
          if (!Number.isFinite(r)) {
            throw new Error('placeByPin: rotationDeg 必须为有限数值');
          }
          resolvedRot = normDeg(r);
        } else if (optsOrRot.facingDeg !== undefined) {
          const f = Number(optsOrRot.facingDeg);
          if (!Number.isFinite(f)) {
            throw new Error('placeByPin: facingDeg 必须为有限数值');
          }
          const base = computePinOffsetRaw(found.part, found.pin, 0, resolvedLayer);
          if (Math.hypot(base[0], base[1]) < 1e-6) {
            resolvedRot = normDeg(f);
          } else {
            const basePinAngleDeg = normDeg((Math.atan2(base[1], base[0]) * 180) / Math.PI);
            const rawRot = normDeg(f - basePinAngleDeg);
            const nearestCardinal = (((Math.round(rawRot / 90) * 90) % 360) + 360) % 360;
            let diff = Math.abs(rawRot - nearestCardinal);
            if (diff > 180) diff = 360 - diff;
            resolvedRot = diff <= 1.0 ? nearestCardinal : round4(rawRot);
          }
        } else {
          resolvedRot = 0;
        }
      } else {
        const r = optsOrRot !== undefined ? Number(optsOrRot) : 0;
        if (!Number.isFinite(r)) {
          throw new Error('placeByPin: rotationDeg 必须为有限数值');
        }
        resolvedRot = normDeg(r);
        resolvedLayer = Number(layerArg) === 2 ? 2 : 1;
      }
      const off = computePinOffsetRaw(found.part, found.pin, resolvedRot, resolvedLayer);
      const originX = round4(tx - off[0]);
      const originY = round4(ty - off[1]);
      placePartInternal(found.part.ref, originX, originY, resolvedRot, resolvedLayer);
      return {
        ref: found.part.ref,
        xMm: originX,
        yMm: originY,
        rotationDeg: resolvedRot,
        layer: resolvedLayer,
        pinXMm: round4(tx),
        pinYMm: round4(ty),
      };
    },
    // Reorder already-placed sibling parts in refs across their assigned (xMm, yMm) slots
    // by connected-partner barycenter (prevents RN6-RN8-RN7 inversions!).
    sortRowByConnectivity(refs, opts = {}) {
      if (!Array.isArray(refs) || refs.length < 2) return [];
      const axis = opts && opts.axis === 'y' ? 'y' : 'x';
      const powerGndRe = /^(gnd|agnd|dgnd|pgnd|vss|vcc|vdd|vbus|vin|vbat|3v3|5v|12v)/i;
      const idxByKey = Object.create(null);
      for (let i = 0; i < blockParts.length; i++) {
        idxByKey[String(blockParts[i].ref).trim().toUpperCase()] = i;
      }
      const indices = [];
      for (const r of refs) {
        const k = String(r == null ? '' : r).trim().toUpperCase();
        if (Object.hasOwn(idxByKey, k)) indices.push(idxByKey[k]);
      }
      if (indices.length < 2) return [];
      const slots = indices
        .map((i) => ({ xMm: blockParts[i].xMm, yMm: blockParts[i].yMm }))
        .sort((a, b) => (axis === 'x' ? a.xMm - b.xMm : a.yMm - b.yMm));
      const rowKeySet = new Set(indices.map((i) => String(blockParts[i].ref).trim().toUpperCase()));
      const anchorKeySet = Array.isArray(opts && opts.anchorRefs) && opts.anchorRefs.length > 0
        ? new Set(opts.anchorRefs.map((r) => String(r).trim().toUpperCase()))
        : null;

      // Collect non-row placed part centers keyed by net
      const netCenters = Object.create(null);
      for (let i = 0; i < blockParts.length; i++) {
        const bp = blockParts[i];
        const rk = String(bp.ref).trim().toUpperCase();
        if (rowKeySet.has(rk)) continue;
        if (anchorKeySet && !anchorKeySet.has(rk)) continue;
        const snap = partByRef[rk];
        if (!snap) continue;
        for (let p = 0; p < snap.pins.length; p++) {
          const n = String(snap.pins[p].net || '').trim().toUpperCase();
          if (!n || powerGndRe.test(n)) continue;
          const off = computePinOffsetRaw(snap, snap.pins[p], bp.rotationDeg, bp.layer);
          if (!Object.hasOwn(netCenters, n)) netCenters[n] = [];
          netCenters[n].push([bp.xMm + off[0], bp.yMm + off[1]]);
        }
      }

      const scored = indices.map((idx) => {
        const bp = blockParts[idx];
        const rk = String(bp.ref).trim().toUpperCase();
        const snap = partByRef[rk];
        let sum = 0;
        let cnt = 0;
        if (snap) {
          for (let p = 0; p < snap.pins.length; p++) {
            const n = String(snap.pins[p].net || '').trim().toUpperCase();
            if (!n || !Object.hasOwn(netCenters, n)) continue;
            for (const pt of netCenters[n]) {
              sum += axis === 'x' ? pt[0] : pt[1];
              cnt++;
            }
          }
        }
        const curCoord = axis === 'x' ? bp.xMm : bp.yMm;
        return { idx, ref: bp.ref, bary: cnt > 0 ? sum / cnt : curCoord };
      });
      scored.sort((a, b) => a.bary - b.bary);
      for (let k = 0; k < scored.length; k++) {
        blockParts[scored[k].idx].xMm = slots[k].xMm;
        blockParts[scored[k].idx].yMm = slots[k].yMm;
      }
      return scored.map((s, k) => ({ ref: s.ref, xMm: slots[k].xMm, yMm: slots[k].yMm, bary: round4(s.bary) }));
    },
    // Optimize orientation of already-placed parts (refs or all placed parts) to minimize exact
    // pad-to-partner-pad HPWL & self-crossings (prevents RN15/U60 back-to-back flips!).
    // Set opts.allow90 = true to test all 4 cardinal angles; default tests 0/180 (footprint-preserving).
    optimizeOrientations(refs, opts = {}) {
      const allow90 = Boolean(opts && opts.allow90 === true);
      const powerGndRe = /^(gnd|agnd|dgnd|pgnd|vss|vcc|vdd|vbus|vin|vbat|3v3|5v|12v)/i;
      const targetSet = Array.isArray(refs) && refs.length > 0
        ? new Set(refs.map((r) => String(r).trim().toUpperCase()))
        : null;
      const placedPinsByNet = () => {
        const map = Object.create(null);
        for (let i = 0; i < blockParts.length; i++) {
          const bp = blockParts[i];
          const rk = String(bp.ref).trim().toUpperCase();
          const snap = partByRef[rk];
          if (!snap) continue;
          for (let p = 0; p < snap.pins.length; p++) {
            const n = String(snap.pins[p].net || '').trim().toUpperCase();
            if (!n || powerGndRe.test(n)) continue;
            const off = computePinOffsetRaw(snap, snap.pins[p], bp.rotationDeg, bp.layer);
            if (!Object.hasOwn(map, n)) map[n] = [];
            map[n].push({ rk, x: bp.xMm + off[0], y: bp.yMm + off[1] });
          }
        }
        return map;
      };
      const ccw = (ax, ay, bx, by, cx, cy) => (cy - ay) * (bx - ax) - (by - ay) * (cx - ax);
      const crossCount = (segs) => {
        let c = 0;
        for (let i = 0; i < segs.length; i++) {
          const a = segs[i];
          for (let j = i + 1; j < segs.length; j++) {
            const b = segs[j];
            if (a[4] === b[4]) continue;
            const d1 = ccw(a[0], a[1], a[2], a[3], b[0], b[1]);
            const d2 = ccw(a[0], a[1], a[2], a[3], b[2], b[3]);
            const d3 = ccw(b[0], b[1], b[2], b[3], a[0], a[1]);
            const d4 = ccw(b[0], b[1], b[2], b[3], a[2], a[3]);
            if (((d1 > 1e-5 && d2 < -1e-5) || (d1 < -1e-5 && d2 > 1e-5)) &&
                ((d3 > 1e-5 && d4 < -1e-5) || (d3 < -1e-5 && d4 > 1e-5))) c++;
          }
        }
        return c;
      };
      const humanFacingRe = /^(DS|DISP|LCD|OLED|SEG|LED|SW|KEY|BTN|J|CN|USB|ANT|MIC|SPK|BZ|BT|BAT)\d/i;
      const changed = [];
      for (let i = 0; i < blockParts.length; i++) {
        const bp = blockParts[i];
        const rk = String(bp.ref).trim().toUpperCase();
        if (targetSet && !targetSet.has(rk)) continue;
        if (!targetSet && humanFacingRe.test(rk)) continue;
        const snap = partByRef[rk];
        if (!snap || snap.locked || snap.pins.length < 2) continue;
        const netMap = placedPinsByNet();
        const cands = allow90
          ? [normDeg(bp.rotationDeg), normDeg(bp.rotationDeg + 90), normDeg(bp.rotationDeg + 180), normDeg(bp.rotationDeg + 270)]
          : [normDeg(bp.rotationDeg), normDeg(bp.rotationDeg + 180)];
        let bestRot = normDeg(bp.rotationDeg);
        let bestScore = Infinity;
        for (const r of cands) {
          const segs = [];
          let hpwl = 0;
          for (let p = 0; p < snap.pins.length; p++) {
            const n = String(snap.pins[p].net || '').trim().toUpperCase();
            if (!n || !Object.hasOwn(netMap, n)) continue;
            const others = netMap[n].filter((o) => o.rk !== rk);
            if (others.length === 0 || others.length > 5) continue;
            const off = computePinOffsetRaw(snap, snap.pins[p], r, bp.layer);
            const px = bp.xMm + off[0];
            const py = bp.yMm + off[1];
            let bestO = others[0];
            let bestD = Infinity;
            for (const o of others) {
              const d = Math.hypot(o.x - px, o.y - py);
              if (d < bestD) { bestD = d; bestO = o; }
            }
            hpwl += bestD;
            segs.push([px, py, bestO.x, bestO.y, n]);
          }
          if (segs.length === 0) break;
          const sc = crossCount(segs) * 8.0 + hpwl;
          if (sc + 1e-4 < bestScore) { bestScore = sc; bestRot = r; }
        }
        if (bestRot !== normDeg(bp.rotationDeg)) {
          changed.push({ ref: bp.ref, fromDeg: normDeg(bp.rotationDeg), toDeg: bestRot });
          bp.rotationDeg = bestRot;
        }
      }
      return changed;
    },
    build(meta = {}) {
      return {
        ...(meta && typeof meta === 'object' ? meta : {}),
        parts: blockParts.slice(),
      };
    },
  });

  const logFn = Object.freeze(function(...args) {
    if (logs.length < 40) {
      logs.push(args.map(safeStr).join(' ').slice(0, 300));
    }
  });

  return function runUserFn(userFn) {
    const raw = userFn(pcbApi, geometryApi, params, patchBuilder, blockBuilder, logFn);
    let serialized = 'null';
    if (raw !== undefined) {
      const s = JSON.stringify(raw);
      serialized = typeof s === 'string' ? s : 'null';
    }
    if (serialized.length > maxOutputBytes) {
      throw new Error('沙盒脚本返回数据超出 2 MB 上限');
    }
    return JSON.stringify({ resultJson: serialized, logs });
  };
})
`;

const WORKER_BOOTSTRAP_JS = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

const timeoutMs = Math.max(100, Math.min(5000, workerData.timeoutMs || 1500));
const maxOps = Math.max(10, Math.min(4000, workerData.maxOps || 2000));
const maxOutputBytes = workerData.maxOutputBytes || (2 * 1024 * 1024);

try {
  // Completely empty null-prototype context: ZERO host objects or functions exposed!
  const ctx = vm.createContext(Object.create(null), {
    name: 'pcb-tool-sandbox',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });

  // 1. Construct the entire SDK strictly inside the VM realm from JSON string primitives only.
  const sdkFactory = new vm.Script(workerData.sdkJs, { filename: 'pcb-sandbox-sdk.js' }).runInContext(ctx, { timeout: timeoutMs });
  const runner = sdkFactory(workerData.snapshotJson, workerData.paramsJson, maxOps, maxOutputBytes);

  // 2. Compile user code inside the same isolated VM realm (vm.compileFunction prevents IIFE breakout).
  const userFn = vm.compileFunction(
    '"use strict";\\n' + workerData.scriptSource,
    ['pcb', 'geometry', 'params', 'patchBuilder', 'blockBuilder', 'log'],
    {
      filename: 'pcb-sandbox-tool.js',
      parsingContext: ctx,
    },
  );

  // 3. Execute with strict timeout & receive ONLY a primitive JSON string back across realm boundary.
  const envelopeStr = new vm.Script('__run__(__fn__)', { filename: 'pcb-sandbox-invoke.js' }).runInContext(
    Object.assign(ctx, { __run__: runner, __fn__: userFn }),
    { timeout: timeoutMs },
  );
  // Wait — delete temporary bindings immediately (they were VM-realm functions anyway).
  delete ctx.__run__;
  delete ctx.__fn__;

  const env = JSON.parse(String(envelopeStr));
  const cleanResult = JSON.parse(env.resultJson);
  parentPort.postMessage({ ok: true, result: cleanResult, logs: Array.isArray(env.logs) ? env.logs : [] });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: String(err && err.message ? err.message : err),
    logs: [],
  });
}
`;

export async function executePcbSandboxScript(opts: SandboxRunOptions): Promise<SandboxRunResult> {
  const started = Date.now();
  const audit = staticAuditSandboxScript(opts.scriptSource);
  if (!audit.ok) {
    return {
      ok: false,
      durationMs: Date.now() - started,
      logs: [],
      error: audit.error,
    };
  }

  const timeoutMs = Math.max(100, Math.min(5000, Math.round(opts.timeoutMs ?? 1500)));
  const maxOps = Math.max(10, Math.min(4000, Math.round(opts.maxOps ?? 2000)));
  const snapshotJson = JSON.stringify(buildSandboxPcbSnapshot(opts.scene, opts.lockedRefs));
  const paramsJson = JSON.stringify(opts.params ?? {});

  await acquireWorkerSlot();
  try {
    return await new Promise<SandboxRunResult>((resolve) => {
      let settled = false;
      const worker = new Worker(WORKER_BOOTSTRAP_JS, {
        eval: true,
        workerData: {
          sdkJs: VM_REALM_SDK_JS,
          scriptSource: opts.scriptSource,
          snapshotJson,
          paramsJson,
          timeoutMs,
          maxOps,
          maxOutputBytes: MAX_OUTPUT_JSON_BYTES,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      });

      const finish = (res: SandboxRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        worker.terminate().catch(() => undefined);
        resolve(res);
      };

      const killTimer = setTimeout(() => {
        finish({
          ok: false,
          durationMs: Date.now() - started,
          logs: [],
          error: `沙盒脚本执行超时（>${timeoutMs} ms），已强制终止隔离线程`,
        });
      }, timeoutMs + 250);

      worker.on('message', (msg: { ok?: boolean; result?: unknown; error?: string; logs?: string[] }) => {
        const logs = Array.isArray(msg?.logs) ? msg.logs : [];
        if (!msg?.ok) {
          finish({
            ok: false,
            durationMs: Date.now() - started,
            logs,
            error: msg?.error ?? '沙盒脚本执行失败',
          });
          return;
        }

        const raw = msg.result;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          finish({
            ok: true,
            durationMs: Date.now() - started,
            logs,
            resultKind: 'analyze',
            analysis: raw,
          });
          return;
        }

        const obj = raw as Record<string, unknown>;
        if (obj.kind === 'block' || (obj.block && typeof obj.block === 'object')) {
          const blockDraft = (obj.block && typeof obj.block === 'object' ? obj.block : obj) as Record<string, unknown>;
          if (Array.isArray(blockDraft.parts) && blockDraft.parts.length > maxOps) {
            finish({
              ok: false,
              durationMs: Date.now() - started,
              logs,
              error: `沙盒脚本返回的器件数量 ${blockDraft.parts.length} 超出配额 maxOps=${maxOps}`,
            });
            return;
          }
          finish({
            ok: true,
            durationMs: Date.now() - started,
            logs,
            resultKind: 'block',
            blockDraft,
          });
          return;
        }
        if (obj.kind === 'patch' || (obj.patch && typeof obj.patch === 'object')) {
          const patchObj = (obj.patch && typeof obj.patch === 'object' ? obj.patch : obj) as PcbPatch;
          const opSummary = countPatchOperations(patchObj);
          if (opSummary.totalOps > maxOps) {
            finish({
              ok: false,
              durationMs: Date.now() - started,
              logs,
              error: `沙盒脚本返回的 PcbPatch 操作数 ${opSummary.totalOps} 超出配额 maxOps=${maxOps}`,
            });
            return;
          }
          finish({
            ok: true,
            durationMs: Date.now() - started,
            logs,
            resultKind: 'patch',
            patchDraft: { ...patchObj, source: 'sandbox_script' },
          });
          return;
        }
        if (Array.isArray(obj.parts) && !Array.isArray(obj.moveParts)) {
          if (obj.parts.length > maxOps) {
            finish({
              ok: false,
              durationMs: Date.now() - started,
              logs,
              error: `沙盒脚本返回的器件数量 ${obj.parts.length} 超出配额 maxOps=${maxOps}`,
            });
            return;
          }
          finish({
            ok: true,
            durationMs: Date.now() - started,
            logs,
            resultKind: 'block',
            blockDraft: obj,
          });
          return;
        }
        if (
          Array.isArray(obj.moveParts) ||
          Array.isArray(obj.addTracks) ||
          Array.isArray(obj.addVias) ||
          Array.isArray(obj.addPours) ||
          Array.isArray(obj.addFills) ||
          Array.isArray(obj.deleteTrackIds) ||
          Array.isArray(obj.deleteViaIds) ||
          Array.isArray(obj.moveDesignators)
        ) {
          const patchDraft: PcbPatch = { ...(obj as PcbPatch), source: 'sandbox_script' };
          const opSummary = countPatchOperations(patchDraft);
          if (opSummary.totalOps > maxOps) {
            finish({
              ok: false,
              durationMs: Date.now() - started,
              logs,
              error: `沙盒脚本返回的 PcbPatch 操作数 ${opSummary.totalOps} 超出配额 maxOps=${maxOps}`,
            });
            return;
          }
          finish({
            ok: true,
            durationMs: Date.now() - started,
            logs,
            resultKind: 'patch',
            patchDraft,
          });
          return;
        }
        finish({
          ok: true,
          durationMs: Date.now() - started,
          logs,
          resultKind: 'analyze',
          analysis: obj,
        });
      });

      worker.on('error', (err) => {
        finish({
          ok: false,
          durationMs: Date.now() - started,
          logs: [],
          error: `沙盒隔离线程异常：${String(err?.message ?? err)}`,
        });
      });

      worker.on('exit', (code) => {
        if (!settled) {
          finish({
            ok: false,
            durationMs: Date.now() - started,
            logs: [],
            error: `沙盒隔离线程异常退出 (code=${code})`,
          });
        }
      });
    });
  } finally {
    releaseWorkerSlot();
  }
}
