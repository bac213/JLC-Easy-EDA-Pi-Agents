/**
 * 3-Tier JLC Ecosystem DFM Service for `@eda-pi/agent-daemon`
 *
 * - L1 (Native Official Probe): Read-only probe of EasyEDA Pro `eda.pcb_Dfm.getDfmAvailability()`
 *   & `checkDfm()` when running against a live canvas (gracefully degrades on public builds).
 * - L2 (Headless Official Core + Calibrated JLC-DFM Rules): Pure deterministic evaluation on
 *   captured `Scene` snapshots covering all 18 official JLCPCB PCB DFM checks, 7 official SMT
 *   DFM checks, optional same-net pad spacing check, and 4 local `jlc-dfm` calibrated supplemental
 *   checks (`jlc_via_in_pad`, `jlc_acute_angle_and_stub`, `jlc_copper_to_edge`,
 *   `jlc_assembly_and_ipc2152`), with coordinate-to-component/net mapping, cost triggers, and
 *   grouped repair tickets (`live_micro` vs `sandbox_repack`).
 * - L3 (Optional External Ecosystem Launcher): Auto-detects local **JLC-DFM** (`dfmapp.exe`) and
 *   **DownStream CAM350 / DFMStream** (`cam350*.exe` / `dfmstream*.exe`), exports a fresh Gerber
 *   archive, safely unzips + generates a CAM350 `autoimport.scr` macro when targeting CAM350, and
 *   launches detached without failing the DFM check when an external app is not installed.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { readPcbBrief, readPcbConstraints } from './briefStore.js';
import {
  buildHeadlessJlcOrderDfmScript,
  evaluateJlcOrderDfmOnScene,
  type CheckResult,
  type DfmScope,
  type DfmSeverity,
  type JlcOrderDfmEvaluation,
  type LiveDfmCanvasMetadata,
  type SmtStandard,
  type ViolationCoord,
} from './jlcOrderDfmCore.js';
import type { PcbPatchCli, PcbPatchLock, PcbPatchService } from './pcbPatchService.js';
import type { Scene, SceneTrack, SceneVia } from './scene.js';

// ============================================================================
// 1. Public Interfaces (exported for clean import in server.ts and tests)
// ============================================================================

export type PcbDfmSeverity = DfmSeverity;
export type PcbDfmRepairHint = 'live_micro' | 'sandbox_repack';
export type ExternalDfmTarget = 'none' | 'jlc' | 'cam350';

export interface PcbDfmCheckOptions {
  workspaceDir?: string;
  session?: string;
  sceneOverride?: Scene;
  /** Evaluation scope: 'electrical' (defers silkscreen), 'silkscreen' (silkscreen-only JLC-DFM), or 'all' (default). */
  scope?: DfmScope;
  /** Substrate material name or alias ('FR4' | 'HDI' | 'HIGH_FREQ' | 'ALUMINUM' | 'COPPER' or Chinese names). */
  material?: string;
  board_thickness_mm?: number;
  outer_copper_oz?: number;
  inner_copper_oz?: number;
  layer_count_override?: number;
  /** Run 7 official SMT DFM checks (default true). */
  include_smt?: boolean;
  smt_standard?: SmtStandard;
  /** Optional same-net coplanar pad edge-to-edge threshold in mm (> 0 enables check). */
  check_same_net_pad_spacing_mm?: number;
  /** Allow via-in-pad on 2L/4L boards (downgrades to info + surcharge trigger; 6L+ auto-info). */
  allow_via_in_pad?: boolean;
  /** Skip L1 native `eda.pcb_Dfm` probe even on live sessions. */
  skip_native_dfm_probe?: boolean;
  /** Optional L3 external desktop launcher: 'none' (default), 'jlc', or 'cam350'. */
  open_in_external_dfm?: ExternalDfmTarget;
  /** Optional explicit path to JLC-DFM (`dfmapp.exe` or install dir) or CAM350 (`cam350.exe` or dir). */
  external_dfm_path?: string;
  /** Optional explicit JLC-DFM `dfm_rule_config.json` path override. */
  jlc_dfm_rule_path?: string;
  /** Optional pre-loaded brief override (otherwise read from `workspaceDir`). */
  briefOverride?: PcbBrief | null;
  /** Optional pre-loaded constraints override (otherwise read from `workspaceDir`). */
  constraintsOverride?: PcbConstraints | null;
  /** Optional IPC-2152 temperature rise budget in °C (default 10). */
  ambient_temp_rise_c?: number;
  /** Optional explicit list of board-edge connector refs permitted to overhang board outline. */
  edge_connector_refs?: string[];
  /** Optional explicit Gerber `.zip` path (useful in tests or when Gerber was already exported). */
  gerber_zip_path_override?: string;
}

export interface PcbDfmFinding {
  id: string;
  tier: 'L1_native' | 'L2_jlc_order_pcb' | 'L2_jlc_order_smt' | 'L2_same_net_pad' | 'L2_jlc_dfm_supplemental';
  code: string;
  item: string;
  severity: PcbDfmSeverity;
  repair_hint: PcbDfmRepairHint;
  message: string;
  actual_value?: string;
  standard_value?: string;
  x_mm?: number;
  y_mm?: number;
  primitive_id?: string;
  primitive_type?: string;
  nearest_ref?: string;
  net?: string;
  refs: string[];
  nets: string[];
}

export interface PcbDfmCostTrigger {
  code: string;
  label: string;
  detail: string;
  estimated_tier: 'free_promo' | 'standard' | 'surcharge';
}

export interface PcbDfmRepairTicket {
  id: string;
  repair_hint: PcbDfmRepairHint;
  code: string;
  item: string;
  blocker_count: number;
  warn_count: number;
  info_count: number;
  refs: string[];
  nets: string[];
  sample_coords_mm: Array<{ x_mm: number; y_mm: number; nearest_ref?: string; net?: string }>;
  action_summary: string;
}

export interface NativeDfmStatus {
  available: boolean;
  buildType?: string;
  reason: string;
  checked?: boolean;
  issueCount?: number;
}

export interface ExternalDfmAppDetection {
  jlc_dfm: {
    installed: boolean;
    executable_path?: string;
    install_dir?: string;
    rule_config_path?: string;
  };
  cam350: {
    installed: boolean;
    executable_path?: string;
    install_dir?: string;
    product_name?: 'CAM350' | 'DFMStream';
  };
}

export interface ExternalDfmLaunchResult {
  launched: boolean;
  app: 'jlc' | 'cam350';
  executable_path?: string;
  gerber_path?: string;
  gerber_dir?: string;
  macro_path?: string;
  note: string;
}

export interface PcbDfmReport {
  ok: boolean;
  verdict: 'pass' | 'fail';
  scope: DfmScope;
  silkscreen_deferred?: boolean;
  generated_at: string;
  material: string;
  layer_count: number;
  board_size_mm: { width: number; height: number };
  board_thickness_mm: number;
  outer_copper_oz: number;
  inner_copper_oz: number;
  smt_standard?: SmtStandard;
  native_dfm_status: NativeDfmStatus;
  rule_calibration: {
    source: 'installed_jlc_dfm' | 'embedded_snapshot';
    config_path?: string;
  };
  counts: {
    blocker: number;
    warn: number;
    info: number;
    total: number;
  };
  recommended_repair_scope: 'none' | 'live_micro' | 'sandbox_repack' | 'mixed';
  cost_triggers: PcbDfmCostTrigger[];
  pcb_checks: CheckResult[];
  smt_checks: CheckResult[];
  same_net_pad_check?: CheckResult;
  supplemental_checks: CheckResult[];
  findings: PcbDfmFinding[];
  repair_tickets: PcbDfmRepairTicket[];
  external_dfm_apps: ExternalDfmAppDetection;
  external_launch?: ExternalDfmLaunchResult;
}

export interface PcbDfmServiceDeps {
  patchService: Pick<PcbPatchService, 'captureLiveScene' | 'runCliScript'> & {
    runNativeOp?: PcbPatchService['runNativeOp'];
    exportArtifact?: (args: {
      exportKind: 'gerber' | 'bom' | 'pick_place' | 'step' | 'pdf' | 'netlist';
      workspaceDir?: string;
      session?: string;
      outputDir?: string;
      fileName?: string;
    }) => Promise<Record<string, unknown>>;
  };
  cli?: PcbPatchCli;
  lock?: PcbPatchLock;
  defaultWorkspaceDir?: string;
}

// ============================================================================
// 2. External Ecosystem App Detection & CAM350 AutoImport Macro + Safe Unzip
// ============================================================================

const SAFE_DIR_SLUG_RE = /[^A-Za-z0-9._-]+/g;

function resolveExecutableCandidate(
  rawPath: string | undefined,
  exeMatchers: RegExp[],
): { exePath: string; dir: string } | null {
  if (!rawPath?.trim()) return null;
  const resolved = path.resolve(rawPath.trim());
  try {
    if (!fs.existsSync(resolved)) return null;
    const st = fs.statSync(resolved);
    if (st.isFile()) {
      const base = path.basename(resolved);
      if (exeMatchers.some((re) => re.test(base))) {
        return { exePath: resolved, dir: path.dirname(resolved) };
      }
      return null;
    }
    if (st.isDirectory()) {
      return findExecutableRecursive(resolved, exeMatchers, 3);
    }
  } catch {
    return null;
  }
  return null;
}

function findExecutableRecursive(
  dir: string,
  exeMatchers: RegExp[],
  maxDepth: number,
  depth = 0,
): { exePath: string; dir: string } | null {
  if (depth > maxDepth) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // Check files at current level in matcher priority order first
  for (const re of exeMatchers) {
    for (const ent of entries) {
      if (ent.isFile() && re.test(ent.name)) {
        return { exePath: path.join(dir, ent.name), dir };
      }
    }
  }
  if (depth >= maxDepth) return null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const lower = ent.name.toLowerCase();
    if (lower === 'node_modules' || lower === '.git' || lower === 'log' || lower === 'logs') continue;
    const found = findExecutableRecursive(path.join(dir, ent.name), exeMatchers, maxDepth, depth + 1);
    if (found) return found;
  }
  return null;
}

export function detectExternalDfmApps(opts?: {
  externalDfmPath?: string;
  env?: NodeJS.ProcessEnv;
}): ExternalDfmAppDetection {
  const customEnvProvided = opts?.env !== undefined;
  const env = opts?.env ?? process.env;
  const localAppData = env.LOCALAPPDATA?.trim() || '';
  const homeDir = !customEnvProvided ? os.homedir() : '';

  // 1. Detect JLC-DFM (`dfmapp.exe`)
  const jlcMatchers = [/^dfmapp\.exe$/i];
  const jlcCandidates: Array<string | undefined> = [
    opts?.externalDfmPath,
    env.JLC_DFM_PATH,
    localAppData ? path.join(localAppData, 'Programs', 'SZJLC', 'jlc-dfm', 'dfmapp.exe') : undefined,
    ...(customEnvProvided
      ? []
      : [
          homeDir ? path.join(homeDir, 'AppData', 'Local', 'Programs', 'SZJLC', 'jlc-dfm', 'dfmapp.exe') : undefined,
          'C:\\Program Files\\SZJLC\\jlc-dfm\\dfmapp.exe',
          'C:\\Program Files (x86)\\SZJLC\\jlc-dfm\\dfmapp.exe',
        ]),
  ];
  let jlcFound: { exePath: string; dir: string } | null = null;
  for (const c of jlcCandidates) {
    jlcFound = resolveExecutableCandidate(c, jlcMatchers);
    if (jlcFound) break;
  }
  let ruleConfigPath: string | undefined;
  if (jlcFound) {
    const rc = path.join(jlcFound.dir, 'rule', 'dfm_rule_config.json');
    if (fs.existsSync(rc)) ruleConfigPath = rc;
  }

  // 2. Detect DownStream CAM350 / DFMStream (`cam350*.exe`, `dfmstream*.exe`)
  const camMatchers = [/^cam350.*\.exe$/i, /^dfmstream.*\.exe$/i];
  const camCandidates: Array<string | undefined> = [
    opts?.externalDfmPath,
    env.CAM350_PATH,
    'C:\\DownStreamTech',
    'C:\\Program Files\\DownStreamTech',
    'C:\\Program Files (x86)\\DownStreamTech',
    'D:\\DownStreamTech',
  ];
  let camFound: { exePath: string; dir: string } | null = null;
  for (const c of camCandidates) {
    camFound = resolveExecutableCandidate(c, camMatchers);
    if (camFound) break;
  }
  const camProductName: 'CAM350' | 'DFMStream' | undefined = camFound
    ? /dfmstream/i.test(path.basename(camFound.exePath))
      ? 'DFMStream'
      : 'CAM350'
    : undefined;

  return {
    jlc_dfm: {
      installed: Boolean(jlcFound),
      ...(jlcFound ? { executable_path: jlcFound.exePath, install_dir: jlcFound.dir } : {}),
      ...(ruleConfigPath ? { rule_config_path: ruleConfigPath } : {}),
    },
    cam350: {
      installed: Boolean(camFound),
      ...(camFound ? { executable_path: camFound.exePath, install_dir: camFound.dir, product_name: camProductName } : {}),
    },
  };
}

/**
 * Generates a valid DownStream CAM350 / DFMStream AutoImport macro (`.scr`) pointing
 * `autoimport_dir@` to the unzipped Gerber directory, optionally persisting it to `macroPath`.
 */
export function generateCam350AutoImportMacro(
  gerberDir: string,
  macroPath?: string,
): { macroContent: string; macroPath?: string } {
  const normalizedDir = path.resolve(gerberDir);
  const lines = [
    '# DownStream CAM350 / DFMStream AutoImport Macro (generated by @eda-pi/agent-daemon)',
    'set_units@ 1',
    `autoimport_dir@ "${normalizedDir}"`,
    'autoimport_process@',
    'view_all@',
    'back@',
    '',
  ];
  const macroContent = lines.join('\r\n');
  let writtenPath: string | undefined;
  if (macroPath?.trim()) {
    const resolvedMacro = path.resolve(macroPath.trim());
    fs.mkdirSync(path.dirname(resolvedMacro), { recursive: true });
    fs.writeFileSync(resolvedMacro, macroContent, 'utf8');
    writtenPath = resolvedMacro;
  }
  return {
    macroContent,
    ...(writtenPath ? { macroPath: writtenPath } : {}),
  };
}

/**
 * Pure Node.js fallback ZIP extractor (supports Stored method 0 & Deflate method 8)
 * with strict Zip-Slip path containment checks so Gerber extraction never crashes
 * even if `7z` and PowerShell `Expand-Archive` are unavailable.
 */
function unzipArchivePureNode(zipPath: string, destDir: string): number {
  const buf = fs.readFileSync(zipPath);
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 ZIP 归档（未找到 EOCD 目录尾标识）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  let extracted = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      break;
    }
    const compression = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    const cleanRel = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.endsWith('/')) continue;
    const outPath = path.resolve(absDest, cleanRel);
    const rel = path.relative(absDest, outPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      continue; // Skip any Zip-Slip entry safely
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (compression === 0) {
      data = slice;
    } else if (compression === 8) {
      data = zlib.inflateRawSync(slice);
    } else {
      continue;
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
    extracted++;
  }
  return extracted;
}

function safeUnzipGerberArchive(
  zipPath: string,
  destDir: string,
  apps: ExternalDfmAppDetection,
): { ok: boolean; method: string; error?: string } {
  fs.mkdirSync(destDir, { recursive: true });

  // 1. Try 7z (bundled with JLC-DFM or on PATH)
  const sevenZCandidates: string[] = [];
  if (apps.jlc_dfm.install_dir) {
    const bundled7z = path.join(apps.jlc_dfm.install_dir, '7z', '7z.exe');
    if (fs.existsSync(bundled7z)) sevenZCandidates.push(bundled7z);
  }
  sevenZCandidates.push('7z');

  for (const exe of sevenZCandidates) {
    try {
      const res = spawnSync(exe, ['x', '-y', `-o${destDir}`, zipPath], {
        stdio: 'ignore',
        timeout: 15_000,
        windowsHide: true,
      });
      if (res.status === 0) {
        return { ok: true, method: exe === '7z' ? '7z_path' : '7z_jlc_bundled' };
      }
    } catch {
      /* fallback next */
    }
  }

  // 2. Try PowerShell Expand-Archive on Windows
  if (process.platform === 'win32') {
    try {
      const escZip = zipPath.replace(/'/g, "''");
      const escDest = destDir.replace(/'/g, "''");
      const res = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${escZip}' -DestinationPath '${escDest}' -Force`,
        ],
        { stdio: 'ignore', timeout: 20_000, windowsHide: true },
      );
      if (res.status === 0) {
        return { ok: true, method: 'powershell_expand_archive' };
      }
    } catch {
      /* fallback next */
    }
  }

  // 3. Built-in pure Node.js ZIP extractor (zero external binary dependency)
  try {
    unzipArchivePureNode(zipPath, destDir);
    return { ok: true, method: 'node_builtin_zip' };
  } catch (err) {
    return {
      ok: false,
      method: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// 3. Coordinate -> Nearest Component / Net Mapping, Cost Triggers & Repair Tickets
// ============================================================================

const NM_PER_MM = 1_000_000;

function findNearestContextOnScene(
  scene: Scene,
  xMm?: number,
  yMm?: number,
  existingRef?: string,
  existingNet?: string,
): { nearestRef?: string; net?: string } {
  let nearestRef = existingRef?.trim() || undefined;
  let net = existingNet?.trim() || undefined;
  if (nearestRef && net) return { nearestRef, net };
  if (typeof xMm !== 'number' || typeof yMm !== 'number' || !Number.isFinite(xMm) || !Number.isFinite(yMm)) {
    return { nearestRef, net };
  }

  const xNm = xMm * NM_PER_MM;
  const yNm = yMm * NM_PER_MM;

  if (!nearestRef || !net) {
    let bestPinDist = Infinity;
    let bestPinRef: string | undefined;
    let bestPinNet: string | undefined;
    for (const part of scene.parts) {
      for (const pin of part.pins) {
        const d = Math.hypot(pin.xNm - xNm, pin.yNm - yNm);
        if (d < bestPinDist) {
          bestPinDist = d;
          bestPinRef = part.ref;
          bestPinNet = pin.net || undefined;
        }
      }
      const dBody = Math.hypot(part.xNm - xNm, part.yNm - yNm);
      if (dBody < bestPinDist) {
        bestPinDist = dBody;
        bestPinRef = part.ref;
      }
    }
    // Snap to nearest component within 12 mm
    if (!nearestRef && bestPinRef && bestPinDist <= 12_000_000) {
      nearestRef = bestPinRef;
    }
    if (!net && bestPinNet && bestPinDist <= 3_000_000) {
      net = bestPinNet;
    }
  }

  if (!net) {
    let bestCopperDist = Infinity;
    let bestCopperNet: string | undefined;
    const rawTracks: SceneTrack[] = Array.isArray(scene.tracks) ? scene.tracks : [];
    for (const t of rawTracks) {
      if (!t.net) continue;
      const mx = (t.a.xNm + t.b.xNm) / 2;
      const my = (t.a.yNm + t.b.yNm) / 2;
      const d = Math.min(
        Math.hypot(t.a.xNm - xNm, t.a.yNm - yNm),
        Math.hypot(t.b.xNm - xNm, t.b.yNm - yNm),
        Math.hypot(mx - xNm, my - yNm),
      );
      if (d < bestCopperDist) {
        bestCopperDist = d;
        bestCopperNet = t.net;
      }
    }
    const rawVias: SceneVia[] = Array.isArray((scene as { vias?: SceneVia[] }).vias)
      ? ((scene as { vias?: SceneVia[] }).vias as SceneVia[])
      : [];
    for (const v of rawVias) {
      if (!v.net) continue;
      const d = Math.hypot(v.xNm - xNm, v.yNm - yNm);
      if (d < bestCopperDist) {
        bestCopperDist = d;
        bestCopperNet = v.net;
      }
    }
    if (bestCopperNet && bestCopperDist <= 3_000_000) {
      net = bestCopperNet;
    }
  }

  return { nearestRef, net };
}

const SANDBOX_REPACK_CODES = new Set<string>([
  'jlc_pcb_board_size',
  'jlc_smt_soldering_sides',
  'jlc_smt_board_size',
  'jlc_smt_min_package',
  'jlc_smt_ic_pin_pitch',
  'jlc_smt_bga_pitch',
  'jlc_body_collision',
  'jlc_assembly_clearance',
  'jlc_assembly_single_top',
  'jlc_pad_to_edge',
  'jlc_assembly_and_ipc2152',
]);

function classifyRepairHint(code: string, violation?: ViolationCoord): PcbDfmRepairHint {
  const effectiveCode = violation?.ruleCode || code;
  if (effectiveCode === 'jlc_ipc2152_neck_width') return 'live_micro';
  if (SANDBOX_REPACK_CODES.has(effectiveCode)) return 'sandbox_repack';
  if (violation?.type === 'component' || violation?.type === 'board') return 'sandbox_repack';
  return 'live_micro';
}

function defaultActionSummaryForTicket(code: string, hint: PcbDfmRepairHint, item: string): string {
  switch (code) {
    case 'jlc_via_in_pad':
      return '通过 live_micro 将盘中孔移出贴片焊盘（扇出短线引出），或将叠层升级至 6 层享受嘉立创免费树脂塞孔 VIPPO。';
    case 'jlc_via_to_pad_clearance':
      return '通过 live_micro 微移过孔坐标或微调过孔外径，保证异网过孔边到焊盘边间距满足 JLC-DFM 安全值。';
    case 'jlc_via_to_drill_clearance':
      return '通过 live_micro 调 via.nudge_off_pad 将紧贴槽孔/通孔/安装孔的过孔推离至孔壁净距 ≥ 0.50mm（若同网如 GND 旁边已有通孔外壳焊盘如 J1.14，优先直接连到通孔外壳而删去多余过孔）。';
    case 'smd_between_pads_trace':
      return '通过 live_micro 调 route.ripup_nets 拆掉穿越两脚贴片焊盘之间的盘中线，重跑 route.rust_3d（已内置两脚贴片肚底硬禁区）或换层绕行器件外侧。';
    case 'jlc_acute_angle':
      return '通过 live_micro 将 <85°/<45° 锐角走线拐点重绘为 135° 钝角倒角，消除蚀刻酸陷阱。';
    case 'jlc_track_stub':
      return '通过 live_micro 删除悬空裸线头或补全至目标焊盘/过孔/铜皮的完整连接。';
    case 'jlc_line_to_edge':
    case 'jlc_via_to_edge':
      return '通过 live_micro 将贴近板边/内槽的走线或过孔向板内回缩至少 0.25-0.35mm。';
    case 'jlc_pad_to_edge':
      return '通过 sandbox_repack 将压边器件向板内微移，确保所有铜焊盘距板边/内槽 ≥ 0.20mm（连接器外壳可探出板边）。';
    case 'jlc_body_collision':
      return '通过 sandbox_repack 局部合法化/微移碰撞器件，恢复同面器件体间距 ≥ 0.15-0.20mm。';
    case 'jlc_assembly_clearance':
      return '通过 sandbox_repack 移出侵入 pcb-constraints.yaml 装配留空区的邻近器件。';
    case 'jlc_assembly_single_top':
      return '通过 sandbox_repack 将背面器件翻回顶层 (Top)，满足单面贴片装配约束。';
    case 'jlc_ipc2152_neck_width':
      return '通过 live_micro 加宽电源/大电流网络的颈缩走线段，满足 IPC-2152 载流及 net_rules 宽度要求。';
    case 'jlc_pcb_min_trace_width':
    case 'jlc_pcb_min_trace_spacing':
    case 'jlc_pcb_pad_to_line_spacing':
    case 'jlc_same_net_pad_spacing':
      return '通过 live_micro 调整违规走线线宽/局部推挤绕行，恢复线宽与线/焊盘安全间距。';
    case 'jlc_pcb_hole_diameter':
    case 'jlc_pcb_via_pad_outer':
      return '通过 live_micro 批量修改超限过孔的钻孔/外径尺寸（如统一改为 0.30/0.60mm 经济工艺规格）。';
    case 'jlc_pcb_silkscreen':
    case 'jlc_silk_line_width':
    case 'jlc_silk_to_hole':
    case 'jlc_silk_readability':
    case 'silk_text_overlap':
    case 'silk_bottom_mirror':
    case 'silk_out_of_board':
    case 'comp_body_has_ss':
      return '通过 silk.annotate / silk.auto_designators 调整丝印字高/笔画线宽（≥0.80/0.15mm）、消除压盘/压孔/字撞字、修正底层镜像与板框越界。';
    default:
      return hint === 'sandbox_repack'
        ? `建议通过 sandbox_repack 调整布局/封装/板框以修复「${item}」。`
        : `建议通过 live_micro 在画布局部精修以修复「${item}」。`;
  }
}

function computeCostTriggers(
  evalRes: JlcOrderDfmEvaluation,
  scene: Scene,
  opts: PcbDfmCheckOptions,
): PcbDfmCostTrigger[] {
  const triggers: PcbDfmCostTrigger[] = [];
  const { width, height } = evalRes.boardSizeMm;
  const maxDim = Math.max(width, height);
  const minDim = Math.min(width, height);

  if (evalRes.material !== 'FR4') {
    triggers.push({
      code: 'non_fr4_material',
      label: `特种板材 (${evalRes.material})`,
      detail: `当前选用 ${evalRes.material}，属于特种基材，不享受 FR4 特价打样且工艺窗口更严。`,
      estimated_tier: 'surcharge',
    });
  }

  if (maxDim <= 100 && minDim <= 100 && evalRes.material === 'FR4' && evalRes.layerCount <= 6) {
    triggers.push({
      code: 'jlc_100x100_promo_eligible',
      label: '满足嘉立创 10×10cm 免费/特价打样尺寸',
      detail: `板框 ${width.toFixed(1)}×${height.toFixed(1)}mm ≤ 100×100mm（FR4 ${evalRes.layerCount}层）。`,
      estimated_tier: 'free_promo',
    });
  } else if (maxDim > 100) {
    triggers.push({
      code: 'board_over_100x100mm',
      label: '板框超过 100×100mm 特价区',
      detail: `当前尺寸 ${width.toFixed(1)}×${height.toFixed(1)}mm 超过 100×100mm，将按面积计费。`,
      estimated_tier: 'standard',
    });
  }

  if (evalRes.outerCopperOz > 1) {
    triggers.push({
      code: 'outer_copper_over_1oz',
      label: `外层厚铜 (${evalRes.outerCopperOz}oz)`,
      detail: `外层铜厚 ${evalRes.outerCopperOz}oz > 1oz 常规档，会触发厚铜加价并增大最小线宽/线距要求。`,
      estimated_tier: 'surcharge',
    });
  }

  // Fine trace (< 5mil = 0.127mm)
  const rawTracks: SceneTrack[] = Array.isArray(scene.tracks) ? scene.tracks : [];
  const minTrackW = rawTracks.reduce((m, t) => Math.min(m, t.widthNm / NM_PER_MM), Infinity);
  if (minTrackW < 0.125) {
    triggers.push({
      code: 'fine_trace_under_5mil',
      label: '细线宽工艺 (<5mil / 0.127mm)',
      detail: `最细走线 ${minTrackW.toFixed(3)}mm < 0.127mm（5mil），2L 常规特价通常建议 ≥5mil，4L+ 支持 3.5mil 工艺。`,
      estimated_tier: evalRes.layerCount <= 2 ? 'surcharge' : 'standard',
    });
  }

  // Small via hole (< 0.30mm on 2L, < 0.20mm on 4L+)
  const rawVias: SceneVia[] = Array.isArray((scene as { vias?: SceneVia[] }).vias)
    ? ((scene as { vias?: SceneVia[] }).vias as SceneVia[])
    : [];
  const minViaHole = rawVias.reduce((m, v) => Math.min(m, v.holeNm / NM_PER_MM), Infinity);
  if (evalRes.layerCount <= 2 && minViaHole < 0.295) {
    triggers.push({
      code: 'small_via_2l_under_0_3mm',
      label: '双面板小过孔 (<0.30mm)',
      detail: `双面板最小过孔内径 ${minViaHole.toFixed(3)}mm < 0.30mm，嘉立创双面板 <0.3mm 过孔可能触发小孔加价。`,
      estimated_tier: 'surcharge',
    });
  } else if (evalRes.layerCount >= 4 && minViaHole < 0.195) {
    triggers.push({
      code: 'micro_via_under_0_2mm',
      label: '多层板微过孔 (<0.20mm)',
      detail: `最小过孔内径 ${minViaHole.toFixed(3)}mm < 0.20mm，可能触发小孔/沉金工艺加价。`,
      estimated_tier: 'surcharge',
    });
  }

  // VIPPO (via-in-pad) policy
  const vipCheck = evalRes.supplementalResults.find((r) => r.code === 'jlc_via_in_pad');
  const hasVip = (vipCheck?.violations ?? []).some((v) => v.ruleCode === 'jlc_via_in_pad');
  if (hasVip) {
    if (evalRes.layerCount >= 6) {
      triggers.push({
        code: 'layer_count_6plus_free_vippo',
        label: '6层及以上免费盘中孔 (树脂塞孔+电镀填平)',
        detail: `检出盘中孔，当前 ${evalRes.layerCount} 层板享受嘉立创 6L+ 免费 VIPPO 树脂塞孔工艺。`,
        estimated_tier: 'free_promo',
      });
    } else if (opts.allow_via_in_pad) {
      triggers.push({
        code: 'vippo_resin_plug_surcharge_2l_4l',
        label: `${evalRes.layerCount}层板盘中孔树脂塞孔加价`,
        detail: `已启用 allow_via_in_pad，${evalRes.layerCount} 层板树脂塞孔+电镀盖帽会产生额外工程费（建议升 6 层或移出过孔）。`,
        estimated_tier: 'surcharge',
      });
    }
  }

  // Dual-sided SMT
  const smtSides = evalRes.smtResult?.results.find((r) => r.code === 'jlc_smt_soldering_sides');
  if (smtSides && smtSides.actualValue.includes('双面')) {
    triggers.push({
      code: 'dual_sided_smt_standard_tier',
      label: '双面贴片 (需 SMT 标准型)',
      detail: '板面正反两面均有贴片器件，需走嘉立创 SMT 标准型（两面钢网与贴片工程费）。',
      estimated_tier: 'surcharge',
    });
  }

  return triggers;
}

function buildUnifiedFindingsAndTickets(
  scene: Scene,
  evalRes: JlcOrderDfmEvaluation,
  nativeFindings: PcbDfmFinding[],
): {
  findings: PcbDfmFinding[];
  tickets: PcbDfmRepairTicket[];
  counts: { blocker: number; warn: number; info: number; total: number };
  recommendedScope: 'none' | 'live_micro' | 'sandbox_repack' | 'mixed';
} {
  const findings: PcbDfmFinding[] = [];
  let seq = 0;
  const nextId = () => `DFM-${String(++seq).padStart(3, '0')}`;

  // Include L1 native findings first (re-numbered cleanly)
  for (const nf of nativeFindings) {
    const ctx = findNearestContextOnScene(scene, nf.x_mm, nf.y_mm, nf.nearest_ref, nf.net);
    const refs = [...new Set([...nf.refs, ...(ctx.nearestRef ? [ctx.nearestRef] : [])])];
    const nets = [...new Set([...nf.nets, ...(ctx.net ? [ctx.net] : [])])];
    findings.push({
      ...nf,
      id: nextId(),
      nearest_ref: ctx.nearestRef,
      net: ctx.net,
      refs,
      nets,
    });
  }

  const ingestCheck = (
    check: CheckResult,
    tier: PcbDfmFinding['tier'],
  ) => {
    const code = check.code ?? `dfm_check_${check.number}`;
    const viols = check.violations ?? [];
    if (viols.length > 0) {
      for (const v of viols) {
        const severity: PcbDfmSeverity =
          v.severity ?? (check.result === 'error' ? 'blocker' : check.result === 'warning' ? 'warn' : 'info');
        const ctx = findNearestContextOnScene(scene, v.x, v.y, v.ref, v.net);
        const effCode = v.ruleCode ?? code;
        const hint = classifyRepairHint(effCode, v);
        const refs = [...new Set([v.ref, ctx.nearestRef].filter((s): s is string => Boolean(s)))];
        const nets = [...new Set([v.net, ctx.net].filter((s): s is string => Boolean(s)))];
        findings.push({
          id: nextId(),
          tier,
          code: effCode,
          item: check.item,
          severity,
          repair_hint: hint,
          message: v.reason,
          actual_value: check.actualValue,
          standard_value: check.standardValue,
          x_mm: v.x,
          y_mm: v.y,
          primitive_id: v.id,
          primitive_type: v.type,
          nearest_ref: ctx.nearestRef,
          net: ctx.net,
          refs,
          nets,
        });
      }
      return;
    }

    if (check.result === 'error' || check.result === 'warning') {
      const severity: PcbDfmSeverity = check.result === 'error' ? 'blocker' : 'warn';
      findings.push({
        id: nextId(),
        tier,
        code,
        item: check.item,
        severity,
        repair_hint: classifyRepairHint(code),
        message: `${check.item}不符合标准：实际 ${check.actualValue}，要求 ${check.standardValue}`,
        actual_value: check.actualValue,
        standard_value: check.standardValue,
        refs: [],
        nets: [],
      });
    }
  };

  for (const c of evalRes.pcbResult.results) ingestCheck(c, 'L2_jlc_order_pcb');
  for (const c of evalRes.smtResult?.results ?? []) ingestCheck(c, 'L2_jlc_order_smt');
  if (evalRes.sameNetPadResult) ingestCheck(evalRes.sameNetPadResult, 'L2_same_net_pad');
  for (const c of evalRes.supplementalResults) ingestCheck(c, 'L2_jlc_dfm_supplemental');

  const counts = {
    blocker: findings.filter((f) => f.severity === 'blocker').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
    info: findings.filter((f) => f.severity === 'info').length,
    total: findings.length,
  };

  // Group into actionable repair tickets by (code, repair_hint)
  const ticketMap = new Map<
    string,
    {
      code: string;
      item: string;
      hint: PcbDfmRepairHint;
      blocker: number;
      warn: number;
      info: number;
      refs: Set<string>;
      nets: Set<string>;
      coords: Array<{ x_mm: number; y_mm: number; nearest_ref?: string; net?: string }>;
    }
  >();

  for (const f of findings) {
    if (f.severity === 'info') continue;
    const key = `${f.repair_hint}::${f.code}`;
    let bucket = ticketMap.get(key);
    if (!bucket) {
      bucket = {
        code: f.code,
        item: f.item,
        hint: f.repair_hint,
        blocker: 0,
        warn: 0,
        info: 0,
        refs: new Set(),
        nets: new Set(),
        coords: [],
      };
      ticketMap.set(key, bucket);
    }
    if (f.severity === 'blocker') bucket.blocker++;
    else if (f.severity === 'warn') bucket.warn++;
    else bucket.info++;
    for (const r of f.refs) bucket.refs.add(r);
    for (const n of f.nets) bucket.nets.add(n);
    if (typeof f.x_mm === 'number' && typeof f.y_mm === 'number' && bucket.coords.length < 8) {
      bucket.coords.push({
        x_mm: f.x_mm,
        y_mm: f.y_mm,
        ...(f.nearest_ref ? { nearest_ref: f.nearest_ref } : {}),
        ...(f.net ? { net: f.net } : {}),
      });
    }
  }

  let tSeq = 0;
  const tickets: PcbDfmRepairTicket[] = [...ticketMap.values()]
    .sort((a, b) => b.blocker - a.blocker || b.warn - a.warn || a.code.localeCompare(b.code))
    .map((b) => ({
      id: `TKT-${String(++tSeq).padStart(2, '0')}`,
      repair_hint: b.hint,
      code: b.code,
      item: b.item,
      blocker_count: b.blocker,
      warn_count: b.warn,
      info_count: b.info,
      refs: [...b.refs].slice(0, 16),
      nets: [...b.nets].slice(0, 16),
      sample_coords_mm: b.coords,
      action_summary: defaultActionSummaryForTicket(b.code, b.hint, b.item),
    }));

  // Compute recommended repair scope from active blockers (or warns if 0 blockers)
  const decisive = findings.filter((f) => f.severity === 'blocker');
  const pool = decisive.length > 0 ? decisive : findings.filter((f) => f.severity === 'warn');
  let recommendedScope: 'none' | 'live_micro' | 'sandbox_repack' | 'mixed' = 'none';
  if (pool.length > 0) {
    const hasMicro = pool.some((f) => f.repair_hint === 'live_micro');
    const hasRepack = pool.some((f) => f.repair_hint === 'sandbox_repack');
    recommendedScope = hasMicro && hasRepack ? 'mixed' : hasRepack ? 'sandbox_repack' : 'live_micro';
  }

  return { findings, tickets, counts, recommendedScope };
}

// ============================================================================
// 4. Pure Deterministic Scene Runner (`runPcbDfmOnScene`)
// ============================================================================

export function runPcbDfmOnScene(
  scene: Scene,
  options: Omit<PcbDfmCheckOptions, 'session' | 'sceneOverride' | 'open_in_external_dfm'> & {
    nativeDfmStatus?: NativeDfmStatus;
    nativeFindings?: PcbDfmFinding[];
    liveMetadata?: LiveDfmCanvasMetadata;
    externalDfmApps?: ExternalDfmAppDetection;
  } = {},
): PcbDfmReport {
  const apps = options.externalDfmApps ?? detectExternalDfmApps({ externalDfmPath: options.external_dfm_path });
  const brief =
    options.briefOverride !== undefined
      ? options.briefOverride
      : options.workspaceDir
        ? readPcbBrief(options.workspaceDir)
        : null;
  const constraints =
    options.constraintsOverride !== undefined
      ? options.constraintsOverride
      : options.workspaceDir
        ? readPcbConstraints(options.workspaceDir)
        : null;

  const evalRes = evaluateJlcOrderDfmOnScene(scene, {
    scope: options.scope,
    material: options.material,
    board_thickness_mm: options.board_thickness_mm,
    outer_copper_oz: options.outer_copper_oz,
    inner_copper_oz: options.inner_copper_oz,
    layer_count_override: options.layer_count_override,
    include_smt: options.include_smt,
    smt_standard: options.smt_standard,
    check_same_net_pad_spacing_mm: options.check_same_net_pad_spacing_mm,
    allow_via_in_pad: options.allow_via_in_pad,
    brief,
    constraints,
    jlcDfmRulePath: options.jlc_dfm_rule_path ?? apps.jlc_dfm.rule_config_path,
    jlcDfmDir: apps.jlc_dfm.install_dir,
    ambient_temp_rise_c: options.ambient_temp_rise_c,
    edge_connector_refs: options.edge_connector_refs,
    liveMetadata: options.liveMetadata,
  });

  const effectiveNativeFindings =
    evalRes.scope === 'silkscreen'
      ? (options.nativeFindings ?? []).filter((f) => /silk|string|ss2|ssl/i.test(`${f.code} ${f.item} ${f.message}`))
      : evalRes.scope === 'electrical'
        ? (options.nativeFindings ?? []).filter((f) => !/silk|string|ss2|ssl/i.test(`${f.code} ${f.item} ${f.message}`))
        : (options.nativeFindings ?? []);

  const { findings, tickets, counts, recommendedScope } = buildUnifiedFindingsAndTickets(
    scene,
    evalRes,
    effectiveNativeFindings,
  );

  const costTriggers = evalRes.scope === 'silkscreen' ? [] : computeCostTriggers(evalRes, scene, options);
  const verdict: 'pass' | 'fail' = counts.blocker === 0 ? 'pass' : 'fail';

  const nativeStatus: NativeDfmStatus = options.nativeDfmStatus ?? {
    available: false,
    buildType: 'offline_scene',
    reason: 'offline_scene_evaluation',
    checked: false,
    issueCount: 0,
  };

  return {
    ok: true,
    verdict,
    scope: evalRes.scope,
    ...(evalRes.silkscreenDeferred ? { silkscreen_deferred: true } : {}),
    generated_at: new Date(evalRes.timestamp).toISOString(),
    material: evalRes.material,
    layer_count: evalRes.layerCount,
    board_size_mm: evalRes.boardSizeMm,
    board_thickness_mm: evalRes.boardThicknessMm,
    outer_copper_oz: evalRes.outerCopperOz,
    inner_copper_oz: evalRes.innerCopperOz,
    ...(evalRes.smtStandard ? { smt_standard: evalRes.smtStandard } : {}),
    native_dfm_status: nativeStatus,
    rule_calibration: {
      source: evalRes.calibration.source,
      ...(evalRes.calibration.configPath ? { config_path: evalRes.calibration.configPath } : {}),
    },
    counts,
    recommended_repair_scope: recommendedScope,
    cost_triggers: costTriggers,
    pcb_checks: evalRes.pcbResult.results,
    smt_checks: evalRes.smtResult?.results ?? [],
    ...(evalRes.sameNetPadResult ? { same_net_pad_check: evalRes.sameNetPadResult } : {}),
    supplemental_checks: evalRes.supplementalResults,
    findings,
    repair_tickets: tickets,
    external_dfm_apps: apps,
  };
}

// ============================================================================
// 5. Full 3-Tier Ecosystem DFM Service (`createPcbDfmService`)
// ============================================================================

function normalizeNativeDfmIssues(rawIssues: unknown[]): PcbDfmFinding[] {
  const out: PcbDfmFinding[] = [];
  for (let i = 0; i < rawIssues.length; i++) {
    const item = rawIssues[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawSev = String(rec.severity ?? rec.level ?? rec.type ?? 'error').toLowerCase();
    const severity: PcbDfmSeverity =
      rawSev.includes('info') || rawSev.includes('tip')
        ? 'info'
        : rawSev.includes('warn')
          ? 'warn'
          : 'blocker';
    const message = String(rec.message ?? rec.reason ?? rec.description ?? rec.title ?? 'Native EasyEDA DFM issue');
    const ruleName = String(rec.item ?? rec.rule ?? rec.ruleName ?? rec.category ?? 'EasyEDA Native DFM');
    const code = `native_dfm_${String(rec.code ?? rec.ruleId ?? ruleName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'issue'}`;
    const rawX = Number(rec.xMm ?? rec.x_mm ?? (typeof rec.x === 'number' ? rec.x * 0.0254 : NaN));
    const rawY = Number(rec.yMm ?? rec.y_mm ?? (typeof rec.y === 'number' ? rec.y * 0.0254 : NaN));
    const ref = typeof rec.ref === 'string' ? rec.ref : typeof rec.designator === 'string' ? rec.designator : undefined;
    const net = typeof rec.net === 'string' ? rec.net : undefined;
    out.push({
      id: `NAT-${String(i + 1).padStart(3, '0')}`,
      tier: 'L1_native',
      code,
      item: ruleName,
      severity,
      repair_hint: /placement|component|body|outline|board|package/i.test(`${code} ${message}`)
        ? 'sandbox_repack'
        : 'live_micro',
      message,
      ...(Number.isFinite(rawX) ? { x_mm: Math.round(rawX * 1000) / 1000 } : {}),
      ...(Number.isFinite(rawY) ? { y_mm: Math.round(rawY * 1000) / 1000 } : {}),
      ...(typeof rec.primitiveId === 'string' ? { primitive_id: rec.primitiveId } : {}),
      ...(ref ? { nearest_ref: ref } : {}),
      ...(net ? { net } : {}),
      refs: ref ? [ref] : [],
      nets: net ? [net] : [],
    });
  }
  return out;
}

export function createPcbDfmService(deps: PcbDfmServiceDeps) {
  const { patchService } = deps;

  async function exportFreshGerber(args: {
    workspaceDir?: string;
    session?: string;
    fileName?: string;
  }): Promise<{ gerberPath?: string; error?: string }> {
    const fileName = args.fileName ?? `dfm_gerber_${Date.now()}.zip`;
    try {
      let res: Record<string, unknown> | undefined;
      if (typeof patchService.exportArtifact === 'function') {
        res = await patchService.exportArtifact({
          exportKind: 'gerber',
          workspaceDir: args.workspaceDir,
          session: args.session,
          fileName,
        });
      } else if (typeof patchService.runNativeOp === 'function') {
        res = await patchService.runNativeOp({
          op: {
            action: 'export',
            exportKind: 'gerber',
            fileName,
          },
          workspaceDir: args.workspaceDir,
          session: args.session,
        });
      } else {
        return { error: 'patchService 未提供 exportArtifact 或 runNativeOp，无法导出 Gerber' };
      }
      const saved =
        typeof res?.savedPath === 'string'
          ? res.savedPath
          : typeof res?.path === 'string'
            ? res.path
            : typeof res?.gerberPath === 'string'
              ? res.gerberPath
              : undefined;
      if (!saved) {
        return { error: 'Gerber 导出未返回有效 savedPath' };
      }
      return { gerberPath: saved };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function launchExternalDfm(args: {
    target: 'jlc' | 'cam350';
    workspaceDir?: string;
    session?: string;
    apps: ExternalDfmAppDetection;
    gerberPathOverride?: string;
    isSceneOverride?: boolean;
  }): Promise<ExternalDfmLaunchResult> {
    const { target, workspaceDir, session, apps, gerberPathOverride, isSceneOverride } = args;
    let gerberPath = gerberPathOverride?.trim() || undefined;

    if (!gerberPath) {
      if (isSceneOverride && typeof patchService.exportArtifact !== 'function') {
        return {
          launched: false,
          app: target,
          ...(target === 'jlc'
            ? { executable_path: apps.jlc_dfm.executable_path }
            : { executable_path: apps.cam350.executable_path }),
          note: '当前为离线 sceneOverride 模式且未提供 gerber_zip_path_override，跳过实时 Gerber 导出与外部程序启动。',
        };
      }
      const exp = await exportFreshGerber({ workspaceDir, session });
      if (!exp.gerberPath) {
        return {
          launched: false,
          app: target,
          ...(target === 'jlc'
            ? { executable_path: apps.jlc_dfm.executable_path }
            : { executable_path: apps.cam350.executable_path }),
          note: `Gerber 导出失败，未启动外部 DFM：${exp.error ?? '未知原因'}`,
        };
      }
      gerberPath = exp.gerberPath;
    }

    if (target === 'jlc') {
      const exePath = apps.jlc_dfm.executable_path;
      if (!exePath) {
        return {
          launched: false,
          app: 'jlc',
          gerber_path: gerberPath,
          note: '未检测到本地安装的嘉立创 JLC-DFM (dfmapp.exe)；已导出 Gerber，可通过环境变量 JLC_DFM_PATH 或参数 external_dfm_path 指定路径。',
        };
      }
      try {
        const child = spawn(exePath, [gerberPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        return {
          launched: true,
          app: 'jlc',
          executable_path: exePath,
          gerber_path: gerberPath,
          note: `已在独立窗口启动嘉立创 DFM (dfmapp.exe) 并载入 ${path.basename(gerberPath)}。`,
        };
      } catch (err) {
        return {
          launched: false,
          app: 'jlc',
          executable_path: exePath,
          gerber_path: gerberPath,
          note: `启动 JLC-DFM 失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // target === 'cam350'
    const baseName =
      path
        .basename(gerberPath, path.extname(gerberPath))
        .replace(SAFE_DIR_SLUG_RE, '_')
        .slice(0, 80) || 'board';
    const exportRoot = workspaceDir
      ? path.resolve(workspaceDir, '.eda-agent', 'pcb-exports')
      : path.dirname(path.resolve(gerberPath));
    const gerberDir = path.join(exportRoot, `${baseName}_cam350`);
    const unzipRes = safeUnzipGerberArchive(gerberPath, gerberDir, apps);
    if (!unzipRes.ok) {
      return {
        launched: false,
        app: 'cam350',
        executable_path: apps.cam350.executable_path,
        gerber_path: gerberPath,
        gerber_dir: gerberDir,
        note: `解压 Gerber 归档失败，无法生成 CAM350 AutoImport 目录：${unzipRes.error ?? '未知错误'}`,
      };
    }

    const macroFilePath = path.join(gerberDir, 'autoimport.scr');
    generateCam350AutoImportMacro(gerberDir, macroFilePath);

    const camExe = apps.cam350.executable_path;
    if (!camExe) {
      return {
        launched: false,
        app: 'cam350',
        gerber_path: gerberPath,
        gerber_dir: gerberDir,
        macro_path: macroFilePath,
        note: `未检测到本地安装的 DownStream CAM350 / DFMStream；已解压 Gerber (${unzipRes.method}) 并生成 AutoImport 宏 ${macroFilePath}，可直接通过 CAM350_PATH 或 external_dfm_path 指向安装目录启动。`,
      };
    }

    try {
      const child = spawn(camExe, ['-m', macroFilePath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return {
        launched: true,
        app: 'cam350',
        executable_path: camExe,
        gerber_path: gerberPath,
        gerber_dir: gerberDir,
        macro_path: macroFilePath,
        note: `已启动 ${apps.cam350.product_name ?? 'CAM350'} 并传入 AutoImport 宏 (${path.basename(macroFilePath)})。`,
      };
    } catch (err) {
      return {
        launched: false,
        app: 'cam350',
        executable_path: camExe,
        gerber_path: gerberPath,
        gerber_dir: gerberDir,
        macro_path: macroFilePath,
        note: `启动 CAM350 失败（已保留解压 Gerber 与宏文件）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async function runDfmCheck(req: PcbDfmCheckOptions = {}): Promise<PcbDfmReport> {
    const workspaceDir = req.workspaceDir ?? deps.defaultWorkspaceDir;
    const apps = detectExternalDfmApps({ externalDfmPath: req.external_dfm_path });

    // L1: Optional Official Native `eda.pcb_Dfm` probe (live sessions only)
    let nativeDfmStatus: NativeDfmStatus = {
      available: false,
      buildType: req.sceneOverride ? 'offline_scene_override' : 'skipped',
      reason: req.sceneOverride ? 'skipped_for_scene_override' : 'probe_disabled',
      checked: false,
      issueCount: 0,
    };
    let nativeFindings: PcbDfmFinding[] = [];
    let liveMetadata: LiveDfmCanvasMetadata | undefined;

    if (!req.sceneOverride && req.skip_native_dfm_probe !== true) {
      try {
        const probeScript = buildHeadlessJlcOrderDfmScript({
          probeNativeDfm: true,
          collectLiveMetadata: true,
        });
        const cliRes = await patchService.runCliScript({
          script: probeScript,
          session: req.session,
          readOnly: true,
          timeoutMs: 15_000,
        });
        const outer = cliRes?.result as Record<string, unknown> | undefined;
        const payload = ((outer && typeof outer === 'object' && 'value' in outer ? outer.value : outer) ??
          {}) as Record<string, unknown>;
        const nd = (payload.nativeDfm ?? {}) as Record<string, unknown>;
        const rawIssues = Array.isArray(nd.issues) ? nd.issues : [];
        nativeFindings = normalizeNativeDfmIssues(rawIssues);
        nativeDfmStatus = {
          available: nd.available === true,
          buildType: typeof nd.buildType === 'string' ? nd.buildType : 'unknown',
          reason: typeof nd.reason === 'string' ? nd.reason : nd.available === true ? 'available' : 'unavailable',
          checked: nd.checked === true,
          issueCount: nativeFindings.length,
        };
        if (payload.liveMetadata && typeof payload.liveMetadata === 'object') {
          liveMetadata = payload.liveMetadata as LiveDfmCanvasMetadata;
        }
      } catch (err) {
        // Never fail the DFM pipeline when native `eda.pcb_Dfm` is absent or probe fails
        nativeDfmStatus = {
          available: false,
          buildType: 'probe_fallback',
          reason: err instanceof Error ? err.message : String(err),
          checked: false,
          issueCount: 0,
        };
      }
    }

    // L2: Capture live Scene (or use sceneOverride) and evaluate headless official core + JLC-DFM calibration
    const scene = req.sceneOverride ?? (await patchService.captureLiveScene(req.session)).scene;
    const report = runPcbDfmOnScene(scene, {
      ...req,
      workspaceDir,
      nativeDfmStatus,
      nativeFindings,
      liveMetadata,
      externalDfmApps: apps,
    });

    // L3: Optional External Ecosystem Desktop Launcher ('jlc' | 'cam350')
    if (req.open_in_external_dfm === 'jlc' || req.open_in_external_dfm === 'cam350') {
      report.external_launch = await launchExternalDfm({
        target: req.open_in_external_dfm,
        workspaceDir,
        session: req.session,
        apps,
        gerberPathOverride: req.gerber_zip_path_override,
        isSceneOverride: Boolean(req.sceneOverride),
      });
    }

    return report;
  }

  return {
    runDfmCheck,
    runPcbDfmOnScene,
    detectExternalDfmApps,
    generateCam350AutoImportMacro,
  };
}

export type PcbDfmService = ReturnType<typeof createPcbDfmService>;
