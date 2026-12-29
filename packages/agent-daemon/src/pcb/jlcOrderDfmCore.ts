/**
 * JLC Order DFM Headless Core & Local JLC-DFM Rule Calibration Engine
 *
 * Adapted from the official EasyEDA Pro extension `easyeda/eext-jlc-order-dfm-checker`
 * (https://github.com/easyeda/eext-jlc-order-dfm-checker):
 *
 *   Copyright 2024 JLCEDA <support[#]lceda.cn>
 *   Licensed under the Apache License, Version 2.0 (the "License");
 *   you may not use this file except in compliance with the License.
 *   You may obtain a copy of the License at
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 * Modifications for `@eda-pi/agent-daemon`:
 * - Ported JLCPCB material standards (`FR4`, `HDI板`, `高频板`, `铝基板`, `铜基板` + English aliases),
 *   SMT standards (`economy` / `standard`), shared DFM thresholds, capsule/stadium pad-spacing
 *   geometry, and all 18 PCB DFM + 7 SMT DFM checks into a 100% deterministic, zero-GUI-dialog
 *   evaluator operating directly on captured `Scene` snapshots.
 * - Added 4 supplemental checks calibrated dynamically from a locally installed JLC-DFM
 *   `rule/dfm_rule_config.json` (falling back to an embedded snapshot when JLC-DFM is absent):
 *   `jlc_via_in_pad`, `jlc_acute_angle_and_stub`, `jlc_copper_to_edge`, and
 *   `jlc_assembly_and_ipc2152`.
 */
import type { Scene } from './scene.js';
import { type CheckResult, type PcbDfmResult, type SmtDfmResult, type SmtStandard, normalizeJlcMaterialName, JLC_MATERIAL_STANDARDS } from './jlc-dfm/standards.js';
import { nmToMm, round3 } from './jlc-dfm/geometry.js';
import { loadJlcDfmRuleCalibration } from './jlc-dfm/ruleCalibration.js';
import { type DfmScope, type JlcOrderDfmOptions, type JlcOrderDfmEvaluation, inferCopperLayerCount, extractScenePads, extractSceneVias, extractSceneTracks, extractScenePours } from './jlc-dfm/sceneExtract.js';
import { run18PcbChecks, runSilkscreenDfmChecks } from './jlc-dfm/pcbChecks.js';
import { run7SmtChecks, runSameNetPadSpacingCheck } from './jlc-dfm/smtChecks.js';
import { runSupplementalJlcDfmChecks } from './jlc-dfm/supplementalChecks.js';

export {
  type CheckResultType,
  type DfmSeverity,
  type ViolationCoord,
  type CheckResult,
  type PcbDfmResult,
  type SmtDfmResult,
  type SizeByLayers,
  type TraceSpecByCopper,
  type ViaSpec,
  type ViaSpecByLayers,
  type MaterialStandard,
  type SmtStandard,
  type SmtStandardConfig,
  type JlcMaterialKey,
  type JlcMaterialAlias,
  JLC_MATERIAL_ALIASES,
  normalizeJlcMaterialName,
  SHARED_DFM_STANDARDS,
  JLC_MATERIAL_STANDARDS,
  JLC_SUPPORTED_MATERIALS,
  SMT_STANDARDS,
  COMMON_PACKAGES,
  EIA_PACKAGE_SIZES,
  ITEM_DESCRIPTIONS,
  resolveMaxSize,
  resolveViaSpec,
  resolveSlotWithCopper,
  resolveMinTrace,
  resolveOuterCopper,
  isPackageSmaller,
  normalizeEiaPackage,
} from './jlc-dfm/standards.js';
export {
  type Point,
  type LineSegment,
  distance,
  pointToLineSegmentDistance,
  segmentDistance,
  lineToLineSegmentDistance,
  isPointOnLineSegment,
  calculatePadRingWidth,
  getBoundingCircleDiameter,
  areLinesParallel,
  parallelLineDistance,
} from './jlc-dfm/geometry.js';
export {
  type JlcDfmRuleBandMm,
  type JlcDfmRuleCalibration,
  EMBEDDED_JLC_DFM_RULE_CALIBRATION,
  loadJlcDfmRuleCalibration,
  ipc2152MinTraceWidthMm,
} from './jlc-dfm/ruleCalibration.js';
export {
  type DfmScope,
  type LiveDfmSilkText,
  type LiveDfmSilkLine,
  type LiveDfmCanvasMetadata,
  type JlcOrderDfmOptions,
  type JlcOrderDfmEvaluation,
} from './jlc-dfm/sceneExtract.js';
export { buildHeadlessJlcOrderDfmScript } from './jlc-dfm/liveProbeScript.js';

export function evaluateJlcOrderDfmOnScene(
  scene: Scene,
  options: JlcOrderDfmOptions = {},
): JlcOrderDfmEvaluation {
  const timestamp = Date.now();
  const scope: DfmScope =
    options.scope === 'electrical' || options.scope === 'silkscreen' ? options.scope : 'all';
  const material = normalizeJlcMaterialName(options.material);
  const standard = JLC_MATERIAL_STANDARDS[material];
  const layerCount = inferCopperLayerCount(scene, options.layer_count_override);
  const boardWidthMm = round3(nmToMm(Math.max(0, scene.board.maxXNm - scene.board.minXNm)));
  const boardHeightMm = round3(nmToMm(Math.max(0, scene.board.maxYNm - scene.board.minYNm)));
  const boardThicknessMm =
    typeof options.board_thickness_mm === 'number' && Number.isFinite(options.board_thickness_mm) && options.board_thickness_mm > 0
      ? options.board_thickness_mm
      : 1.6;
  const outerCopperOz =
    typeof options.outer_copper_oz === 'number' && Number.isFinite(options.outer_copper_oz) && options.outer_copper_oz > 0
      ? options.outer_copper_oz
      : (options.liveMetadata?.outerCopperOz ?? 1);
  const innerCopperOz =
    typeof options.inner_copper_oz === 'number' && Number.isFinite(options.inner_copper_oz) && options.inner_copper_oz > 0
      ? options.inner_copper_oz
      : (options.liveMetadata?.innerCopperOz ?? 0.5);

  const calibration = loadJlcDfmRuleCalibration({
    jlcDfmRulePath: options.jlcDfmRulePath,
    jlcDfmDir: options.jlcDfmDir,
  });

  const explicitEdgeRefs = new Set((options.edge_connector_refs ?? []).map((r) => r.trim().toUpperCase()));
  const pads = extractScenePads(scene, explicitEdgeRefs);
  const vias = extractSceneVias(scene, options.liveMetadata);

  // Silkscreen-only scope: fast dedicated JLC-DFM silkscreen gate (zero electrical/copper/SMT noise)
  if (scope === 'silkscreen') {
    const silkChecks = runSilkscreenDfmChecks(scene, pads, vias, calibration, options.liveMetadata, {
      strictBlockerOnCritical: true,
    });
    const silkErrors = silkChecks.filter((r) => r.result === 'error').length;
    const silkWarns = silkChecks.filter((r) => r.result === 'warning').length;
    return {
      timestamp,
      scope,
      material,
      layerCount,
      boardSizeMm: { width: boardWidthMm, height: boardHeightMm },
      boardThicknessMm,
      outerCopperOz,
      innerCopperOz,
      calibration,
      pcbResult: {
        timestamp,
        results: silkChecks,
        passed: silkErrors === 0,
        errorCount: silkErrors,
        warningCount: silkWarns,
      },
      supplementalResults: [],
    };
  }

  const tracks = extractSceneTracks(scene);
  const pours = extractScenePours(scene);

  const pcbChecks = run18PcbChecks(
    scene,
    material,
    standard,
    layerCount,
    boardWidthMm,
    boardHeightMm,
    boardThicknessMm,
    outerCopperOz,
    innerCopperOz,
    pads,
    vias,
    tracks,
    calibration,
    options.liveMetadata,
    scope,
  );

  const pcbErrors = pcbChecks.filter((r) => r.result === 'error').length;
  const pcbWarns = pcbChecks.filter((r) => r.result === 'warning').length;
  const pcbResult: PcbDfmResult = {
    timestamp,
    results: pcbChecks,
    passed: pcbErrors === 0,
    errorCount: pcbErrors,
    warningCount: pcbWarns,
  };

  let smtResult: SmtDfmResult | undefined;
  const includeSmt = options.include_smt !== false;
  const smtStdKey: SmtStandard = options.smt_standard === 'standard' ? 'standard' : 'economy';
  if (includeSmt) {
    const smtChecks = run7SmtChecks(
      scene,
      smtStdKey,
      layerCount,
      boardWidthMm,
      boardHeightMm,
      boardThicknessMm,
      pads,
    );
    const smtErrors = smtChecks.filter((r) => r.result === 'error').length;
    const smtWarns = smtChecks.filter((r) => r.result === 'warning').length;
    smtResult = {
      timestamp,
      standard: smtStdKey,
      results: smtChecks,
      passed: smtErrors === 0,
      errorCount: smtErrors,
      warningCount: smtWarns,
    };
  }

  let sameNetPadResult: CheckResult | undefined;
  if (
    typeof options.check_same_net_pad_spacing_mm === 'number' &&
    Number.isFinite(options.check_same_net_pad_spacing_mm) &&
    options.check_same_net_pad_spacing_mm > 0
  ) {
    sameNetPadResult = runSameNetPadSpacingCheck(pads, options.check_same_net_pad_spacing_mm);
  }

  const supplementalResults = runSupplementalJlcDfmChecks(
    scene,
    layerCount,
    outerCopperOz,
    innerCopperOz,
    pads,
    vias,
    tracks,
    pours,
    calibration,
    options,
  );

  return {
    timestamp,
    scope,
    ...(scope === 'electrical' ? { silkscreenDeferred: true } : {}),
    material,
    layerCount,
    boardSizeMm: { width: boardWidthMm, height: boardHeightMm },
    boardThicknessMm,
    outerCopperOz,
    innerCopperOz,
    ...(includeSmt ? { smtStandard: smtStdKey } : {}),
    calibration,
    pcbResult,
    ...(smtResult ? { smtResult } : {}),
    ...(sameNetPadResult ? { sameNetPadResult } : {}),
    supplementalResults,
  };
}

/** Alias matching specification contract naming. */
export const evaluateJlcOrderDfmFromScene = evaluateJlcOrderDfmOnScene;

