import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { PcbBriefSchema } from '@eda-pi/protocol';
import { sample } from '../scripts/pcb-cases-v1.mjs';

const loader = register({ namespace: 'pcb-local-stage' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const {
  buildModuleDigestFromReview,
  createChatProposalStore,
  detectLayoutDegradations,
  diffReviewMetrics,
  extractReviewMetrics,
  listPcbModuleDigests,
  parseCapacitancePf,
  projectAnchorRelativeGeometry,
  removePcbConstraints,
  resolveAssemblyForScene,
  savePcbModuleDigest,
  upsertPcbConstraints,
} = await use('localStageService');
const { readPcbConstraints } = await use('briefStore');
const { createPcbLayout, SnapCollisionError } = await use('layoutService');

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-s2-'));
}

test('detectLayoutDegradations flags clock exit blocks, inverted HF/bulk decoupling order, broken pairs and crossings', () => {
  assert.equal(parseCapacitancePf('100nF 0402'), 100_000);
  assert.equal(parseCapacitancePf('10uF'), 10_000_000);
  assert.equal(parseCapacitancePf('22pF'), 22);
  assert.equal(parseCapacitancePf('10k'), null);

  const brief = PcbBriefSchema.parse({
    source: 'agent_contract',
    project_name: 'AudioCodec',
    nets: [{ name: 'MCLK', signal_class: 'clock', priority: 'critical' }],
  });

  const degradedReview = {
    anchor: { ref: 'U1', bounds: { minXNm: -4e6, minYNm: -4e6, maxXNm: 4e6, maxYNm: 4e6 }, pads: [] },
    moves: [
      { ref: 'C1', name: '100nF', net: 'A3V3', pin: '1', target: '14', mm: 2.8, bounds: { minXNm: 5e6, minYNm: 0, maxXNm: 7e6, maxYNm: 1e6 }, pads: [], x: 0, y: 0, tx: 0, ty: 0 },
      { ref: 'C2', name: '10uF', net: 'A3V3', pin: '1', target: '14', mm: 1.1, bounds: { minXNm: 4.5e6, minYNm: 0, maxXNm: 6.5e6, maxYNm: 1e6 }, pads: [], x: 0, y: 0, tx: 0, ty: 0 },
    ],
    routes: [
      { kind: 'exit', ref: 'U1', pin: '16', net: 'MCLK', points: [{ xNm: 0, yNm: 0 }], reason: '被 C1 阻挡' },
      { kind: 'local', ref: 'C1', pin: '1', net: 'A3V3', points: [{ xNm: 0, yNm: 0 }], reason: '反焊盘' },
    ],
    access: { affected: [{ pin: '16', net: 'MCLK', x: 0, y: 0, tx: 0, ty: 1 }], crossings: 2, blocked: ['C1'] },
    unresolved: [['R1', 'R2']],
    priorities: [{ ref: 'C1', source: 'rule', reason: '高频去耦', met: false }],
    feeds: [{ ref: 'R5', pin: '2', rail: 'A5V' }],
    skipped: [],
    obstacles: [],
    crop: { minXNm: -5e6, minYNm: -5e6, maxXNm: 8e6, maxYNm: 8e6 },
    board: { minXNm: -20e6, minYNm: -20e6, maxXNm: 20e6, maxYNm: 20e6 },
    edge: 500_000,
    gap: 300_000,
  };

  const issues = detectLayoutDegradations(degradedReview, brief, null);
  const codes = new Set(issues.map((i) => i.code));
  assert.ok(codes.has('clock_exit_blocked'));
  assert.ok(codes.has('pair_channel_broken'));
  assert.ok(codes.has('decoupling_order_inverted'));
  assert.ok(codes.has('priority_not_met'));
  assert.ok(codes.has('feed_exit_blocked'));
  assert.ok(codes.has('local_route_unresolved'));
  assert.ok(codes.has('crossings_present'));
  assert.equal(issues.find((i) => i.code === 'clock_exit_blocked')?.severity, 'blocker');
});

test('persistent pcb-constraints hydrate assembly/locks/pin overrides into layoutService and sandbox simulateTicketEdit never writes', async () => {
  const dir = tempWorkspace();
  try {
    upsertPcbConstraints(dir, {
      locked_refs: [{ ref: 'R1', source: 'human', reason: '人工微调锁定' }],
      assembly_clearances: [{ ref: 'U1', edges_mm: [0, 1.5, 0, 0], source: 'human', reason: '右侧连接器空间' }],
      protected_exits: [{ ref: 'U1', pin: '1', net: 'S0', preferred_dir: 'right', source: 'human' }],
      pin_name_overrides: [{ ref: 'U1', pin: '1', name: 'MCLK_HUMAN', source: 'human' }],
    });
    const loaded = readPcbConstraints(dir);
    assert.equal(loaded?.locked_refs.length, 1);
    assert.deepEqual(loaded?.assembly_clearances[0].edges_mm, [0, 1.5, 0, 0]);

    const scene = sample([
      [3.7, 1.7, 2, 1, -1],
      [3.7, -1.7, 2, 1, -1],
    ]);
    for (const p of scene.parts) p.addIntoBom ??= true;
    assert.deepEqual(resolveAssemblyForScene(scene, loaded), [{ ref: 'U1', edges: [0, 1.5, 0, 0] }]);

    const cliCalls = [];
    const layout = createPcbLayout(
      {
        async callCliCommand(cmd, p) {
          if (cmd === 'session.list') return [{ sessionId: 's1', status: 'alive', headless: false }];
          cliCalls.push(p?.args?.plan ? 'apply' : 'read');
          return p?.args?.plan
            ? p.args.plan.moves.length
            : { scene: structuredClone(scene), stamp: 'd'.repeat(64) };
        },
      },
      (fn) => fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      () => readPcbConstraints(dir),
    );

    const preview = await layout({ action: 'preview', session: 's1', compare: true, discover: true });
    assert.ok(preview.ticket);
    // Persisted assembly clearance was automatically hydrated into the preview!
    assert.ok(preview.review.assembly?.some((a) => a.ref === 'U1' && a.edges[1] === 1.5));
    assert.equal(preview.persistedConstraints?.lockedRefs[0]?.ref, 'R1');
    assert.equal(preview.persistedConstraints?.protectedExits[0]?.net, 'S0');

    // Sandbox simulation supports multi-step chaining (step 1 -> step 2) + copper preview on chained plan without writing!
    const sim1 = await layout.simulateTicketEdit(preview.ticket, { kind: 'rotate', ref: 'C2', turn: 180 });
    assert.equal(sim1.anchorRef, 'U1');
    const sim2 = await layout.simulateTicketEdit(
      preview.ticket,
      { kind: 'rotate', ref: 'R1', turn: 180 },
      undefined,
      sim1.plan,
    );
    assert.equal(sim2.anchorRef, 'U1');
    // Both C2 and R1 rotations are present in sim2.plan!
    assert.notEqual(
      sim2.afterReview.moves.find((m) => m.ref === 'C2')?.rotation,
      preview.review.moves.find((m) => m.ref === 'C2')?.rotation,
    );
    assert.notEqual(
      sim2.afterReview.moves.find((m) => m.ref === 'R1')?.rotation,
      preview.review.moves.find((m) => m.ref === 'R1')?.rotation,
    );
    const diff = diffReviewMetrics(
      extractReviewMetrics(sim2.ticketBaselineReview),
      extractReviewMetrics(sim2.afterReview),
    );
    assert.ok(diff.badges.length >= 1);
    assert.deepEqual(cliCalls, ['read']);

    const ctx = layout.getTicketContext(preview.ticket);
    assert.ok(ctx);

    // Verify anchor-relative geometry projection & non-Klotski free-staging workflow:
    // Step 1 intentionally drops C2 onto R1's position (temporary overlap allowed with hints!),
    // adoptProposalPlan refuses while overlapping, Step 2 moves R1 to a free slot -> 0 overlaps,
    // and adoptProposalPlan atomically commits the clean final pose into the live ticket!
    const geom = projectAnchorRelativeGeometry(ctx.scene, ctx.review);
    assert.ok(geom);
    assert.equal(geom.anchor_bounds_mm.length, 4);
    const c2Geom = geom.moves_by_ref.get('C2');
    const r1Geom = geom.moves_by_ref.get('R1');
    assert.ok(c2Geom && r1Geom);

    // Step 1: move C2 squarely onto R1's body (temporary movable overlap — zero Klotski error!)
    const overlapStep = await layout.simulateTicketEdit(preview.ticket, {
      kind: 'move',
      ref: 'C2',
      rightMm: r1Geom.center_mm[0] - c2Geom.center_mm[0] + 0.1,
      upMm: r1Geom.center_mm[1] - c2Geom.center_mm[1],
    });
    assert.equal(overlapStep.readyToAdopt, false);
    assert.ok(overlapStep.pendingCollisions.length >= 1, 'expected temporary overlap warning');
    assert.ok(
      overlapStep.pendingCollisions.some((c) => c.ref === 'R1' || c.conflicts_with.includes('R1')),
      'expected R1 listed in pendingCollisions',
    );
    // Final adoption gate MUST refuse while temporary overlaps remain
    assert.throws(() => layout.adoptProposalPlan(preview.ticket, overlapStep.plan, overlapStep.edit), /重叠|间距冲突/);

    // Step 2: chain from Step 1 and move R1 out of the way using its suggested free slot
    const r1Conflict = overlapStep.pendingCollisions.find((c) => c.ref === 'R1');
    assert.ok(r1Conflict?.nearest_free_offsets_mm?.length > 0, 'expected nearest_free_offsets_mm for R1');
    const r1Free = r1Conflict.nearest_free_offsets_mm[0];
    const cleanStep = await layout.simulateTicketEdit(
      preview.ticket,
      { kind: 'move', ref: 'R1', rightMm: r1Free.rightMm, upMm: r1Free.upMm },
      undefined,
      overlapStep.plan,
    );
    assert.equal(cleanStep.pendingCollisions.length, 0, 'expected 0 overlaps after moving R1');
    assert.equal(cleanStep.readyToAdopt, true);

    assert.equal(layout.renewTicket(preview.ticket), true);
    assert.equal(layout.getLatestTicketForSession('s1'), preview.ticket);

    // Atomic final adoption into the live workbench ticket (one undoable step)
    const adopted = layout.adoptProposalPlan(preview.ticket, cleanStep.plan, cleanStep.edit);
    assert.ok(adopted.ticket && adopted.ticket !== preview.ticket);
    assert.equal(adopted.editDepth, 1);

    // Build and persist Stage 3 -> Stage 4 compressed module digest
    const digest = buildModuleDigestFromReview({
      moduleId: 'audio_codec',
      anchorLayer: ctx.anchorLayer,
      review: ctx.review,
      constraints: ctx.constraints,
      extraNotes: ['数字地与模拟地单点汇接'],
    });
    const saved = savePcbModuleDigest(dir, digest);
    assert.ok(fs.existsSync(saved.yamlPath));
    assert.equal(saved.relativePath, '.eda-agent/pcb-modules/audio_codec.yaml');
    assert.ok(saved.digest.occupied_bbox_mm.max_x > saved.digest.occupied_bbox_mm.min_x);
    assert.ok(saved.digest.human_notes.some((n) => n.includes('锁定 R1')));
    assert.equal(listPcbModuleDigests(dir).length, 1);

    // Removal removes cleanly
    removePcbConstraints(dir, { locked_refs: ['R1'], assembly_clearances: ['U1'] });
    assert.equal(readPcbConstraints(dir)?.locked_refs.length, 0);
    assert.equal(readPcbConstraints(dir)?.assembly_clearances.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chat proposal store isolates sessions, dismisses cleanly, and loads 6 new pcb anti-degradation lessons', async () => {
  const store = createChatProposalStore(60_000);
  const p1 = store.add({
    session: 's1',
    ticket: 't1',
    anchorRef: 'U1',
    kind: 'trial_edit',
    summary: '旋转 C2 180° 解开反焊盘',
    degradations: [],
  });
  store.add({
    session: 's2',
    ticket: 't2',
    anchorRef: 'U2',
    kind: 'trial_edit',
    summary: '其他窗口建议',
    degradations: [],
  });
  assert.equal(store.list('s1').length, 1);
  assert.equal(store.list('s1')[0].id, p1.id);
  assert.equal(store.dismiss(p1.id), true);
  assert.equal(store.list('s1').length, 0);

  // Verify the 6 PCB anti-degradation lessons exist and parse with stage "pcb"
  const lessonsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../agent-assets/lessons');
  const pcbLessonFiles = fs.readdirSync(lessonsDir).filter((f) => f.includes('pcb') && f.endsWith('.md'));
  assert.ok(pcbLessonFiles.length >= 6, `expected >= 6 pcb lessons, found ${pcbLessonFiles.length}`);
  for (const file of pcbLessonFiles) {
    const raw = fs.readFileSync(path.join(lessonsDir, file), 'utf8');
    assert.match(raw, /stages:\s*\[[^\]]*"pcb"/);
  }
});
