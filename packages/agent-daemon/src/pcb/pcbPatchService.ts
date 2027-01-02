/**
 * Host-side unified `PcbPatch` commit + Lossless LIFO Undo Stack + v4.1 Native Ops service.
 *
 * Hardened against Red-Team P0-2, P0-3, P0-9, P1-5, P1-6:
 * - Always unions project-bound `pcb-constraints.yaml` (`resolveConstraintsForScene`) so untrusted
 *   caller `cwd` can NEVER weaken `locked_refs`.
 * - Holds canvas `lock` atomically across capture -> validate -> apply (eliminates TOCTOU).
 * - Builds lossless `inversePatch` (including `deletePourIds`, `deleteFillIds`, deleted track/via
 *   snapshots, and previous designator poses) and enforces LIFO undo order.
 * - Strictly confines `export` output paths inside `<trustedWorkspace>/.eda-agent/pcb-exports/`
 *   with safe filename validation.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { PcbConstraints } from '@eda-pi/protocol';
import { readPcbConstraints } from './briefStore.js';
import { resolvePcbGuiSession } from './guiSessions.js';
import type { NativePcbOpInput } from './pcbApplyNativeOps.js';
import {
  countPatchOperations,
  ProblemCircuitBreaker,
  validatePcbPatchOffline,
  type CircuitBreakerEntry,
  type PcbDesignatorMoveOp,
  type PcbPatch,
  type PcbPatchValidationOptions,
  type PcbPatchValidationResult,
  type PcbRegionAddOp,
  type PcbSilkFillAddOp,
  type PcbSilkObjectAddOp,
  type PcbSilkPolylineAddOp,
  type PcbSilkTextAddOp,
  type PcbSilkTextModifyOp,
  type PcbTrackAddOp,
  type PcbViaAddOp,
  type PcbViaModifyOp,
} from './pcbPatch.js';
import { requireState, type Scene } from './scene.js';
import {
  prepareLanding, confirmLanding, requireLandingResolved, hasLandingChecks, reconcileLanding, type LandingCheck,
} from './block-first/landingMonitor.js';

export interface PcbPatchCli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}
export type PcbPatchLock = <T>(
  fn: () => Promise<T>,
  opts?: { operation?: string; acquireTimeoutMs?: number },
) => Promise<T>;

export interface PcbPatchServiceOptions {
  /** Authoritative project-bound constraints resolver (cannot be bypassed by caller `cwd`). */
  resolveConstraintsForScene?: (scene: Scene) => PcbConstraints | null;
  /** Default trusted workspace directory when caller omits or passes untrusted workspace. */
  defaultWorkspaceDir?: string;
}

const scriptsBase = new URL('./', import.meta.url);
const MAX_UNDO_HISTORY = 30;
const SAFE_EXPORT_FILENAME_RE = /^[^\x00-\x1f/\\<>:"|?*]{1,160}$/;
const SAFE_DOC_SEARCH_RE = /^[A-Za-z0-9][A-Za-z0-9_.\s-]{1,79}$/;
const SAFE_DOC_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.]{0,79}$/;
const MAX_CLI_SCRIPT_BYTES = 32 * 1024;
const MAX_CLI_DOC_CHARS = 16000;

/**
 * Lexer-safe JS comment & string-literal stripper (prevents `/*x* /` token splitting
 * AND prevents benign comments from causing false positives).
 */
function stripJsCommentsAndStringsForAudit(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += quote;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
          out += ' ${';
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            if (depth > 0) out += src[i];
            i++;
          }
          out += '} ';
          continue;
        }
        i++;
      }
      if (i < n) i++;
      out += quote;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Static safety audit for live EasyEDA CLI JS snippets (`mode: "cli_script"`).
 * Paired with the unbypassable runtime `eda` Proxy inside `runCliScript` (defense-in-depth):
 * - Uses lexer-safe comment/string stripping (blocks `/*x* /` split & optional chaining `?.`).
 * - Blocks Node/host/dynamic escapes, Unicode identifier escapes, and bracket property lookups on `eda`.
 * - For `pcb_floorplan`, enforces the sandbox-landing boundary.
 */
/**
 * If caller passed a standalone function expression like `async (eda, args) => { ... }`
 * or `async function(eda, args) { ... }` instead of a function body, wrap it so it is
 * invoked with `(eda, args)` instead of silently evaluating to an uncalled function (`null`).
 */
export function normalizeCliScriptBody(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/;+\s*$/, '');
  if (!trimmed) return trimmed;
  if (/^(?:async\s+)?(?:\([^)]*\)\s*=>|function\s*\([^)]*\)\s*\{)/.test(trimmed)) {
    try {
      // Verify it parses cleanly as a single function expression
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
        ...a: string[]
      ) => unknown;
      new AsyncFunction('eda', 'args', `return await (${trimmed})(eda, args);`);
      return `return await (${trimmed})(eda, args);`;
    } catch {
      // Not a single standalone function expression; keep original body as-is
    }
  }
  return raw.trim();
}

export function auditCliScriptSource(
  source: string,
  opts: { callerRole?: string; readOnly?: boolean } = {},
): { ok: true } | { ok: false; error: string } {
  const code = normalizeCliScriptBody(String(source ?? ''));
  if (!code) return { ok: false, error: 'CLI 脚本不能为空' };
  if (Buffer.byteLength(code, 'utf8') > MAX_CLI_SCRIPT_BYTES) {
    return { ok: false, error: `CLI 脚本超出大小上限（${MAX_CLI_SCRIPT_BYTES} 字节）` };
  }
  const stripped = stripJsCommentsAndStringsForAudit(code);
  const hardForbidden: Array<[RegExp, string]> = [
    [/\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/, '禁止 Unicode 标识符转义绕过'],
    [/\brequire\s*\(/, '禁止调用 require()'],
    [/\bimport\s*\(/, '禁止动态 import()'],
    [/\bprocess\b/, '禁止访问 Node process'],
    [/\bchild_process\b/, '禁止访问 child_process'],
    [/\bglobalThis\b|\bwindow\b|\bglobal\b|\bself\b/, '禁止访问全局对象'],
    [/\b(__rawEda|__CLI__|__guardedEda|__guardNamespace|__wrapPrimitive|__proxyToTarget|__unwrapArg|__unwrapResult|__hasMutablePrimitiveApi|__isFloorplan|__isReadOnly|__runner|__useGroup|__groupStarted|__groupId|__groupOriginDocUuid|__didMutate|__usedRawCopperCreate|__ensureOriginDocForGroup|__restoreDoc|__commitActiveGroup|__rollbackActiveGroup|__userArgs)\b/, '禁止访问运行时沙箱内部标识符'],
    [/\beval\b/, '禁止 eval'],
    [/\bFunction\b/, '禁止 Function 构造器'],
    [/\bReflect\b|\bProxy\b/, '禁止 Reflect / Proxy 元编程绕过'],
    [/\bconstructor\b|\b__proto__\b|\bprototype\b/, '禁止访问原型链与 constructor'],
    [/\beda\s*(?:\?\.)?\s*\[/, '禁止对 eda 使用动态下标访问（须使用显式点属性调用）'],
    [/\bsys_FileSystem\s*(?:\?\.|\.)\s*(saveFileToFileSystem|delete|remove|write)/i, '禁止绕过导出边界直接写/删本地文件系统'],
    [/\bdmt_(Project|Board)\s*(?:\?\.|\.)\s*(delete|remove)/i, '禁止删除工程或板文档'],
    [/\b(beginCommandGroup|commitCommandGroup|rollbackCommandGroup)\b/, '禁止手动干扰外层原子命令组事务'],
  ];
  for (const [re, reason] of hardForbidden) {
    if (re.test(stripped)) return { ok: false, error: `CLI 脚本安全拦截：${reason}` };
  }
  if (opts.readOnly) {
    const writeMatch = stripped.match(
      /\beda\s*(?:\?\.|\.)\s*[A-Za-z0-9_]+\s*(?:\?\.|\.)\s*(create|modify|delete|remove|set|setState_\w*|done|update|import\w*|save\w*|clear|move\w*|rotate\w*|paste|add\w*|rebuild\w*|autoRouting|startAutoRouting)\s*\(/i,
    );
    if (writeMatch) {
      return {
        ok: false,
        error: `只读 CLI 脚本禁止调用写入/修改类 API（命中：${writeMatch[0].trim()}）`,
      };
    }
  }
  // Full EasyEDA CLI is open (no EasyEDA API capability restrictions on components/tracks/vias/pours/
  // silkscreen/autorouting/etc.); only universal host/sandbox/project-deletion safety floors above apply.
  try {
    // Parse syntax cleanly as an async function body without executing anything
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...a: string[]
    ) => unknown;
    new AsyncFunction('eda', 'args', code);
  } catch (err) {
    return {
      ok: false,
      error: `CLI 脚本语法错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true };
}

export interface UndoCheckpoint {
  id: string;
  workspaceKey: string;
  label: string;
  source: PcbPatch['source'];
  createdAt: string;
  inversePatch: PcbPatch;
  appliedSummary: PcbPatchValidationResult['summary'];
}

export interface PatchApplyResponse {
  ok: boolean;
  landing_check?: LandingCheck;
  dryRun: boolean;
  checkpointId?: string;
  validation: Omit<PcbPatchValidationResult, 'inversePatch' | 'transformedBoundsByRef'>;
  canvasResult?: Record<string, unknown>;
  error?: string;
}

function normalizeWsKey(workspaceDir?: string): string {
  const raw = (workspaceDir ?? '').trim();
  if (!raw) return 'default';
  const abs = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export const LEAKED_COMMAND_GROUP_RE = /已有打开的命令组\s+([A-Za-z0-9_.-]+)/;

export function extractLeakedCommandGroupId(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = msg.match(LEAKED_COMMAND_GROUP_RE);
  return m?.[1] ?? null;
}

export function isNoPcbOpenError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('请先打开 PCB');
}

/**
 * Host-side PCB tab activator executed OUTSIDE the pure canvas IIFE bundles (`capture.iife.js` /
 * `apply*.iife.js`) so the IIFEs stay 100% free of `openDocument` while live EasyEDA Pro sessions
 * sitting on a schematic tab seamlessly switch to (or create, when `allowCreate: true`) the PCB tab.
 */
export async function ensureLivePcbTabActive(
  cli: PcbPatchCli,
  sessionId: string,
  opts: { allowCreate?: boolean; preferredPcbUuid?: string; schematicUuid?: string } = {},
): Promise<{ ok: boolean; switched: boolean; created: boolean; pcbUuid?: string; tabId?: string }> {
  const code = `
const pickUuid = (v) => (typeof v === 'string' ? v.trim() : (v && typeof v.uuid === 'string' ? v.uuid.trim() : ''));
const cur = eda.dmt_SelectControl?.getCurrentDocumentInfo
  ? await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null)
  : null;
const prefUuid = typeof __CLI__.args?.preferredPcbUuid === 'string' ? __CLI__.args.preferredPcbUuid.trim() : '';
if (cur && Number(cur.documentType) === 3 && cur.parentProjectUuid && cur.uuid && cur.tabId && (!prefUuid || cur.uuid === prefUuid)) {
  return { ok: true, switched: false, created: false, pcbUuid: cur.uuid, tabId: cur.tabId };
}
const findPcb = async () => {
  const cands = [];
  if (typeof eda.dmt_Board?.getAllBoardsInfo === 'function') {
    const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
    for (const b of boards) {
      const u = pickUuid(b?.pcb);
      if (u && !cands.includes(u)) cands.push(u);
    }
  }
  if (typeof eda.dmt_Pcb?.getAllPcbsInfo === 'function') {
    const pcbs = (await eda.dmt_Pcb.getAllPcbsInfo().catch(() => [])) || [];
    for (const p of pcbs) {
      const u = pickUuid(p);
      if (u && !cands.includes(u)) cands.push(u);
    }
  }
  if (prefUuid && cands.includes(prefUuid)) return prefUuid;
  return cands[0] || '';
};
let pcbUuid = await findPcb();
let created = false;
if (!pcbUuid && __CLI__.args?.allowCreate === true) {
  let schUuid = typeof __CLI__.args?.schematicUuid === 'string' ? __CLI__.args.schematicUuid.trim() : '';
  if (!schUuid && typeof eda.dmt_Board?.getAllBoardsInfo === 'function') {
    const boards = (await eda.dmt_Board.getAllBoardsInfo().catch(() => [])) || [];
    for (const b of boards) {
      const u = pickUuid(b?.schematic);
      if (u) { schUuid = u; break; }
    }
  }
  if (!schUuid && typeof eda.dmt_Schematic?.getAllSchematicsInfo === 'function') {
    const schs = (await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => [])) || [];
    for (const s of schs) {
      const u = pickUuid(s);
      if (u) { schUuid = u; break; }
    }
  }
  if (schUuid && typeof eda.dmt_Board?.createBoard === 'function') {
    await eda.dmt_Board.createBoard(schUuid).catch(() => {});
    created = true;
  } else if (typeof eda.dmt_Pcb?.createPcb === 'function') {
    const res = await eda.dmt_Pcb.createPcb().catch(() => null);
    const u = pickUuid(res);
    if (u) pcbUuid = u;
    created = true;
  }
  if (created) {
    if (typeof eda.dmt_Project?.waitForReady === 'function') {
      await eda.dmt_Project.waitForReady().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 300));
    if (!pcbUuid) pcbUuid = await findPcb();
  }
}
if (!pcbUuid || typeof eda.dmt_EditorControl?.openDocument !== 'function') {
  return { ok: false, switched: false, created, pcbUuid: pcbUuid || undefined };
}
for (let attempt = 0; attempt < 4; attempt++) {
  const openRes = await eda.dmt_EditorControl.openDocument(pcbUuid).catch(() => undefined);
  if (typeof openRes === 'string' && openRes.trim() && typeof eda.dmt_EditorControl?.activateDocument === 'function') {
    await eda.dmt_EditorControl.activateDocument(openRes.trim()).catch(() => {});
  }
  if (typeof eda.dmt_EditorControl?.waitForDocumentReady === 'function') {
    await eda.dmt_EditorControl.waitForDocumentReady(pcbUuid, 8000).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, attempt === 0 ? 150 : 300));
  const after = eda.dmt_SelectControl?.getCurrentDocumentInfo
    ? await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null)
    : null;
  if (after && Number(after.documentType) === 3 && after.parentProjectUuid && after.uuid && after.tabId) {
    return { ok: true, switched: true, created, pcbUuid: after.uuid, tabId: after.tabId };
  }
}
return { ok: false, switched: false, created, pcbUuid };
`;
  try {
    const res = (await cli.callCliCommand(
      'invoke',
      {
        session: sessionId,
        code,
        args: {
          allowCreate: opts.allowCreate === true,
          ...(opts.preferredPcbUuid ? { preferredPcbUuid: opts.preferredPcbUuid } : {}),
          ...(opts.schematicUuid ? { schematicUuid: opts.schematicUuid } : {}),
        },
        timeout: 20000,
      },
      20000,
    )) as { ok?: boolean; switched?: boolean; created?: boolean; pcbUuid?: string; tabId?: string } | null;
    return {
      ok: res?.ok === true,
      switched: res?.switched === true,
      created: res?.created === true,
      pcbUuid: res?.pcbUuid,
      tabId: res?.tabId,
    };
  } catch {
    return { ok: false, switched: false, created: false };
  }
}

async function pickSinglePcbSession(
  cli: PcbPatchCli,
  preferredSession?: string,
  workspaceDir?: string,
): Promise<{ id: string; title: string }> {
  const { picked, alive } = await resolvePcbGuiSession(cli, { preferredSession, workspaceDir });
  requireState(alive.length > 0, '未找到运行中的嘉立创专业版窗口');
  if (preferredSession) {
    requireState(picked, `指定的嘉立创窗口已关闭或不存在：${preferredSession}`);
    return { id: picked.id, title: picked.title ?? '' };
  }
  requireState(
    picked,
    `检测到 ${alive.length} 个嘉立创窗口，请传入 session 指定目标窗口`,
  );
  return { id: picked.id, title: picked.title ?? '' };
}

function resolveSafeExportDir(baseWorkspaceDir: string, requestedOutputDir?: string): string {
  const rootExports = path.resolve(baseWorkspaceDir, '.eda-agent', 'pcb-exports');
  if (!requestedOutputDir?.trim()) {
    fs.mkdirSync(rootExports, { recursive: true });
    return rootExports;
  }
  const rawReq = requestedOutputDir.trim();
  const normRel = rawReq.replace(/\\/g, '/').replace(/^\.\//, '');
  let candidate: string;
  if (path.isAbsolute(rawReq)) {
    candidate = path.resolve(rawReq);
  } else if (
    normRel === '.eda-agent/pcb-exports' ||
    normRel.startsWith('.eda-agent/pcb-exports/')
  ) {
    candidate = path.resolve(baseWorkspaceDir, rawReq);
  } else {
    candidate = path.resolve(rootExports, rawReq);
  }
  const rel = path.relative(rootExports, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('安全拦截：export output_dir 必须位于当前工程 .eda-agent/pcb-exports 目录内');
  }
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

export function createPcbPatchService(
  cli: PcbPatchCli,
  lock: PcbPatchLock,
  svcOpts: PcbPatchServiceOptions = {},
) {
  const undoStacks = new Map<string, UndoCheckpoint[]>();
  const circuitBreaker = new ProblemCircuitBreaker();

  /**
   * Controlled server-side leaked CommandGroup recovery (NEVER exposed to user CLI scripts).
   * When EasyEDA Pro throws `已有打开的命令组 <id>`, rolls back the orphaned group on the active
   * PCB document so subsequent writes are not deadlocked until desktop restart.
   */
  async function rollbackLeakedCommandGroupServerSide(
    sessionId: string,
    leakedGroupId: string,
  ): Promise<boolean> {
    const rollbackCode = `
const gid = String(__CLI__.args?.leakedGroupId ?? '').trim();
if (!gid) return { ok: false, reason: 'empty_group_id' };
if (!eda?.pcb_Document || typeof eda.pcb_Document.rollbackCommandGroup !== 'function') {
  return { ok: false, reason: 'no_rollback_api' };
}
const ok = await eda.pcb_Document.rollbackCommandGroup(gid);
return { ok: ok !== false, groupId: gid };
`;
    const attempt = async (): Promise<boolean> => {
      const res = (await cli.callCliCommand(
        'invoke',
        { session: sessionId, code: rollbackCode, args: { leakedGroupId }, timeout: 12_000 },
        12_000,
      )) as { ok?: boolean } | null;
      return res?.ok === true;
    };
    try {
      if (await attempt()) return true;
    } catch {
      /* active tab may be non-PCB; activate PCB tab and retry rollback once */
    }
    const ens = await ensureLivePcbTabActive(cli, sessionId, { allowCreate: false });
    if (!ens.ok) return false;
    try {
      return await attempt();
    } catch {
      return false;
    }
  }

  async function invokeWriteWithLeakedGroupRecovery<T>(
    sessionId: string,
    operationLabel: string,
    fn: () => Promise<T>,
  ): Promise<{ value: T; recoveredLeakedGroupId?: string }> {
    try {
      return { value: await fn() };
    } catch (err) {
      const leakedId = extractLeakedCommandGroupId(err);
      if (!leakedId) throw err;
      console.warn(
        `[pcbPatchService] ${operationLabel} encountered leaked EasyEDA CommandGroup "${leakedId}"; executing controlled server-side rollbackCommandGroup and retrying once.`,
      );
      await rollbackLeakedCommandGroupServerSide(sessionId, leakedId);
      const value = await fn();
      return { value, recoveredLeakedGroupId: leakedId };
    }
  }

  async function captureLiveSceneUnlocked(
    preferredSession?: string,
    opts?: { allowMissingOutline?: boolean; workspaceDir?: string },
  ): Promise<{
    session: string;
    title: string;
    scene: Scene;
    stamp: string;
  }> {
    const picked = await pickSinglePcbSession(
      cli,
      preferredSession,
      opts?.workspaceDir ?? svcOpts.defaultWorkspaceDir,
    );
    const script = await readFile(new URL('capture.iife.js', scriptsBase), 'utf8');
    const code = script + '\nreturn await piLayout.capture(eda, __CLI__.args);';
    const runCaptureOnce = async () =>
      (await cli.callCliCommand(
        'invoke',
        {
          session: picked.id,
          code,
          args: {
            ignoreSelection: true,
            ...(opts?.allowMissingOutline ? { allowMissingOutline: true } : {}),
          },
          timeout: 25000,
        },
        25000,
      )) as { scene?: Scene; stamp?: string };

    const isTransientCaptureError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      return /采样期间文档变化|图元分页变动或不完整|图元计数不符/.test(msg);
    };
    const runCaptureWithTransientRetry = async (): Promise<{ scene?: Scene; stamp?: string }> => {
      const retryDelaysMs = [300, 600];
      let attempt = 0;
      while (true) {
        try {
          return await runCaptureOnce();
        } catch (err) {
          if (attempt < retryDelaysMs.length && isTransientCaptureError(err)) {
            const delay = retryDelaysMs[attempt++];
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          throw err;
        }
      }
    };

    let data: { scene?: Scene; stamp?: string };
    try {
      data = await runCaptureWithTransientRetry();
    } catch (err) {
      if (!isNoPcbOpenError(err)) throw err;
      const ens = await ensureLivePcbTabActive(cli, picked.id, { allowCreate: false });
      if (!ens.ok) throw err;
      data = await runCaptureWithTransientRetry();
    }
    requireState(data?.scene && typeof data.stamp === 'string', '无法采集当前 PCB 实板快照');
    return { session: picked.id, title: picked.title, scene: data.scene, stamp: data.stamp };
  }

  async function captureLiveScene(
    preferredSession?: string,
    opts?: { allowMissingOutline?: boolean; workspaceDir?: string },
  ) {
    return lock(() => captureLiveSceneUnlocked(preferredSession, opts), {
      operation: 'pcb_capture',
      acquireTimeoutMs: 15_000,
    });
  }

  /**
   * Authoritatively union locked refs from BOTH the scene's bound project workspace
   * (`resolveConstraintsForScene`) AND caller `workspaceDir` + explicit `extra` —
   * ensuring an untrusted `cwd` can NEVER weaken `locked_refs`.
   */
  function resolveLockedRefs(
    scene: Scene | undefined,
    workspaceDir?: string,
    extra?: Iterable<string>,
  ): Set<string> {
    const out = new Set<string>();
    const ingest = (c: PcbConstraints | null | undefined) => {
      for (const item of c?.locked_refs ?? []) {
        if (item.ref?.trim()) out.add(item.ref.trim().toUpperCase());
      }
    };
    if (scene && svcOpts.resolveConstraintsForScene) {
      try {
        ingest(svcOpts.resolveConstraintsForScene(scene));
      } catch {
        /* ignore resolver errors */
      }
    }
    if (workspaceDir) ingest(readPcbConstraints(workspaceDir));
    if (svcOpts.defaultWorkspaceDir && svcOpts.defaultWorkspaceDir !== workspaceDir) {
      ingest(readPcbConstraints(svcOpts.defaultWorkspaceDir));
    }
    if (extra) {
      for (const r of extra) {
        if (r?.trim()) out.add(r.trim().toUpperCase());
      }
    }
    return out;
  }

  async function dryRunPatch(args: {
    patch: PcbPatch;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
    options?: PcbPatchValidationOptions;
  }): Promise<PatchApplyResponse> {
    const scene = args.sceneOverride ?? (await captureLiveScene(args.session)).scene;
    const lockedRefs = resolveLockedRefs(scene, args.workspaceDir, args.options?.lockedRefs);
    const validation = validatePcbPatchOffline(scene, args.patch, {
      ...args.options,
      lockedRefs,
    });
    return {
      ok: validation.ok,
      dryRun: true,
      validation: {
        ok: validation.ok,
        errors: validation.errors,
        warnings: validation.warnings,
        summary: validation.summary,
      },
      ...(validation.ok ? {} : { error: validation.errors[0] }),
    };
  }

  async function applyPatch(args: {
    patch: PcbPatch;
    controlled?:{id:string;expected:Scene;staged_id:string};
    workspaceDir?: string;
    session?: string;
    options?: PcbPatchValidationOptions;
    recordUndo?: boolean;
    /** Optional solver precondition, evaluated against the captured scene inside the write lock. */
    sceneMatches?: (scene: Scene) => boolean;
    /** Internal undo recovery escape hatch: allow unwinding a checkpoint even if full scene capture fails. */
    recoveryBypassCapture?: boolean;
  }): Promise<PatchApplyResponse> {
    // Hold canvas lock across capture -> validate -> apply to prevent TOCTOU drift!
    return lock(async () => {
      let targetSession = '';
      let before:Scene|undefined;
      const workspace=args.workspaceDir??svcOpts.defaultWorkspaceDir;
      let targetCanvas: Scene['target'] | undefined;
      let lockedRefs = new Set<string>();
      let validation: ReturnType<typeof validatePcbPatchOffline>;

      try {
        const captured = await captureLiveSceneUnlocked(args.session, { workspaceDir: args.workspaceDir });
        before=captured.scene;
        targetSession = captured.session;
        targetCanvas = captured.scene.target;
        lockedRefs = resolveLockedRefs(captured.scene, args.workspaceDir, args.options?.lockedRefs);
        validation = validatePcbPatchOffline(captured.scene, args.patch, {
          ...args.options,
          lockedRefs,
        });
        if (args.sceneMatches && !args.sceneMatches(captured.scene)) {
          validation.ok = false;
          validation.errors.unshift('整板状态在求解期间发生变化，已取消写入，请读取最新整板并重新预演。');
        }
      } catch (capErr) {
        if (args.recoveryBypassCapture !== true) throw capErr;
        // Undo recovery path: never let a live capture edge case deadlock checkpoint rollback!
        const picked = await pickSinglePcbSession(
          cli,
          args.session,
          args.workspaceDir ?? svcOpts.defaultWorkspaceDir,
        );
        targetSession = picked.id;
        const targetInfo = (await cli.callCliCommand(
          'invoke',
          {
            session: picked.id,
            code: `
const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
if (!d || d.documentType !== 3 || !d.parentProjectUuid || !d.uuid || !d.tabId) {
  throw new Error('请先打开 PCB');
}
return { project: d.parentProjectUuid, pcb: d.uuid, tab: d.tabId };
`,
            timeout: 12_000,
          },
          12_000,
        )) as Scene['target'];
        targetCanvas = targetInfo;
        const ingestWorkspaceLocks = (dir?: string) => {
          if (!dir) return;
          const c = readPcbConstraints(dir);
          for (const item of c?.locked_refs ?? []) {
            const refStr = typeof item === 'string' ? item : item?.ref;
            if (refStr?.trim()) lockedRefs.add(refStr.trim().toUpperCase());
          }
        };
        ingestWorkspaceLocks(args.workspaceDir);
        if (svcOpts.defaultWorkspaceDir && svcOpts.defaultWorkspaceDir !== args.workspaceDir) {
          ingestWorkspaceLocks(svcOpts.defaultWorkspaceDir);
        }
        const summary = countPatchOperations(args.patch);
        const capWarn = `撤销恢复模式：场景捕捉异常（${capErr instanceof Error ? capErr.message : String(capErr)}），已直接走底层事务回滚检查点。`;
        validation = {
          ok: true,
          errors: [],
          warnings: [capWarn],
          summary,
          inversePatch: { label: 'undo-recovery-noop', source: 'undo' },
          transformedBoundsByRef: {},
        };
      }

      if (before && !args.recoveryBypassCapture) requireLandingResolved(workspace,before);
      if (!validation.ok) {
        return {
          ok: false,
          dryRun: false,
          validation: {
            ok: false,
            errors: validation.errors,
            warnings: validation.warnings,
            summary: validation.summary,
          },
          error: validation.errors[0],
        };
      }

      const script = await readFile(new URL('applyPatch.iife.js', scriptsBase), 'utf8');
      const code = script + '\nreturn await piLayout.applyPatch(eda, __CLI__.args);';
      // Primitive writes are awaited serially in a single undoable command group.
      // Budget capture separately in the HTTP caller; 813 ops exceeded 60 s on v4.1.
      const applyTimeoutMs = Math.min(240_000, 45_000 + validation.summary.totalOps * 150);
      const pending=args.controlled && workspace && before?
        prepareLanding(workspace,before,args.controlled.expected,args.controlled.id,args.controlled.staged_id):undefined;
      const { value: canvasResult, recoveredLeakedGroupId } =
        await invokeWriteWithLeakedGroupRecovery(targetSession, 'applyPatch', () =>
          cli.callCliCommand(
            'invoke',
            {
              session: targetSession,
              code,
              args: {
                target: targetCanvas,
                patch: args.patch,
                lockedRefs: [...lockedRefs],
                commandGroupTitle: args.patch.label
                  ? `Pi · ${args.patch.label.slice(0, 48)}`
                  : 'Pi · Block-First PcbPatch',
              },
              timeout: applyTimeoutMs,
            },
            applyTimeoutMs,
          ) as Promise<Record<string, unknown>>,
        );
      if (recoveredLeakedGroupId && canvasResult && !canvasResult.recoveredLeakedGroupId) {
        canvasResult.recoveredLeakedGroupId = recoveredLeakedGroupId;
      } else if (typeof canvasResult?.recoveredLeakedGroupId === 'string') {
        console.warn(
          `[pcbPatchService] applyPatch recovered leaked EasyEDA CommandGroup "${canvasResult.recoveredLeakedGroupId}" inside canvas transaction.`,
        );
      }
      requireState(canvasResult?.ok === true, 'PcbPatch 提交回执异常，请先核对现场，禁止重复落盘');

      const wsKey = normalizeWsKey(args.workspaceDir ?? svcOpts.defaultWorkspaceDir);
      let checkpointId: string | undefined;
      if (args.recordUndo !== false) {
        const createdTrackIds = Array.isArray(canvasResult?.createdTrackIds)
          ? (canvasResult.createdTrackIds as string[])
          : [];
        const createdViaIds = Array.isArray(canvasResult?.createdViaIds)
          ? (canvasResult.createdViaIds as string[])
          : [];
        const createdPourIds = Array.isArray(canvasResult?.createdPourIds)
          ? (canvasResult.createdPourIds as string[])
          : [];
        const createdFillIds = Array.isArray(canvasResult?.createdFillIds)
          ? (canvasResult.createdFillIds as string[])
          : [];
        const createdRegionIds = Array.isArray(canvasResult?.createdRegionIds)
          ? (canvasResult.createdRegionIds as string[])
          : [];
        const createdSilkTextIds = Array.isArray(canvasResult?.createdSilkTextIds)
          ? (canvasResult.createdSilkTextIds as string[])
          : [];
        const createdSilkPolylineIds = Array.isArray(canvasResult?.createdSilkPolylineIds)
          ? (canvasResult.createdSilkPolylineIds as string[])
          : [];
        const createdSilkFillIds = Array.isArray(canvasResult?.createdSilkFillIds)
          ? (canvasResult.createdSilkFillIds as string[])
          : [];
        const createdSilkObjectIds = Array.isArray(canvasResult?.createdSilkObjectIds)
          ? (canvasResult.createdSilkObjectIds as string[])
          : [];
        const deletedTrackSnapshots = Array.isArray(canvasResult?.deletedTrackSnapshots)
          ? (canvasResult.deletedTrackSnapshots as PcbTrackAddOp[])
          : [];
        const deletedViaSnapshots = Array.isArray(canvasResult?.deletedViaSnapshots)
          ? (canvasResult.deletedViaSnapshots as PcbViaAddOp[])
          : [];
        const deletedRegionSnapshots = Array.isArray(canvasResult?.deletedRegionSnapshots)
          ? (canvasResult.deletedRegionSnapshots as PcbRegionAddOp[])
          : [];
        const deletedSilkTextSnapshots = Array.isArray(canvasResult?.deletedSilkTextSnapshots)
          ? (canvasResult.deletedSilkTextSnapshots as PcbSilkTextAddOp[])
          : [];
        const deletedSilkPolylineSnapshots = Array.isArray(canvasResult?.deletedSilkPolylineSnapshots)
          ? (canvasResult.deletedSilkPolylineSnapshots as PcbSilkPolylineAddOp[])
          : [];
        const deletedSilkFillSnapshots = Array.isArray(canvasResult?.deletedSilkFillSnapshots)
          ? (canvasResult.deletedSilkFillSnapshots as PcbSilkFillAddOp[])
          : [];
        const deletedSilkObjectSnapshots = Array.isArray(canvasResult?.deletedSilkObjectSnapshots)
          ? (canvasResult.deletedSilkObjectSnapshots as PcbSilkObjectAddOp[])
          : [];
        const previousVias = Array.isArray(canvasResult?.previousVias)
          ? (canvasResult.previousVias as PcbViaModifyOp[])
          : [];
        const previousDesignators = Array.isArray(canvasResult?.previousDesignators)
          ? (canvasResult.previousDesignators as PcbDesignatorMoveOp[])
          : [];
        const previousSilkTexts = Array.isArray(canvasResult?.previousSilkTexts)
          ? (canvasResult.previousSilkTexts as PcbSilkTextModifyOp[])
          : [];

        const inversePatch: PcbPatch = {
          ...validation.inversePatch,
          ...(createdTrackIds.length ? { deleteTrackIds: createdTrackIds } : {}),
          ...(createdViaIds.length ? { deleteViaIds: createdViaIds } : {}),
          ...(previousVias.length ? { modifyVias: previousVias } : {}),
          ...(createdPourIds.length ? { deletePourIds: createdPourIds } : {}),
          ...(createdFillIds.length ? { deleteFillIds: createdFillIds } : {}),
          ...(createdRegionIds.length ? { deleteRegionIds: createdRegionIds } : {}),
          ...(deletedTrackSnapshots.length ? { addTracks: deletedTrackSnapshots } : {}),
          ...(deletedViaSnapshots.length ? { addVias: deletedViaSnapshots } : {}),
          ...(deletedRegionSnapshots.length ? { addRegions: deletedRegionSnapshots } : {}),
          ...(previousDesignators.length ? { moveDesignators: previousDesignators } : {}),
          ...(createdSilkTextIds.length ? { deleteSilkTextIds: createdSilkTextIds } : {}),
          ...(previousSilkTexts.length ? { modifySilkTexts: previousSilkTexts } : {}),
          ...(deletedSilkTextSnapshots.length ? { addSilkTexts: deletedSilkTextSnapshots } : {}),
          ...(createdSilkPolylineIds.length ? { deleteSilkPolylineIds: createdSilkPolylineIds } : {}),
          ...(deletedSilkPolylineSnapshots.length ? { addSilkPolylines: deletedSilkPolylineSnapshots } : {}),
          ...(createdSilkFillIds.length ? { deleteSilkFillIds: createdSilkFillIds } : {}),
          ...(deletedSilkFillSnapshots.length ? { addSilkFills: deletedSilkFillSnapshots } : {}),
          ...(createdSilkObjectIds.length ? { deleteSilkObjectIds: createdSilkObjectIds } : {}),
          ...(deletedSilkObjectSnapshots.length ? { addSilkObjects: deletedSilkObjectSnapshots } : {}),
          ...(createdPourIds.length > 0 || args.patch.rebuildCopper ? { rebuildCopper: true } : {}),
        };

        if (countPatchOperations(inversePatch).totalOps > 0) {
          checkpointId = `chk_${crypto.randomBytes(6).toString('hex')}`;
          const stack = undoStacks.get(wsKey) ?? [];
          stack.push({
            id: checkpointId,
            workspaceKey: wsKey,
            label: args.patch.label ?? 'patch',
            source: args.patch.source ?? 'agent_direct',
            createdAt: new Date().toISOString(),
            inversePatch,
            appliedSummary: validation.summary,
          });
          while (stack.length > MAX_UNDO_HISTORY) stack.shift();
          undoStacks.set(wsKey, stack);
        }
      }

      const landing_check=pending && before && workspace?
        await confirmLanding(workspace,before,pending,checkpointId,async()=>
          (await captureLiveSceneUnlocked(targetSession,{workspaceDir:workspace})).scene):undefined;
      return {
        ok: true,
        dryRun: false,
        checkpointId,
        ...(landing_check?{landing_check}:{}),
        validation: {
          ok: true,
          errors: [],
          warnings: validation.warnings,
          summary: validation.summary,
        },
        canvasResult,
      };
    }, { operation: 'pcb_patch_apply', acquireTimeoutMs: 25_000 });
  }

  /**
   * LIFO rollback to (and including) `checkpointId` (or the latest checkpoint if omitted).
   * Rolling back an earlier checkpoint unwinds all newer checkpoints in strict reverse order
   * so stack deltas never corrupt!
   */
  async function undoCheckpoint(args: {
    workspaceDir?: string;
    checkpointId?: string;
    session?: string;
    silkscreenOnly?: boolean;
  }): Promise<PatchApplyResponse & { rolledBackCheckpointIds?: string[]; rolledBackCheckpointId?: string }> {
    const wsKey = normalizeWsKey(args.workspaceDir ?? svcOpts.defaultWorkspaceDir);
    const workspace = args.workspaceDir ?? svcOpts.defaultWorkspaceDir;
    if (hasLandingChecks(workspace)) {
      const emptySummary = countPatchOperations({});
      try {
        const cap = await lock(() => captureLiveSceneUnlocked(args.session, { workspaceDir: workspace }));
        requireLandingResolved(workspace, cap.scene);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const errMsg = /暂停|reconcile_landing|校验记录损坏/.test(msg)
          ? msg
          : `存在未解除的落盘挂起校验记录且无法回读实板（${msg}），禁止直接撤销；请先用 reconcile_landing 核对实板`;
        return {
          ok: false,
          dryRun: false,
          validation: { ok: false, errors: [errMsg], warnings: [], summary: emptySummary },
          error: errMsg,
        };
      }
    }
    const stack = undoStacks.get(wsKey) ?? [];
    requireState(stack.length > 0, '当前工作区没有可回滚的 PcbPatch 检查点');
    const idx = args.checkpointId
      ? stack.findIndex((c) => c.id === args.checkpointId)
      : stack.length - 1;
    requireState(idx >= 0, `未找到指定撤销检查点：${args.checkpointId}`);

    if (args.silkscreenOnly === true) {
      for (let k = stack.length - 1; k >= idx; k--) {
        const inv = stack[k].inversePatch;
        const s = countPatchOperations(inv);
        const touchesCopper =
          s.moveParts > 0 ||
          s.addTrackSegments > 0 ||
          s.deleteTracks > 0 ||
          s.addVias > 0 ||
          (s.modifyVias ?? 0) > 0 ||
          s.deleteVias > 0 ||
          s.addPours > 0 ||
          s.deletePours > 0 ||
          s.addFills > 0 ||
          s.deleteFills > 0 ||
          s.rebuildCopper;
        if (touchesCopper) {
          const errMsg = `铜皮不可变硬锁拦截：检查点 ${stack[k].id} (${stack[k].label}) 包含非丝印/电气操作，pcb_silkscreen 仅允许撤销自身丝印检查点`;
          return {
            ok: false,
            dryRun: false,
            validation: {
              ok: false,
              errors: [errMsg],
              warnings: [],
              summary: s,
            },
            error: errMsg,
          };
        }
      }
    }

    const rolledBackIds: string[] = [];
    let lastRes: PatchApplyResponse | null = null;
    for (let k = stack.length - 1; k >= idx; k--) {
      const target = stack[k];
      const res = await applyPatch({
        patch: target.inversePatch,
        workspaceDir: args.workspaceDir,
        session: args.session,
        options: {
          enforceBoardContainment: false,
          minClearanceMm: 0,
          skipCollisionCheck: true,
          ...(args.silkscreenOnly ? { silkscreenOnly: true } : {}),
        },
        recordUndo: false,
        recoveryBypassCapture: true,
      });
      lastRes = res;
      if (!res.ok) {
        return {
          ...res,
          rolledBackCheckpointIds: rolledBackIds,
          rolledBackCheckpointId: rolledBackIds[rolledBackIds.length - 1],
        };
      }
      stack.pop();
      rolledBackIds.push(target.id);
    }
    undoStacks.set(wsKey, stack);

    return {
      ...(lastRes!),
      rolledBackCheckpointIds: rolledBackIds,
      rolledBackCheckpointId: rolledBackIds[rolledBackIds.length - 1],
    };
  }

  function listUndoCheckpoints(workspaceDir?: string): Array<Omit<UndoCheckpoint, 'inversePatch'>> {
    const wsKey = normalizeWsKey(workspaceDir ?? svcOpts.defaultWorkspaceDir);
    return (undoStacks.get(wsKey) ?? [])
      .map(({ inversePatch: _inv, ...rest }) => rest)
      .reverse();
  }

  async function checkLanding(workspaceDir?:string,session?:string,acknowledge?:string) {
    const ws=workspaceDir??svcOpts.defaultWorkspaceDir;
    if (!ws) throw new Error('缺少工程目录');
    return lock(async()=>{
      const {scene}=await captureLiveSceneUnlocked(session,{workspaceDir:ws});
      return reconcileLanding(ws,scene,acknowledge)??{status:'clear' as const};
    });
  }

  async function checkBeforeWrite(session:string,workspaceDir?:string) {
    const ws=workspaceDir??svcOpts.defaultWorkspaceDir;
    if (hasLandingChecks(ws)) requireLandingResolved(ws,(await captureLiveSceneUnlocked(session,{workspaceDir:ws})).scene);
  }
  async function runNativeOp(args: {
    op: NativePcbOpInput;
    workspaceDir?: string;
    session?: string;
  }): Promise<Record<string, unknown>> {
    const picked = await pickSinglePcbSession(
      cli,
      args.session,
      args.workspaceDir ?? svcOpts.defaultWorkspaceDir,
    );
    const script = await readFile(new URL('applyNativeOps.iife.js', scriptsBase), 'utf8');
    const code = script + '\nreturn await piLayout.applyNativeOps(eda, __CLI__.args);';
    const opPayload: NativePcbOpInput = { ...args.op };
    if (opPayload.action === 'export') {
      const trustedWs = args.workspaceDir ?? svcOpts.defaultWorkspaceDir;
      requireState(trustedWs, 'export 缺少可信工程工作区路径');
      opPayload.outputDir = resolveSafeExportDir(trustedWs, opPayload.outputDir);
      if (opPayload.fileName !== undefined) {
        const fn = opPayload.fileName.trim();
        requireState(
          fn.length > 0 && fn !== '.' && fn !== '..' && !fn.includes('..') && SAFE_EXPORT_FILENAME_RE.test(fn),
          `安全拦截：非法导出文件名：禁止路径分隔符、.. 及 <>:"|?* 字符（"${fn}"）`,
        );
        opPayload.fileName = fn;
      }
    }
    const result = (await lock(async () => {
      if (opPayload.action==='import_changes') await checkBeforeWrite(picked.id,args.workspaceDir);
      const invokeOnce = () =>
        cli.callCliCommand(
          'invoke',
          { session: picked.id, code, args: opPayload, timeout: 45000 },
          45000,
        ) as Promise<Record<string, unknown>>;
      try {
        return await invokeOnce();
      } catch (err) {
        if (!isNoPcbOpenError(err)) throw err;
        const ens = await ensureLivePcbTabActive(cli, picked.id, {
          allowCreate: opPayload.action === 'import_changes',
          schematicUuid: opPayload.schematicUuid,
        });
        if (!ens.ok) throw err;
        const retried = await invokeOnce();
        const extraWarn = ens.created
          ? `已自动新建并打开工程 PCB 文档 (${ens.pcbUuid ?? 'unknown'})`
          : ens.switched
            ? `已自动从当前标签页切回 PCB 画布 (${ens.pcbUuid ?? 'unknown'})`
            : '';
        if (extraWarn && retried && typeof retried === 'object') {
          const prevW = Array.isArray(retried.warnings) ? retried.warnings : [];
          return { ...retried, warnings: [extraWarn, ...prevW] };
        }
        return retried;
      }
    })) as Record<string, unknown>;
    if (
      opPayload.action === 'export' &&
      result &&
      result.needsHostSave === true &&
      typeof result.fileBase64 === 'string' &&
      opPayload.outputDir
    ) {
      const rawName =
        (typeof opPayload.fileName === 'string' && opPayload.fileName.trim()) ||
        (typeof result.fileName === 'string' && result.fileName.trim()) ||
        `${opPayload.exportKind ?? 'export'}.bin`;
      const safeFileName = path.basename(rawName).replace(/[\x00-\x1f/\\<>:"|?*]/g, '_');
      requireState(
        safeFileName.length > 0 &&
          safeFileName !== '.' &&
          safeFileName !== '..' &&
          !safeFileName.includes('..') &&
          SAFE_EXPORT_FILENAME_RE.test(safeFileName),
        `非法导出文件名：禁止路径分隔符、.. 及 <>:"|?* 字符（"${rawName}"）`,
      );
      const fullPath = path.join(opPayload.outputDir, safeFileName);
      const relCheck = path.relative(opPayload.outputDir, fullPath);
      requireState(!relCheck.startsWith('..') && !path.isAbsolute(relCheck), '安全拦截：导出目标路径越界');
      fs.mkdirSync(opPayload.outputDir, { recursive: true });
      const buf = Buffer.from(result.fileBase64, 'base64');
      fs.writeFileSync(fullPath, buf);
      result.savedPath = fullPath;
      result.savedBy = 'host_fs';
      if (typeof result.size !== 'number') result.size = buf.length;
      delete result.fileBase64;
      delete result.needsHostSave;
    }
    return {
      session: picked.id,
      title: picked.title,
      ...(result ?? {}),
    };
  }

  /**
   * Progressive EasyEDA Pro CLI `doc` discovery (`doc.api` / `doc.format`),
   * enforcing `easyeda-cli-skill` progressive-disclosure guards against full-namespace dumps.
   */
  async function runCliDoc(args: {
    target?: 'api' | 'format';
    search?: string;
    className?: string;
    methodName?: string;
  }): Promise<Record<string, unknown>> {
    const target = args.target === 'format' ? 'format' : 'api';
    const search = typeof args.search === 'string' ? args.search.trim() : '';
    const className = typeof args.className === 'string' ? args.className.trim() : '';
    const methodName = typeof args.methodName === 'string' ? args.methodName.trim() : '';

    if (!search && !className) {
      throw new Error(
        '渐进查询守则拦截：严禁无参数全量导出 doc 命名空间（超 60KB）。请传 doc_search（关键词检索）或 doc_class（指定类名）！',
      );
    }
    if (search && (className || methodName)) {
      throw new Error('渐进查询守则：doc_search 与 doc_class/doc_method 互斥，请先 search 再按 class_name 细查');
    }
    if (methodName && !className) {
      throw new Error('指定 doc_method 时必须同时提供 doc_class');
    }
    if (search && (search.length < 2 || !SAFE_DOC_SEARCH_RE.test(search))) {
      throw new Error(`非法 doc_search 关键词："${search}"（须至少 2 个字母数字开头字符，禁止以 - 开头或通配符）`);
    }
    if (className && !SAFE_DOC_IDENT_RE.test(className)) {
      throw new Error(`非法 doc_class："${className}"`);
    }
    if (methodName && !SAFE_DOC_IDENT_RE.test(methodName)) {
      throw new Error(`非法 doc_method："${methodName}"`);
    }

    const input: Record<string, unknown> = {};
    if (search) input.search = search;
    if (className) input.className = className;
    if (methodName) input.methodName = methodName;

    const raw = await cli.callCliCommand(target === 'format' ? 'doc.format' : 'doc.api', input, 15000);
    const serialized = JSON.stringify(raw ?? {});
    if (serialized.length > MAX_CLI_DOC_CHARS) {
      return {
        ok: true,
        target,
        query: input,
        truncated: true,
        total_chars: serialized.length,
        hint: '返回体积过大已截断；请使用更窄的 doc_class + doc_method 渐进查询',
        preview: serialized.slice(0, MAX_CLI_DOC_CHARS),
      };
    }
    return {
      ok: true,
      target,
      query: input,
      doc: raw,
    };
  }

  /**
   * Guarded EasyEDA Pro live CLI JS execution (`invoke`), wrapped in Canvas Mutex +
   * automatic command-group transaction (unless `readOnly`) + role-scoped anti-bypass checks.
   */
  async function runCliScript(args: {
    script: string;
    params?: Record<string, unknown>;
    session?: string;
    workspaceDir?: string;
    callerRole?: string;
    readOnly?: boolean;
    noCommandGroup?: boolean;
    timeoutMs?: number;
  }): Promise<Record<string, unknown>> {
    const normalizedScript = normalizeCliScriptBody(args.script);
    const audit = auditCliScriptSource(normalizedScript, {
      callerRole: args.callerRole,
      readOnly: args.readOnly,
    });
    if (!audit.ok) {
      throw new Error(audit.error);
    }
    const picked = await pickSinglePcbSession(
      cli,
      args.session,
      args.workspaceDir ?? svcOpts.defaultWorkspaceDir,
    );
    const timeoutMs = Math.max(2000, Math.min(45000, Math.round(args.timeoutMs ?? 20000)));
    const wrapTx = args.readOnly !== true && args.noCommandGroup !== true;
    const isReadOnly = args.readOnly === true;
    // Runtime Proxy enforces universal host/sandbox/project-deletion safety floors and optional
    // `readOnly` mode, while keeping the full EasyEDA Pro API surface open for rapid live tweaks
    // and Library 5 RAG JS scripts.
    // Strict mode + sibling factory scope guarantees user script NEVER closes over `__rawEda`,
    // `__CLI__`, `__groupId`, or global `this`.
    const wrappedCode = `
'use strict';
const __runner = (function(__CLI__) {
  return async (eda, args) => {
${normalizedScript}
  };
})(undefined);
return await (async (__rawEda, __userArgs) => {
  const __isReadOnly = ${isReadOnly ? 'true' : 'false'};
  const __useGroup = ${wrapTx ? 'true' : 'false'};
  const __READ_METHOD_RE = /^(get|find|list|is|has|check|query|read|zoom|calculate|getState_)/i;
  const __WRITE_METHOD_RE = /^(create|modify|delete|remove|move|rotate|update|add|set|clear|paste|rebuild|import|save|done|setState_|autoRouting|startAutoRouting)/i;
  const __ALWAYS_BLOCKED_METHODS = new Set(['beginCommandGroup', 'commitCommandGroup', 'rollbackCommandGroup']);
  const __FLUSH_GROUP_EDITOR_METHODS = new Set(['closeDocument', 'openDocument', 'openDocumentByUuid', 'switchDocument', 'activateDocument']);
  let __groupId = null;
  let __groupOriginDocUuid = null;
  let __didMutate = false;
  let __usedRawCopperCreate = false;

  const __ensureOriginDocForGroup = async (originUuid) => {
    if (!originUuid) return null;
    if (!__rawEda || !__rawEda.dmt_SelectControl || typeof __rawEda.dmt_SelectControl.getCurrentDocumentInfo !== 'function') {
      return null;
    }
    try {
      const cur = await __rawEda.dmt_SelectControl.getCurrentDocumentInfo();
      const curUuid = cur && typeof cur.uuid === 'string' ? cur.uuid.trim() : '';
      if (curUuid && curUuid !== originUuid) {
        if (__rawEda.dmt_EditorControl && typeof __rawEda.dmt_EditorControl.openDocument === 'function') {
          const openRes = await __rawEda.dmt_EditorControl.openDocument(originUuid).catch(() => undefined);
          if (typeof openRes === 'string' && openRes.trim() && typeof __rawEda.dmt_EditorControl.activateDocument === 'function') {
            await __rawEda.dmt_EditorControl.activateDocument(openRes.trim()).catch(() => {});
          }
          if (typeof __rawEda.dmt_EditorControl.waitForDocumentReady === 'function') {
            await __rawEda.dmt_EditorControl.waitForDocumentReady(originUuid, 5000).catch(() => {});
          }
          return curUuid;
        }
      }
    } catch {}
    return null;
  };

  const __restoreDoc = async (docUuid) => {
    if (!docUuid || !__rawEda || !__rawEda.dmt_EditorControl || typeof __rawEda.dmt_EditorControl.openDocument !== 'function') return;
    try {
      const res = await __rawEda.dmt_EditorControl.openDocument(docUuid).catch(() => undefined);
      if (typeof res === 'string' && res.trim() && typeof __rawEda.dmt_EditorControl.activateDocument === 'function') {
        await __rawEda.dmt_EditorControl.activateDocument(res.trim()).catch(() => {});
      }
    } catch {}
  };

  const __commitActiveGroup = async () => {
    if (!__groupId) return true;
    const gid = __groupId;
    const originUuid = __groupOriginDocUuid;
    __groupId = null;
    __groupOriginDocUuid = null;
    const prevUuid = await __ensureOriginDocForGroup(originUuid);
    try {
      if (__rawEda && __rawEda.pcb_Document && typeof __rawEda.pcb_Document.commitCommandGroup === 'function') {
        const ok = await __rawEda.pcb_Document.commitCommandGroup(gid);
        return ok !== false;
      }
      return true;
    } finally {
      if (prevUuid) await __restoreDoc(prevUuid);
    }
  };

  const __rollbackActiveGroup = async () => {
    if (!__groupId) return;
    const gid = __groupId;
    const originUuid = __groupOriginDocUuid;
    __groupId = null;
    __groupOriginDocUuid = null;
    const prevUuid = await __ensureOriginDocForGroup(originUuid);
    try {
      if (__rawEda && __rawEda.pcb_Document && typeof __rawEda.pcb_Document.rollbackCommandGroup === 'function') {
        try { await __rawEda.pcb_Document.rollbackCommandGroup(gid); } catch {}
      }
    } finally {
      if (prevUuid) await __restoreDoc(prevUuid);
    }
  };

  const __proxyToTarget = new WeakMap();

  const __unwrapArg = (val) => {
    if (!val || typeof val !== 'object') return val;
    if (__proxyToTarget.has(val)) return __proxyToTarget.get(val);
    if (Array.isArray(val)) return val.map(__unwrapArg);
    return val;
  };

  const __unwrapResult = (val, seen = new WeakSet()) => {
    if (!val || typeof val !== 'object') return val;
    if (__proxyToTarget.has(val)) return __proxyToTarget.get(val);
    if (seen.has(val)) return val;
    seen.add(val);
    if (Array.isArray(val)) return val.map((item) => __unwrapResult(item, seen));
    const proto = Object.getPrototypeOf(val);
    if (proto === Object.prototype || proto === null) {
      let changed = false;
      const out = {};
      for (const k of Object.keys(val)) {
        const next = __unwrapResult(val[k], seen);
        if (next !== val[k]) changed = true;
        out[k] = next;
      }
      return changed ? out : val;
    }
    return val;
  };

  const __hasMutablePrimitiveApi = (obj) => {
    if (typeof obj.done === 'function') return true;
    for (let cur = obj, depth = 0; cur && cur !== Object.prototype && depth < 4; cur = Object.getPrototypeOf(cur), depth++) {
      const names = Object.getOwnPropertyNames(cur);
      for (let i = 0; i < names.length; i++) {
        if (/^setState_/i.test(names[i]) && typeof obj[names[i]] === 'function') return true;
      }
    }
    return false;
  };

  const __wrapPrimitive = (nsName, val) => {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map((item) => __wrapPrimitive(nsName, item));
    if (__proxyToTarget.has(val)) return val;
    if (__isReadOnly) {
      const roProxy = new Proxy(val, {
        get(target, prop) {
          if (typeof prop === 'string' && (__WRITE_METHOD_RE.test(prop) || prop === 'done')) {
            return () => { throw new Error('运行时权限拦截：只读模式禁止调用图元写方法 ' + prop); };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      __proxyToTarget.set(roProxy, val);
      return roProxy;
    }
    if (!__hasMutablePrimitiveApi(val)) return val;
    const rwProxy = new Proxy(val, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        if (typeof prop === 'string' && (__WRITE_METHOD_RE.test(prop) || prop === 'done')) {
          return (...mArgs) => {
            __didMutate = true;
            const ret = v.apply(target, mArgs.map(__unwrapArg));
            return ret === target ? rwProxy : ret;
          };
        }
        return (...mArgs) => {
          const ret = v.apply(target, mArgs.map(__unwrapArg));
          return ret === target ? rwProxy : ret;
        };
      },
    });
    __proxyToTarget.set(rwProxy, val);
    return rwProxy;
  };

  const __guardNamespace = (nsName, nsObj) => {
    if (!nsObj || typeof nsObj !== 'object') return nsObj;
    return new Proxy(nsObj, {
      get(target, prop) {
        const method = String(prop);
        const orig = Reflect.get(target, prop, target);
        if (typeof orig !== 'function') return orig;
        return async (...callArgs) => {
          if (__ALWAYS_BLOCKED_METHODS.has(method)) {
            throw new Error('运行时安全拦截：禁止手动调用事务方法 ' + nsName + '.' + method);
          }
          if (nsName === 'sys_FileSystem' && /^(save|write|delete|remove)/i.test(method)) {
            throw new Error('运行时安全拦截：禁止绕过导出边界调用 ' + nsName + '.' + method);
          }
          if ((nsName === 'dmt_Project' || nsName === 'dmt_Board') && /^(delete|remove)/i.test(method)) {
            throw new Error('运行时安全拦截：禁止删除工程或板文档 ' + nsName + '.' + method);
          }
          if (__isReadOnly && !__READ_METHOD_RE.test(method)) {
            throw new Error('运行时权限拦截：只读模式禁止调用 ' + nsName + '.' + method);
          }
          if (!__isReadOnly && __WRITE_METHOD_RE.test(method)) {
            __didMutate = true;
          }
          if (/^pcb_Primitive(?:Line|Via)$/i.test(nsName) && method === 'create') {
            __usedRawCopperCreate = true;
          }
          // Flush active command group BEFORE save(), closeDocument(), or document/tab switch
          // so EasyEDA Pro never leaks an uncommitted in-memory transaction across canvases!
          if (__groupId && ((nsName === 'pcb_Document' && method === 'save') || (nsName === 'dmt_EditorControl' && __FLUSH_GROUP_EDITOR_METHODS.has(method)))) {
            await __commitActiveGroup();
          }
          const unwrappedArgs = callArgs.map(__unwrapArg);
          let out;
          try {
            out = await orig.apply(target, unwrappedArgs);
          } catch (callErr) {
            const callMsg = callErr instanceof Error ? callErr.message : String(callErr ?? '');
            const isNullMap =
              nsName.startsWith('pcb_Primitive') &&
              (method === 'getAll' || method === 'getAllPrimitiveId') &&
              /Cannot read properties of null.*map|reading 'map'/i.test(callMsg);
            if (!isNullMap) throw callErr;
            await new Promise((r) => setTimeout(r, 250));
            if (__rawEda && __rawEda.dmt_SelectControl && typeof __rawEda.dmt_SelectControl.getCurrentDocumentInfo === 'function') {
              await __rawEda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => {});
            }
            try {
              out = await orig.apply(target, unwrappedArgs);
            } catch (retryErr) {
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr ?? '');
              throw new Error(
                'EasyEDA Pro 图元缓存暂未就绪（' + nsName + '.' + method + ' 自动重试 1 次仍抛出 null.map；常见于刚铺铜/切换标签页瞬间，请稍后重试或改用 eda.pcb_Primitive.findPrimitives）：' + retryMsg,
              );
            }
          }
          return __wrapPrimitive(nsName, out);
        };
      },
    });
  };

  const __guardedEda = new Proxy(__rawEda, {
    get(target, prop) {
      const ns = String(prop);
      const val = Reflect.get(target, prop, target);
      return __guardNamespace(ns, val);
    },
  });

  let __isPcbDocNow = false;
  let __originDocUuidNow = null;
  if (__useGroup && __rawEda && __rawEda.dmt_SelectControl && typeof __rawEda.dmt_SelectControl.getCurrentDocumentInfo === 'function') {
    try {
      const __docNow = await __rawEda.dmt_SelectControl.getCurrentDocumentInfo();
      __isPcbDocNow = Number(__docNow && __docNow.documentType) === 3;
      if (__isPcbDocNow && __docNow && typeof __docNow.uuid === 'string' && __docNow.uuid.trim()) {
        __originDocUuidNow = __docNow.uuid.trim();
      }
    } catch {}
  } else {
    __isPcbDocNow = true;
  }
  if (__useGroup && __isPcbDocNow && __rawEda && __rawEda.pcb_Document && typeof __rawEda.pcb_Document.beginCommandGroup === 'function') {
    const __cg = await __rawEda.pcb_Document.beginCommandGroup('eda_pcb_cli_script');
    __groupId = typeof __cg === 'string' ? __cg : (__cg && typeof __cg.groupId === 'string' ? __cg.groupId : null);
    if (__groupId) __groupOriginDocUuid = __originDocUuidNow;
  }
  try {
    const __res = await __runner(__guardedEda, __userArgs);
    if (__groupId) {
      const __committed = await __commitActiveGroup();
      if (!__committed) {
        throw new Error('CLI 脚本命令组提交失败（commitCommandGroup 返回 false）');
      }
    }
    const __safeRes = __res === undefined ? null : __unwrapResult(__res);
    const __out = { ok: true, value: __safeRes, didMutate: __didMutate };
    if (__usedRawCopperCreate) {
      __out.route_explicit_hint =
        '提示：检测到 cli_script 直接调用了原生铜皮创建 API（pcb_PrimitiveLine.create / pcb_PrimitiveVia.create）。建议优先改用 eda_pcb_tool_run(mode="tool", tool_id="route.edit_explicit")，自带 localDifftest 短路与自封锁门禁及可回滚事务。';
    }
    return __out;
  } catch (err) {
    await __rollbackActiveGroup();
    throw err;
  }
})(eda, (__CLI__ && __CLI__.args) || {});
`;
    const { value: result, recoveredLeakedGroupId } = await lock(
      async () => {
        if (!isReadOnly) await checkBeforeWrite(picked.id,args.workspaceDir);
        return invokeWriteWithLeakedGroupRecovery(picked.id, 'runCliScript', () =>
          cli.callCliCommand(
            'invoke',
            {
              session: picked.id,
              code: wrappedCode,
              args: args.params ?? {},
              timeout: timeoutMs,
            },
            timeoutMs,
          ) as Promise<Record<string, unknown>>,
        );
      },
      {
        operation: isReadOnly ? 'cli_script_readonly' : 'cli_script_write',
        acquireTimeoutMs: isReadOnly ? 12_000 : 20_000,
      },
    );
    const didMutate =
      result && typeof result === 'object' && 'didMutate' in result
        ? Boolean(result.didMutate)
        : undefined;
    const routeExplicitHint =
      result && typeof result === 'object' && typeof result.route_explicit_hint === 'string'
        ? result.route_explicit_hint
        : undefined;
    return {
      ok: true,
      session: picked.id,
      title: picked.title,
      ...(didMutate !== undefined ? { didMutate } : {}),
      ...(routeExplicitHint ? { route_explicit_hint: routeExplicitHint } : {}),
      ...(recoveredLeakedGroupId ? { recovered_leaked_command_group: recoveredLeakedGroupId } : {}),
      result,
    };
  }

  function recordProblemAttempt(args: {
    workspaceDir?: string;
    stage: string;
    category: string;
    refs?: readonly string[];
    nets?: readonly string[];
    metric: number;
    summary?: string;
    maxStrikes?: number;
  }): CircuitBreakerEntry {
    return circuitBreaker.recordAttempt({
      ...args,
      workspaceKey: normalizeWsKey(args.workspaceDir ?? svcOpts.defaultWorkspaceDir),
    });
  }

  function getCircuitBreakerStatus(workspaceDir?: string): CircuitBreakerEntry[] {
    return circuitBreaker.getStatus(normalizeWsKey(workspaceDir ?? svcOpts.defaultWorkspaceDir));
  }

  function resetCircuitBreaker(workspaceDir?: string, fingerprint?: string): void {
    circuitBreaker.reset(normalizeWsKey(workspaceDir ?? svcOpts.defaultWorkspaceDir), fingerprint);
  }

  return {
    captureLiveScene,
    checkLanding,
    resolveLockedRefs,
    dryRunPatch,
    applyPatch,
    undoCheckpoint,
    listUndoCheckpoints,
    runNativeOp,
    runCliDoc,
    runCliScript,
    recordProblemAttempt,
    getCircuitBreakerStatus,
    resetCircuitBreaker,
  };
}

export type PcbPatchService = ReturnType<typeof createPcbPatchService>;
