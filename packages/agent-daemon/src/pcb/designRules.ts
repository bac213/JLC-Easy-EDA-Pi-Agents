/**
 * Unified PCB Effective Design Rules (`EffectiveDesignRules`).
 *
 * Bridges live EasyEDA Pro DRC rules (`Scene.editorRules`, cached to `.eda-agent/pcb-editor-rules.json`)
 * and project-level `.eda-agent/pcb-constraints.yaml` into ONE monotonic hard floor shared by:
 *   - Stage 1 local block synthesis & preview routing (`blockSynthesizer.ts`, `blockDelivery.ts`)
 *   - Stage 2 macro packing, joint escape & power/return trials (`jointEscape.ts`, `powerReturnTrial.ts`, `sandboxController.ts`)
 *   - Stage 3 live routing, rework & drafting rulers (`patchBuilders.ts`, `regionRework.ts`, `draftingRulers.ts`)
 *   - Offline patch validation (`validatePcbPatchOffline` in `pcbPatch.ts`)
 *
 * Prevents rule drift where an agent routes with `0.10mm` tracks or `0.20/0.40mm` vias while the live
 * EasyEDA DRC deck enforces `0.127mm` / `0.30/0.50mm`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PcbConstraints } from '@eda-pi/protocol';
import type { EditorDesignRules, Scene } from './scene.js';

export const PCB_EDITOR_RULES_CACHE_REL = '.eda-agent/pcb-editor-rules.json';

export interface EffectiveDesignRules {
  minTrackWidthMm: number;
  defaultTrackWidthMm: number;
  maxTrackWidthMm: number;
  minViaHoleMm: number;
  defaultViaHoleMm: number;
  minViaDiameterMm: number;
  defaultViaDiameterMm: number;
  minClearanceMm: number;
  defaultClearanceMm: number;
  boardOutlineClearanceMm: number;
  hasEditorRules: boolean;
  editorRules?: EditorDesignRules;
  rulesDigest: string;
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;
const posFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

export function saveEditorRulesCache(workspaceDir: string | undefined, editorRules: EditorDesignRules | undefined): void {
  if (!workspaceDir || !editorRules) return;
  try {
    const dest = path.join(workspaceDir, PCB_EDITOR_RULES_CACHE_REL);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = `${dest}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(editorRules, null, 2), 'utf8');
      fs.renameSync(temp, dest);
    } finally {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    }
  } catch {
    // Best-effort cache write; never fail scene capture or offline verification.
  }
}

export function readEditorRulesCache(workspaceDir: string | undefined): EditorDesignRules | undefined {
  if (!workspaceDir) return undefined;
  try {
    const target = path.join(workspaceDir, PCB_EDITOR_RULES_CACHE_REL);
    if (!fs.existsSync(target)) return undefined;
    const raw = JSON.parse(fs.readFileSync(target, 'utf8')) as EditorDesignRules;
    if (!raw || typeof raw !== 'object') return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

function stableRulesPayload(rules: Omit<EffectiveDesignRules, 'rulesDigest'>) {
  return {
    minTrackWidthMm: rules.minTrackWidthMm,
    defaultTrackWidthMm: rules.defaultTrackWidthMm,
    maxTrackWidthMm: rules.maxTrackWidthMm,
    minViaHoleMm: rules.minViaHoleMm,
    defaultViaHoleMm: rules.defaultViaHoleMm,
    minViaDiameterMm: rules.minViaDiameterMm,
    defaultViaDiameterMm: rules.defaultViaDiameterMm,
    minClearanceMm: rules.minClearanceMm,
    defaultClearanceMm: rules.defaultClearanceMm,
    boardOutlineClearanceMm: rules.boardOutlineClearanceMm,
    hasEditorRules: rules.hasEditorRules,
  };
}

/**
 * Resolve the single unified hard design-rule floor from live `scene.editorRules`,
 * cached `.eda-agent/pcb-editor-rules.json`, and `pcb-constraints.yaml`.
 */
export function resolveEffectiveDesignRules(
  scene?: Pick<Scene, 'editorRules'> | null,
  constraints?: PcbConstraints | null,
  workspaceDir?: string,
): EffectiveDesignRules {
  const ed = scene?.editorRules ?? readEditorRulesCache(workspaceDir);
  const hasEditorRules = Boolean(
    ed &&
      (posFinite(ed.minTrackWidthMm) ||
        posFinite(ed.minViaHoleMm) ||
        posFinite(ed.minViaDiameterMm) ||
        posFinite(ed.minClearanceMm) ||
        posFinite(ed.boardOutlineClearanceMm)),
  );

  const minTrackWidthMm = r4(Math.max(0.08, posFinite(ed?.minTrackWidthMm) ?? 0.08));
  const maxTrackWidthMm = r4(Math.max(minTrackWidthMm, Math.min(20, posFinite(ed?.maxTrackWidthMm) ?? 20)));
  const defaultTrackWidthMm = r4(
    Math.min(maxTrackWidthMm, Math.max(minTrackWidthMm, posFinite(ed?.defaultTrackWidthMm) ?? 0.15)),
  );

  const minViaHoleMm = r4(Math.max(0.1, posFinite(ed?.minViaHoleMm) ?? 0.1));
  const minViaDiameterMm = r4(Math.max(minViaHoleMm + 0.1, posFinite(ed?.minViaDiameterMm) ?? 0.2));

  const cViaHole = posFinite(constraints?.default_via_hole_mm);
  const cViaDiam = posFinite(constraints?.default_via_diameter_mm);
  const defaultViaHoleMm = r4(Math.max(minViaHoleMm, cViaHole ?? posFinite(ed?.defaultViaHoleMm) ?? 0.3));
  const defaultViaDiameterMm = r4(
    Math.max(minViaDiameterMm, defaultViaHoleMm + 0.1, cViaDiam ?? posFinite(ed?.defaultViaDiameterMm) ?? 0.6),
  );

  const minClearanceMm = r4(Math.max(0.08, posFinite(ed?.minClearanceMm) ?? 0.08));
  const defaultClearanceMm = r4(Math.max(minClearanceMm, 0.15));
  const boardOutlineClearanceMm = r4(Math.max(0.2, posFinite(ed?.boardOutlineClearanceMm) ?? 0.3));

  const base: Omit<EffectiveDesignRules, 'rulesDigest'> = {
    minTrackWidthMm,
    defaultTrackWidthMm,
    maxTrackWidthMm,
    minViaHoleMm,
    defaultViaHoleMm,
    minViaDiameterMm,
    defaultViaDiameterMm,
    minClearanceMm,
    defaultClearanceMm,
    boardOutlineClearanceMm,
    hasEditorRules,
    ...(ed ? { editorRules: ed } : {}),
  };
  const rulesDigest = crypto
    .createHash('sha256')
    .update(JSON.stringify(stableRulesPayload(base)))
    .digest('hex')
    .slice(0, 16);

  return { ...base, rulesDigest };
}

/**
 * Validate caller-supplied routing scalar/map parameters against the active editor hard floor.
 * Throws a clear, actionable Chinese error if the caller tries to undercut active EasyEDA DRC rules.
 */
export function assertCallerRoutingParamsRespectRules(
  params: {
    track_width_mm?: unknown;
    clearance_mm?: unknown;
    via_hole_mm?: unknown;
    via_diameter_mm?: unknown;
    net_widths_mm?: Record<string, number> | null;
    net_clearances_mm?: Record<string, number> | null;
    net_via_holes_mm?: Record<string, number> | null;
    net_via_diameters_mm?: Record<string, number> | null;
    allow_rule_under_editor?: unknown;
  },
  rules: EffectiveDesignRules,
): void {
  if (!rules.hasEditorRules || params.allow_rule_under_editor === true) return;
  const eps = 1e-4;
  const violations: string[] = [];

  const tw = posFinite(params.track_width_mm);
  if (tw !== undefined && tw + eps < rules.minTrackWidthMm) {
    violations.push(`track_width_mm=${tw}mm < 实板最小线宽 ${rules.minTrackWidthMm}mm`);
  }
  const cl = posFinite(params.clearance_mm);
  if (cl !== undefined && cl + eps < rules.minClearanceMm) {
    violations.push(`clearance_mm=${cl}mm < 实板最小间距 ${rules.minClearanceMm}mm`);
  }
  const vh = posFinite(params.via_hole_mm);
  if (vh !== undefined && vh + eps < rules.minViaHoleMm) {
    violations.push(`via_hole_mm=${vh}mm < 实板最小过孔孔径 ${rules.minViaHoleMm}mm`);
  }
  const vd = posFinite(params.via_diameter_mm);
  if (vd !== undefined && vd + eps < rules.minViaDiameterMm) {
    violations.push(`via_diameter_mm=${vd}mm < 实板最小过孔外径 ${rules.minViaDiameterMm}mm`);
  }
  for (const [net, v] of Object.entries(params.net_widths_mm ?? {})) {
    if (Number.isFinite(v) && v + eps < rules.minTrackWidthMm) {
      violations.push(`net_widths_mm[${net}]=${v}mm < 实板最小线宽 ${rules.minTrackWidthMm}mm`);
    }
  }
  for (const [net, v] of Object.entries(params.net_clearances_mm ?? {})) {
    if (Number.isFinite(v) && v + eps < rules.minClearanceMm) {
      violations.push(`net_clearances_mm[${net}]=${v}mm < 实板最小间距 ${rules.minClearanceMm}mm`);
    }
  }
  for (const [net, v] of Object.entries(params.net_via_holes_mm ?? {})) {
    if (Number.isFinite(v) && v + eps < rules.minViaHoleMm) {
      violations.push(`net_via_holes_mm[${net}]=${v}mm < 实板最小过孔孔径 ${rules.minViaHoleMm}mm`);
    }
  }
  for (const [net, v] of Object.entries(params.net_via_diameters_mm ?? {})) {
    if (Number.isFinite(v) && v + eps < rules.minViaDiameterMm) {
      violations.push(`net_via_diameters_mm[${net}]=${v}mm < 实板最小过孔外径 ${rules.minViaDiameterMm}mm`);
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `参数低于当前实板生效设计规则（禁止制造批量 DRC 错误）：${violations.slice(0, 6).join('；')}。请调大走线/过孔参数至规则底线以上，或先在嘉立创 EDA 中更新 DRC 规则后再试。`,
    );
  }
}

export interface PatchRuleCheckResult {
  ok: boolean;
  violations: string[];
  violatingTrackNets: string[];
  violatingViaNets: string[];
}

/**
 * Offline rule-floor gate on concrete `PcbPatch` primitives (`addTracks`, `addVias`, `modifyVias`).
 */
export function checkPatchAgainstDesignRules(
  patch: {
    addTracks?: ReadonlyArray<{ net?: string; widthMm: number }>;
    addVias?: ReadonlyArray<{ net?: string; holeMm: number; diameterMm: number }>;
    modifyVias?: ReadonlyArray<{ id?: string; net?: string; holeMm: number; diameterMm: number }>;
  },
  rules: EffectiveDesignRules,
  opts?: { allowRuleUnderEditor?: boolean },
): PatchRuleCheckResult {
  if (!rules.hasEditorRules || opts?.allowRuleUnderEditor === true) {
    return { ok: true, violations: [], violatingTrackNets: [], violatingViaNets: [] };
  }
  const eps = 1e-4;
  const violations: string[] = [];
  const trackNets = new Set<string>();
  const viaNets = new Set<string>();

  for (let i = 0; i < (patch.addTracks ?? []).length; i++) {
    const tr = patch.addTracks![i];
    if (!tr || !Number.isFinite(tr.widthMm)) continue;
    if (tr.widthMm + eps < rules.minTrackWidthMm) {
      if (tr.net) trackNets.add(tr.net);
      if (violations.length < 12) {
        violations.push(
          `违反实板设计规则：addTracks[${i}] (${tr.net ?? '?'}) 线宽 ${tr.widthMm.toFixed(3)} mm < 编辑器最小线宽 ${rules.minTrackWidthMm.toFixed(3)} mm`,
        );
      }
    }
  }
  for (let i = 0; i < (patch.addVias ?? []).length; i++) {
    const v = patch.addVias![i];
    if (!v || !Number.isFinite(v.holeMm) || !Number.isFinite(v.diameterMm)) continue;
    if (v.holeMm + eps < rules.minViaHoleMm || v.diameterMm + eps < rules.minViaDiameterMm) {
      if (v.net) viaNets.add(v.net);
      if (violations.length < 12) {
        violations.push(
          `违反实板设计规则：addVias[${i}] (${v.net ?? '?'}) 过孔 ${v.holeMm.toFixed(3)}/${v.diameterMm.toFixed(3)} mm < 编辑器最小过孔 ${rules.minViaHoleMm.toFixed(3)}/${rules.minViaDiameterMm.toFixed(3)} mm`,
        );
      }
    }
  }
  for (let i = 0; i < (patch.modifyVias ?? []).length; i++) {
    const mv = patch.modifyVias![i];
    if (!mv || !Number.isFinite(mv.holeMm) || !Number.isFinite(mv.diameterMm)) continue;
    if (mv.holeMm + eps < rules.minViaHoleMm || mv.diameterMm + eps < rules.minViaDiameterMm) {
      if (mv.net) viaNets.add(mv.net);
      if (violations.length < 12) {
        violations.push(
          `违反实板设计规则：modifyVias[${i}] (${mv.id ?? '?'}) 过孔 ${mv.holeMm.toFixed(3)}/${mv.diameterMm.toFixed(3)} mm < 编辑器最小过孔 ${rules.minViaHoleMm.toFixed(3)}/${rules.minViaDiameterMm.toFixed(3)} mm`,
        );
      }
    }
  }
  return {
    ok: violations.length === 0,
    violations,
    violatingTrackNets: [...trackNets].sort(),
    violatingViaNets: [...viaNets].sort(),
  };
}
