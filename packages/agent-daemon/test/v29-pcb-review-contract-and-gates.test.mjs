import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bumpCopperRevision,
  bumpSilkRevision,
  checkApplyStagedGate,
  checkExportGate,
  checkSilkscreenDispatchGate,
  getPcbReviewContractSummary,
  recordDetailedDrcEvidence,
  recordDfmEvidence,
  recordExportEvidence,
  recordLandedApplyEvidence,
  recordRatlinesEvidence,
  recordSimulateEvidence,
  recordStagedReviewEvidence,
  validateAndSubmitPcbReview,
} from '../dist/pcb/pcbReviewContract.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';
import { buildSideObstacles } from '../dist/pcb/silk/emptyRects.js';
import { buildAutoDesignatorsSilkPatch } from '../dist/pcb/silk/autoDesignators.js';
import { renderSilkscreenPreviewPng } from '../dist/pcb/silk/silkVisualRenderer.js';
import { runPcbDfmOnScene } from '../dist/pcb/pcbDfmService.js';

const mm = (v) => Math.round(v * 1e6);

function makePin(id, number, net, xMm, yMm, wMm = 1.0, hMm = 1.0, layer = 1, extra = {}) {
  return {
    id,
    number: String(number),
    net,
    layer,
    xNm: mm(xMm),
    yNm: mm(yMm),
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    ...extra,
  };
}

function makePart(ref, name, xMm, yMm, wMm, hMm, pins, layer = 1, extra = {}) {
  const frame = {
    minXNm: mm(xMm - wMm / 2),
    minYNm: mm(yMm - hMm / 2),
    maxXNm: mm(xMm + wMm / 2),
    maxYNm: mm(yMm + hMm / 2),
  };
  return {
    id: `comp_${ref}`,
    ref,
    name,
    layer,
    rotation: 0,
    xNm: mm(xMm),
    yNm: mm(yMm),
    fixed: false,
    addIntoBom: true,
    frame,
    bounds: frame,
    pins,
    ...extra,
  };
}

describe('v29 PCB Review Contract, Dual-Track Revisions, Hard Gates & Silkscreen Holes/Cutouts', () => {
  test('1. Silkscreen sandbox captures, avoids, alerts on, and renders non-BOM mounting holes (MH3) and board cutouts', async () => {
    // Reproduces the exact screenshot: USB-C J1 right beside non-BOM M3 mounting hole MH3 (addIntoBom: false!)
    // plus an internal square board cutout polygon (`boardHoles`).
    const j1 = makePart('J1', 'TYPE_C_16P', 12, 6, 6, 5, [
      makePin('j1_13', '13', 'GND', 9.0, 5.0, 1.2, 2.2, 12, {
        holeWidthNm: mm(0.6),
        holeHeightNm: mm(1.6),
        metallized: true,
      }),
    ]);
    const mh3 = makePart(
      'MH3',
      'M3_NPTH',
      5.5,
      5.0,
      3.8,
      3.8,
      [
        makePin('mh3_1', '1', '', 5.5, 5.0, 3.6, 3.6, 12, {
          holeWidthNm: mm(3.2),
          holeHeightNm: mm(3.2),
          metallized: false,
        }),
      ],
      1,
      { addIntoBom: false },
    );
    const mh4Pinless = makePart('MH4', 'M3_FRAME_ONLY', 34.5, 5.0, 3.4, 3.4, [], 1, { addIntoBom: false });

    const scene = {
      target: { project: 'p-silk-hole', pcb: 'pcb-silk-hole', tab: 't1' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: mm(40), maxYNm: mm(30) },
      outlineId: 'out_1',
      boardPolygon: [
        { xNm: 0, yNm: 0 },
        { xNm: mm(40), yNm: 0 },
        { xNm: mm(40), yNm: mm(30) },
        { xNm: 0, yNm: mm(30) },
      ],
      boardHoles: [
        [
          { xNm: mm(20), yNm: mm(12) },
          { xNm: mm(25), yNm: mm(12) },
          { xNm: mm(25), yNm: mm(17) },
          { xNm: mm(20), yNm: mm(17) },
        ],
      ],
      copperLayers: [
        { id: 1, name: 'TopLayer', signal: true },
        { id: 2, name: 'BottomLayer', signal: true },
      ],
      parts: [j1, mh3, mh4Pinless],
      silk: [
        {
          id: 'silk_j1_bad',
          owner: 'comp_J1',
          type: 'Attribute',
          layer: 3,
          text: 'J1',
          bounds: { minXNm: mm(5.8), minYNm: mm(5.8), maxXNm: mm(7.4), maxYNm: mm(7.0) },
        },
      ],
      obstacles: [],
      tracks: [],
      vias: [],
      copperPours: [],
    };

    const obsTop = buildSideObstacles(scene, 'top');
    const holeLabels = obsTop.holes.map((h) => h.label);
    expect(holeLabels).toContain('MH3');
    expect(holeLabels).toContain('MH4');
    expect(holeLabels).toContain('CUTOUT1');

    // Preview renderer MUST raise `hole_overlap` alert for J1 sitting on top of MH3!
    const badPreview = await renderSilkscreenPreviewPng(scene);
    expect(badPreview.alerts.some((a) => a.kind === 'hole_overlap' && a.label.includes('J1'))).toBe(true);
    expect(badPreview.pngBase64.length).toBeGreaterThan(2000);

    // JLC-DFM #19 ss2pth MUST also catch J1 overlapping non-BOM MH3!
    const dfmSilk = runPcbDfmOnScene(scene, { scope: 'silkscreen' });
    expect(dfmSilk.findings.some((f) => f.code === 'jlc_silk_to_hole')).toBe(true);

    // autoDesignators MUST move J1 cleanly clear of MH3!
    const autoRes = buildAutoDesignatorsSilkPatch(scene, { refs: ['J1'], sides: 'top' });
    expect(autoRes.patch.moveDesignators?.length).toBe(1);
    const movedPreview = await renderSilkscreenPreviewPng(scene, autoRes.patch);
    expect(movedPreview.alerts.filter((a) => a.kind === 'hole_overlap').length).toBe(0);
  });

  test('2. Gate 2 (apply staged), Gate 3 (4-gate electrical signoff + waivers), Gate 4 (silkscreen dispatch) & Gate 5 (export + dual-track revisions)', () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v29-contract-'));
    try {
      // Gate 2: apply before review_staged is blocked
      const g2Before = checkApplyStagedGate(tmpWs, 'stg_001');
      expect(g2Before.ok).toBe(false);
      expect(g2Before.code).toBe('apply_requires_review_staged');

      // review_staged failed -> still blocked
      recordStagedReviewEvidence(tmpWs, { staged_id: 'stg_001', ready_to_land: false, verdict: 'fail' });
      const g2Fail = checkApplyStagedGate(tmpWs, 'stg_001');
      expect(g2Fail.ok).toBe(false);
      expect(g2Fail.code).toBe('staged_not_ready_to_land');

      // review_staged passed -> Gate 2 opens; apply bumps copper_revision=1
      recordStagedReviewEvidence(tmpWs, { staged_id: 'stg_001', ready_to_land: true, verdict: 'pass' });
      expect(checkApplyStagedGate(tmpWs, 'stg_001').ok).toBe(true);
      recordLandedApplyEvidence(tmpWs, 'stg_001', 'cp_1');

      const landSub = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'land_placement',
        verdict: 'landed',
        staged_id: 'stg_001',
        summary: '摆件暂存单 stg_001 已审单并原子落盘，交回主会话进入实板布线',
      });
      expect(landSub.ok).toBe(true);
      expect(landSub.submission.copper_revision).toBe(1);
      expect(fs.existsSync(landSub.report_md_path)).toBe(true);

      // Gate 4 & Gate 5 MUST reject before electrical_signoff passes
      expect(checkSilkscreenDispatchGate(tmpWs).ok).toBe(false);
      expect(checkExportGate(tmpWs).ok).toBe(false);

      // Gate 3: passing electrical_signoff without running all 4 gates is blocked
      const prematurePass = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '试图跳过四重闸门直接口头放行',
      });
      expect(prematurePass.ok).toBe(false);
      expect(prematurePass.code).toBe('electrical_signoff_gate_blocked');
      expect(prematurePass.missing_or_stale_gates.length).toBe(4);

      // Run all 4 gates, with 1 unrouted ratline -> trying to waive official ratline MUST be rejected!
      recordRatlinesEvidence(tmpWs, { ok: true, complete: true, unroutedCount: 1, byNet: { GND: 1 } });
      recordDetailedDrcEvidence(tmpWs, { ok: true, complete: true, passed: true, errorCount: 0, warningCount: 0 });
      recordDfmEvidence(
        tmpWs,
        {
          ok: true,
          verdict: 'fail',
          counts: { blocker: 1, warn: 0, info: 0, total: 1 },
          recommended_repair_scope: 'live_micro',
          findings: [
            {
              id: 'DFM-001',
              code: 'jlc_ipc2152_neck_width',
              severity: 'blocker',
              refs: ['R17'],
              net: 'VDD_SYS',
              x_mm: 15.26,
              y_mm: -24.28,
              primitive_id: 'seg_abc123',
              actual_value: '0.25mm',
              standard_value: '0.45mm',
              repair_hint: 'live_micro',
              message: 'R17 分支短桥静态估算偏窄（实测电流仅 20mA）',
            },
          ],
          repair_tickets: [],
        },
        'electrical',
      );
      recordSimulateEvidence(tmpWs, {
        ok: true,
        verdict: 'pass',
        counts: { blocker: 0, warn: 1, info: 0, total: 1 },
        recommended_repair_scope: 'none',
        findings: [],
        repair_tickets: [],
      });

      const illegalWaiver = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '试图豁免官方飞线',
        waivers: [{ finding_id: 'RAT-001', reason: '想跳过官方飞线直接签收是不允许的' }],
      });
      expect(illegalWaiver.ok).toBe(false);
      expect(illegalWaiver.code).toBe('non_waivable_official_gate');

      // Submit needs_fix -> auto-merges machine defects into full Markdown report (never truncated!)
      const bounceBack = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'needs_fix',
        recommended_scope: 'live_micro',
        summary: '检出 1 条 GND 飞线与 1 条 DFM 阻断，打回实板微调',
      });
      expect(bounceBack.ok).toBe(true);
      expect(bounceBack.submission.open_blockers.length).toBe(2);
      const reportMd = fs.readFileSync(bounceBack.report_md_path, 'utf8');
      expect(reportMd).toContain('seg_abc123');
      expect(reportMd).toContain('15.26');
      expect(reportMd).toContain('live_micro');

      // Floorplan fixes GND ratline on live board -> copper_revision bumps to 2 -> old evidence becomes stale!
      bumpCopperRevision(tmpWs, 'via.stitch_gnd');
      const stalePass = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '改完铜皮没重跑四重闸门直接签收',
      });
      expect(stalePass.ok).toBe(false);
      expect(stalePass.missing_or_stale_gates.length).toBe(4);

      // Re-run all 4 gates at copper_revision=2: official ratlines=0, DRC=0, Sim=pass, DFM has 1 known false positive
      recordRatlinesEvidence(tmpWs, { ok: true, complete: true, unroutedCount: 0, byNet: {} });
      recordDetailedDrcEvidence(tmpWs, { ok: true, complete: true, passed: true, errorCount: 0, warningCount: 0 });
      recordDfmEvidence(
        tmpWs,
        {
          ok: true,
          verdict: 'fail',
          counts: { blocker: 1, warn: 0, info: 0, total: 1 },
          recommended_repair_scope: 'live_micro',
          findings: [
            {
              id: 'DFM-001',
              code: 'jlc_ipc2152_neck_width',
              severity: 'blocker',
              refs: ['R17'],
              net: 'VDD_SYS',
              repair_hint: 'live_micro',
              message: '单颗 LED 限流支路短段 0.25mm（实测负载仅 18mA，0.25mm 载流 > 750mA 裕量 40x）',
            },
          ],
          repair_tickets: [],
        },
        'electrical',
      );
      recordSimulateEvidence(tmpWs, {
        ok: true,
        verdict: 'pass',
        counts: { blocker: 0, warn: 0, info: 0, total: 0 },
        findings: [],
        repair_tickets: [],
      });

      // Short lazy waiver reason (< 8 chars) rejected
      const lazyWaiver = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '签收',
        waivers: [{ finding_id: 'DFM-001', reason: '误报' }],
      });
      expect(lazyWaiver.ok).toBe(false);
      expect(lazyWaiver.code).toBe('invalid_waiver');

      // Proper engineering waiver -> electrical_signoff PASSES, persisted in report for user audit, unlocks Gate 4 & Gate 5!
      const signed = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '四重电气终审通过（0飞线、0官方DRC、仿真全过；DFM-001 单支路实测18mA已书面豁免）',
        waivers: [
          {
            finding_id: 'DFM-001',
            rule_code: 'jlc_ipc2152_neck_width',
            reason: 'R17 为单颗指示 LED 支路，实际工作电流仅 18mA，0.25mm 1oz 铜线载流 >750mA，裕量充足',
            evidence_note: 'dc_ir_drop 仿真压降 < 1mV，温升 < 0.2C',
          },
        ],
      });
      expect(signed.ok).toBe(true);
      expect(signed.electrical_signoff_passed).toBe(true);
      expect(fs.readFileSync(signed.report_md_path, 'utf8')).toContain('显式工程豁免记录');
      expect(checkSilkscreenDispatchGate(tmpWs).ok).toBe(true);
      expect(checkExportGate(tmpWs).ok).toBe(true);

      // P5 silkscreen modifies ONLY silk_revision -> electrical_signoff STAYS VALID, but Gate 5 now requires silkscreen DFM!
      bumpSilkRevision(tmpWs, 'silk.auto_designators');
      expect(getPcbReviewContractSummary(tmpWs).electrical_signoff_valid).toBe(true);
      expect(checkSilkscreenDispatchGate(tmpWs).ok).toBe(true);
      const expNeedSilkDfm = checkExportGate(tmpWs);
      expect(expNeedSilkDfm.ok).toBe(false);
      expect(expNeedSilkDfm.code).toBe('export_requires_silkscreen_dfm');

      // Run silkscreen DFM (0 blockers) -> Gate 5 unlocks again without re-running SI/PI!
      recordDfmEvidence(
        tmpWs,
        { ok: true, verdict: 'pass', counts: { blocker: 0, warn: 0, info: 0, total: 0 }, findings: [], repair_tickets: [] },
        'silkscreen',
      );
      expect(checkExportGate(tmpWs).ok).toBe(true);

      // Export & submit final_export
      recordExportEvidence(tmpWs, 'gerber', path.join(tmpWs, '.eda-agent/pcb-exports/gerber.zip'));
      const finalSub = validateAndSubmitPcbReview(tmpWs, {
        review_stage: 'final_export',
        verdict: 'exported',
        summary: '丝印轻复核通过，Gerber 已导出收官',
      });
      expect(finalSub.ok).toBe(true);
      expect(finalSub.submission.next_owner).toBe('done');

      // Subsequent copper mutation immediately invalidates electrical_signoff & re-locks Gate 4 + Gate 5!
      bumpCopperRevision(tmpWs, 'route.gloss_tracks');
      expect(getPcbReviewContractSummary(tmpWs).electrical_signoff_valid).toBe(false);
      expect(checkSilkscreenDispatchGate(tmpWs).ok).toBe(false);
      expect(checkExportGate(tmpWs).ok).toBe(false);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('3. RBAC policy binds /api/eda/pcb/review/submit exclusively to pcb_review & general', () => {
    const { resolveDefaultRoutePolicy } = createDefaultRoutePolicyResolver({
      blockFirst: { getToolSpec: () => null },
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(),
      PCB_GATE_STATUS_ROLES: [],
      PCB_CONSTRAINTS_READ_ROLES: [],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });
    const q = new URLSearchParams();
    const submitPol = resolveDefaultRoutePolicy('POST', '/api/eda/pcb/review/submit', {}, q);
    expect(submitPol.allowedRoles).toContain('pcb_review');
    expect(submitPol.allowedRoles).toContain('general');
    expect(submitPol.allowedRoles).not.toContain('pcb_floorplan');
    expect(submitPol.allowedRoles).not.toContain('pcb_silkscreen');

    const contractPol = resolveDefaultRoutePolicy('POST', '/api/eda/pcb/review/contract', {}, q);
    expect(contractPol.allowedRoles).toContain('pcb_floorplan');
    expect(contractPol.allowedRoles).toContain('pcb_review');
    expect(contractPol.allowedRoles).toContain('pcb_silkscreen');
  });
});
