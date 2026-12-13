import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { solvePeripherals } = await tsImport('../src/pcb/peripheralSolver.ts', import.meta.url);

const MM = 1_000_000;

function box(minXNm, minYNm, maxXNm, maxYNm) {
  return { minXNm, minYNm, maxXNm, maxYNm };
}

function offBoardPart(id, {
  w = 1.6 * MM,
  h = 0.8 * MM,
  origX = 200 * MM,
  origY = 200 * MM,
  pinOffX = w / 2,
  pinOffY = h / 2,
  targetX,
  targetY,
}) {
  return {
    id,
    bounds: box(origX, origY, origX + w, origY + h),
    pin: { xNm: origX + pinOffX, yNm: origY + pinOffY },
    target: { xNm: targetX, yNm: targetY },
  };
}

function translateBox(b, dxNm, dyNm) {
  return {
    minXNm: b.minXNm + dxNm,
    minYNm: b.minYNm + dyNm,
    maxXNm: b.maxXNm + dxNm,
    maxYNm: b.maxYNm + dyNm,
  };
}

function axisClearance(a, b) {
  const sepX = Math.max(b.minXNm - a.maxXNm, a.minXNm - b.maxXNm);
  const sepY = Math.max(b.minYNm - a.maxYNm, a.minYNm - b.maxYNm);
  return Math.max(sepX, sepY);
}

function exactDistSq(dx, dy) {
  if (Number.isSafeInteger(dx) && Number.isSafeInteger(dy)) {
    return BigInt(dx) * BigInt(dx) + BigInt(dy) * BigInt(dy);
  }
  return dx * dx + dy * dy;
}

function assertValidSolution(problem, translations) {
  assert.ok(Array.isArray(translations), 'result must be an array');
  const partMap = new Map(problem.parts.map((p) => [p.id, p]));
  const seen = new Set();
  const placedBoxes = [];

  for (const t of translations) {
    assert.equal(typeof t.id, 'string');
    assert.ok(partMap.has(t.id), `unknown id: ${t.id}`);
    assert.ok(!seen.has(t.id), `duplicate output id: ${t.id}`);
    seen.add(t.id);

    assert.ok(Number.isFinite(t.dxNm), `non-finite dxNm for ${t.id}`);
    assert.ok(Number.isFinite(t.dyNm), `non-finite dyNm for ${t.id}`);
    assert.ok(!Object.is(t.dxNm, -0), `dxNm must not be -0 for ${t.id}`);
    assert.ok(!Object.is(t.dyNm, -0), `dyNm must not be -0 for ${t.id}`);

    const kx = Math.round(t.dxNm / problem.gridNm);
    const ky = Math.round(t.dyNm / problem.gridNm);
    assert.equal(t.dxNm, kx * problem.gridNm, `dxNm not integer multiple of gridNm for ${t.id}`);
    assert.equal(t.dyNm, ky * problem.gridNm, `dyNm not integer multiple of gridNm for ${t.id}`);

    const part = partMap.get(t.id);
    const b = translateBox(part.bounds, t.dxNm, t.dyNm);

    // Must stay inside usable
    assert.ok(b.minXNm >= problem.usable.minXNm, `${t.id} exceeds usable.minXNm`);
    assert.ok(b.maxXNm <= problem.usable.maxXNm, `${t.id} exceeds usable.maxXNm`);
    assert.ok(b.minYNm >= problem.usable.minYNm, `${t.id} exceeds usable.minYNm`);
    assert.ok(b.maxYNm <= problem.usable.maxYNm, `${t.id} exceeds usable.maxYNm`);

    // Must keep >= gapNm axis-aligned clearance from anchor
    assert.ok(
      axisClearance(b, problem.anchor) >= problem.gapNm,
      `${t.id} violates anchor clearance`,
    );

    // Must keep >= gapNm axis-aligned clearance from every fixed obstacle
    for (let i = 0; i < problem.obstacles.length; i++) {
      assert.ok(
        axisClearance(b, problem.obstacles[i]) >= problem.gapNm,
        `${t.id} violates obstacle[${i}] clearance`,
      );
    }

    // Must keep >= gapNm axis-aligned clearance from every other placed part
    for (const prev of placedBoxes) {
      assert.ok(
        axisClearance(b, prev.box) >= problem.gapNm,
        `${t.id} violates clearance with placed part ${prev.id}`,
      );
    }
    placedBoxes.push({ id: t.id, box: b });

    // Pin-to-target Euclidean distance must strictly shrink and stay <= maxReachNm
    const origDx = part.pin.xNm - part.target.xNm;
    const origDy = part.pin.yNm - part.target.yNm;
    const newDx = part.pin.xNm + t.dxNm - part.target.xNm;
    const newDy = part.pin.yNm + t.dyNm - part.target.yNm;

    if (
      Number.isSafeInteger(origDx) &&
      Number.isSafeInteger(origDy) &&
      Number.isSafeInteger(newDx) &&
      Number.isSafeInteger(newDy) &&
      Number.isSafeInteger(problem.maxReachNm)
    ) {
      const origSq = exactDistSq(origDx, origDy);
      const newSq = exactDistSq(newDx, newDy);
      const maxSq = BigInt(problem.maxReachNm) * BigInt(problem.maxReachNm);
      assert.ok(newSq < origSq, `${t.id} did not strictly shorten pin-to-target distance`);
      assert.ok(newSq <= maxSq, `${t.id} exceeds maxReachNm`);
    } else {
      const origD = Math.hypot(origDx, origDy);
      const newD = Math.hypot(newDx, newDy);
      assert.ok(newD < origD, `${t.id} did not strictly shorten pin-to-target distance`);
      assert.ok(newD <= problem.maxReachNm, `${t.id} exceeds maxReachNm`);
    }
  }

  return new Map(
    translations.map((t) => {
      const p = partMap.get(t.id);
      return [
        t.id,
        {
          ...t,
          box: translateBox(p.bounds, t.dxNm, t.dyNm),
          pin: { xNm: p.pin.xNm + t.dxNm, yNm: p.pin.yNm + t.dyNm },
        },
      ];
    }),
  );
}

function seededShuffle(items, seed) {
  const arr = [...items];
  let state = seed >>> 0;
  for (let i = arr.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

test('4-side placement aligns parts on target side in neat pin order without mutating input', () => {
  const anchor = box(20 * MM, 20 * MM, 32 * MM, 32 * MM);
  const gapNm = 0.5 * MM;
  const gridNm = 0.1 * MM;
  const problem = {
    usable: box(0, 0, 52 * MM, 52 * MM),
    anchor,
    obstacles: [],
    gapNm,
    gridNm,
    maxReachNm: 8 * MM,
    parts: [
      // Bottom side (4 pins left-to-right)
      offBoardPart('B1', { targetX: 22 * MM, targetY: 20.3 * MM, origX: 100 * MM, origY: 100 * MM }),
      offBoardPart('B2', { targetX: 25 * MM, targetY: 20.3 * MM, origX: 105 * MM, origY: 100 * MM }),
      offBoardPart('B3', { targetX: 28 * MM, targetY: 20.3 * MM, origX: 110 * MM, origY: 100 * MM }),
      offBoardPart('B4', { targetX: 30 * MM, targetY: 20.3 * MM, origX: 115 * MM, origY: 100 * MM }),
      // Top side
      offBoardPart('T1', { targetX: 24 * MM, targetY: 31.7 * MM, origX: 120 * MM, origY: 100 * MM }),
      offBoardPart('T2', { targetX: 28 * MM, targetY: 31.7 * MM, origX: 125 * MM, origY: 100 * MM }),
      // Left side (vertical passives)
      offBoardPart('L1', { w: 0.8 * MM, h: 1.6 * MM, targetX: 20.3 * MM, targetY: 23 * MM, origX: 130 * MM, origY: 100 * MM }),
      offBoardPart('L2', { w: 0.8 * MM, h: 1.6 * MM, targetX: 20.3 * MM, targetY: 29 * MM, origX: 135 * MM, origY: 100 * MM }),
      // Right side
      offBoardPart('R1', { w: 0.8 * MM, h: 1.6 * MM, targetX: 31.7 * MM, targetY: 24 * MM, origX: 140 * MM, origY: 100 * MM }),
      offBoardPart('R2', { w: 0.8 * MM, h: 1.6 * MM, targetX: 31.7 * MM, targetY: 28 * MM, origX: 145 * MM, origY: 100 * MM }),
    ],
  };

  const snapshot = structuredClone(problem);
  const res = solvePeripherals(problem);
  assert.deepEqual(problem, snapshot, 'solver must not mutate input');
  assert.equal(res.length, 10);

  const byId = assertValidSolution(problem, res);

  // Bottom parts sit flush in Tier 0 (maxY === anchor.minY - gap) in exact pin order
  for (const id of ['B1', 'B2', 'B3', 'B4']) {
    assert.equal(byId.get(id).box.maxYNm, anchor.minYNm - gapNm);
  }
  assert.ok(byId.get('B1').pin.xNm < byId.get('B2').pin.xNm);
  assert.ok(byId.get('B2').pin.xNm < byId.get('B3').pin.xNm);
  assert.ok(byId.get('B3').pin.xNm < byId.get('B4').pin.xNm);

  // Top parts flush in Tier 0
  assert.equal(byId.get('T1').box.minYNm, anchor.maxYNm + gapNm);
  assert.equal(byId.get('T2').box.minYNm, anchor.maxYNm + gapNm);
  assert.ok(byId.get('T1').pin.xNm < byId.get('T2').pin.xNm);

  // Left parts flush in Tier 0
  assert.equal(byId.get('L1').box.maxXNm, anchor.minXNm - gapNm);
  assert.equal(byId.get('L2').box.maxXNm, anchor.minXNm - gapNm);
  assert.ok(byId.get('L1').pin.yNm < byId.get('L2').pin.yNm);

  // Right parts flush in Tier 0
  assert.equal(byId.get('R1').box.minXNm, anchor.maxXNm + gapNm);
  assert.equal(byId.get('R2').box.minXNm, anchor.maxXNm + gapNm);
  assert.ok(byId.get('R1').pin.yNm < byId.get('R2').pin.yNm);
});

test('dense cluster on one side packs into regular compact multi-row grid within maxReachNm', () => {
  const anchor = box(20 * MM, 20 * MM, 32 * MM, 32 * MM);
  const gapNm = 0.4 * MM;
  const gridNm = 0.1 * MM;
  // 8 tightly pitched pins (0.5mm pitch) with 1.6mm wide passives: 1 row spans 15.6mm (> 2*maxReach=10mm)
  // so a 2x4 compact matrix is required to fit all 8 inside maxReachNm = 5mm.
  const parts = Array.from({ length: 8 }, (_, i) =>
    offBoardPart(`C${i + 1}`, {
      w: 1.6 * MM,
      h: 0.8 * MM,
      origX: (100 + i * 3) * MM,
      origY: 100 * MM,
      targetX: (24.25 + i * 0.5) * MM,
      targetY: 20.2 * MM,
    }),
  );

  const problem = {
    usable: box(0, 0, 52 * MM, 52 * MM),
    anchor,
    obstacles: [],
    parts,
    gapNm,
    gridNm,
    maxReachNm: 5 * MM,
  };

  const res = solvePeripherals(problem);
  assert.equal(res.length, 8, 'all 8 parts should fit using multi-row compact packing');
  const byId = assertValidSolution(problem, res);

  // All 8 stay on bottom side in at most 2 compact rows
  const tierEdges = new Set();
  for (const p of byId.values()) {
    assert.ok(p.box.maxYNm <= anchor.minYNm - gapNm, `${p.id} should stay on bottom side`);
    tierEdges.add(p.box.maxYNm);
  }
  assert.ok(tierEdges.size <= 2, `expected <= 2 neat rows, got ${tierEdges.size}`);
});

test('obstacle avoidance: dodges tier-0 blocker, spills when side sealed, and finds 1-step corridor on fine grid fast', () => {
  const anchor = box(20 * MM, 20 * MM, 30 * MM, 30 * MM);
  const gapNm = 0.5 * MM;

  // 1. Direct blocker in Tier 0 on right side -> part dodges on right side
  const pDodge = {
    usable: box(0, 0, 60 * MM, 60 * MM),
    anchor,
    obstacles: [box(30.2 * MM, 23.5 * MM, 33.5 * MM, 26.5 * MM)],
    parts: [
      offBoardPart('R_DODGE', {
        w: 1.6 * MM,
        h: 1.0 * MM,
        targetX: 29.8 * MM,
        targetY: 25.0 * MM,
      }),
    ],
    gapNm,
    gridNm: 0.1 * MM,
    maxReachNm: 8 * MM,
  };
  const rDodge = solvePeripherals(pDodge);
  assert.equal(rDodge.length, 1);
  const mDodge = assertValidSolution(pDodge, rDodge);
  assert.ok(mDodge.get('R_DODGE').box.minXNm >= anchor.maxXNm + gapNm, 'should stay on right side');

  // 2. Complete wall sealing left side -> corner pin spills over cleanly to top side
  const pSealed = {
    usable: box(0, 0, 60 * MM, 60 * MM),
    anchor,
    obstacles: [box(0, 0, 19.9 * MM, 60 * MM)],
    parts: [
      offBoardPart('C_SPILL', {
        w: 1.6 * MM,
        h: 1.0 * MM,
        targetX: 20.2 * MM,
        targetY: 29.5 * MM,
      }),
    ],
    gapNm,
    gridNm: 0.1 * MM,
    maxReachNm: 5 * MM,
  };
  const rSealed = solvePeripherals(pSealed);
  assert.equal(rSealed.length, 1);
  const mSealed = assertValidSolution(pSealed, rSealed);
  assert.ok(mSealed.get('C_SPILL').box.minYNm >= anchor.maxYNm + gapNm, 'should spill onto top side');

  // 3. 1-grid-step exact corridor on a huge 100mm board with 1um grid (10^10 grid cells)
  // Proves no brute-force full-board scan while remaining exact.
  const fineGrid = 1_000; // 1 um
  const partH = 1_000_000; // 1 mm
  const corridorBottom = 43_123_000;
  const corridorTop = corridorBottom + partH + 2 * gapNm; // exact 1-step squeeze for y
  const pCorridor = {
    usable: box(0, 0, 100 * MM, 100 * MM),
    anchor: box(40 * MM, 40 * MM, 50 * MM, 50 * MM),
    obstacles: [
      // Block below corridor on right side
      box(50 * MM, 35 * MM, 58 * MM, corridorBottom),
      // Block above corridor on right side
      box(50 * MM, corridorTop, 58 * MM, 55 * MM),
    ],
    parts: [
      offBoardPart('SQUEEZE', {
        w: 2 * MM,
        h: partH,
        origX: 200 * MM,
        origY: 200 * MM,
        targetX: 49.8 * MM,
        targetY: 45 * MM,
      }),
    ],
    gapNm,
    gridNm: fineGrid,
    maxReachNm: 6 * MM,
  };
  const t0 = performance.now();
  const rCorridor = solvePeripherals(pCorridor);
  const elapsedMs = performance.now() - t0;
  assert.equal(rCorridor.length, 1, 'must find exact 1-step corridor');
  const mCorridor = assertValidSolution(pCorridor, rCorridor);
  assert.equal(mCorridor.get('SQUEEZE').box.minYNm, corridorBottom + gapNm);
  assert.ok(elapsedMs < 200, `fine-grid corridor search should be fast, took ${elapsedMs.toFixed(1)}ms`);
});

test('board edge handling: anchor flush on usable border, spillover, unsolvable skip, and tight edge corridor', () => {
  const gapNm = 0.5 * MM;
  const gridNm = 0.1 * MM;

  // Anchor flush against left usable edge (x = 0)
  const pEdge = {
    usable: box(0, 0, 40 * MM, 40 * MM),
    anchor: box(0, 15 * MM, 10 * MM, 25 * MM),
    obstacles: [],
    gapNm,
    gridNm,
    maxReachNm: 4 * MM,
    parts: [
      // Corner pin on blocked left side -> reachable from top side
      offBoardPart('CORNER_OK', {
        w: 1.6 * MM,
        h: 1.0 * MM,
        targetX: 0.4 * MM,
        targetY: 24.4 * MM,
      }),
      // Mid-left pin on blocked left side -> too far from top/bottom (> 4mm) -> skipped
      offBoardPart('MID_SKIP', {
        w: 1.6 * MM,
        h: 1.0 * MM,
        targetX: 0.4 * MM,
        targetY: 20.0 * MM,
      }),
    ],
  };

  const rEdge = solvePeripherals(pEdge);
  assert.deepEqual(rEdge.map((t) => t.id), ['CORNER_OK']);
  const mEdge = assertValidSolution(pEdge, rEdge);
  assert.ok(mEdge.get('CORNER_OK').box.minYNm >= pEdge.anchor.maxYNm + gapNm);
  assert.ok(mEdge.get('CORNER_OK').box.minXNm >= 0);

  // Tight corridor along usable Y boundary [0, 4.5mm]: two 2mm-tall parts with 0.5mm gap fit ONLY
  // if the first shifts off-center to make room for the second (exact width 4.5mm).
  const pTightEdge = {
    usable: box(0, 0, 20 * MM, 4.5 * MM),
    anchor: box(0, 0, 10 * MM, 4.5 * MM),
    obstacles: [],
    gapNm,
    gridNm,
    maxReachNm: 5 * MM,
    parts: [
      offBoardPart('E1', { w: 1.5 * MM, h: 2.0 * MM, targetX: 9.8 * MM, targetY: 2.0 * MM }),
      offBoardPart('E2', { w: 1.5 * MM, h: 2.0 * MM, targetX: 9.8 * MM, targetY: 2.5 * MM }),
    ],
  };

  const rTight = solvePeripherals(pTightEdge);
  assert.equal(rTight.length, 2, 'both parts must fit in exact 4.5mm usable corridor');
  const mTight = assertValidSolution(pTightEdge, rTight);
  assert.equal(mTight.get('E1').box.minYNm, 0);
  assert.equal(mTight.get('E2').box.maxYNm, 4.5 * MM);
});

test('overcrowded and unsolvable parts are skipped; unplaced parts do not act as obstacles', () => {
  const gapNm = 0.5 * MM;
  const gridNm = 0.1 * MM;

  // Pocket only fits 2 of 5 parts (height 5mm -> fits two 2mm-tall parts with 0.5mm gap, maxX allows 1 column)
  const pCrowd = {
    usable: box(0, 0, 12.5 * MM, 5 * MM),
    anchor: box(0, 0, 10 * MM, 5 * MM),
    obstacles: [],
    gapNm,
    gridNm,
    maxReachNm: 6 * MM,
    parts: Array.from({ length: 5 }, (_, i) =>
      offBoardPart(`P${i + 1}`, {
        w: 2.0 * MM,
        h: 2.0 * MM,
        targetX: 9.8 * MM,
        targetY: (1 + i * 0.7) * MM,
      }),
    ),
  };
  const rCrowd = solvePeripherals(pCrowd);
  assert.equal(rCrowd.length, 2, 'exactly 2 parts can physically fit');
  assertValidSolution(pCrowd, rCrowd);

  // Unsolvable part starting directly over the only valid slot of a solvable part must NOT block it.
  const pUnplacedNoBlock = {
    usable: box(0, 0, 30 * MM, 30 * MM),
    anchor: box(10 * MM, 10 * MM, 15 * MM, 15 * MM),
    obstacles: [],
    gapNm,
    gridNm,
    maxReachNm: 4 * MM,
    parts: [
      // Huge unplaceable part sitting right over (15.5..18.5, 11..14), wider than usable!
      {
        id: 'HUGE_UNSOLVABLE',
        bounds: box(15.5 * MM, 11 * MM, 60 * MM, 14 * MM),
        pin: { xNm: 16 * MM, yNm: 12.5 * MM },
        target: { xNm: 14.8 * MM, yNm: 12.5 * MM },
      },
      offBoardPart('GOOD', {
        w: 2.0 * MM,
        h: 1.0 * MM,
        targetX: 14.8 * MM,
        targetY: 12.5 * MM,
      }),
    ],
  };
  const rNoBlock = solvePeripherals(pUnplacedNoBlock);
  assert.deepEqual(rNoBlock.map((t) => t.id), ['GOOD']);
  assertValidSolution(pUnplacedNoBlock, rNoBlock);
});

test('spacing, grid alignment, exact Euclidean reach, strict shortening, negative coords and no -0', () => {
  // 1. gapNm = 0 allows exact touching without overlap
  const pZeroGap = {
    usable: box(-20 * MM, -20 * MM, 20 * MM, 20 * MM),
    anchor: box(-5 * MM, -5 * MM, 5 * MM, 5 * MM),
    obstacles: [box(5 * MM, 1 * MM, 9 * MM, 5 * MM)],
    gapNm: 0,
    gridNm: 0.1 * MM,
    maxReachNm: 6 * MM,
    parts: [
      offBoardPart('Z1', { w: 2 * MM, h: 1 * MM, origX: -50 * MM, origY: 0, targetX: 4.8 * MM, targetY: 0.5 * MM }),
      offBoardPart('Z2', { w: 2 * MM, h: 1 * MM, origX: -50 * MM, origY: -2 * MM, targetX: 4.8 * MM, targetY: -0.5 * MM }),
    ],
  };
  const rZero = solvePeripherals(pZeroGap);
  assert.equal(rZero.length, 2);
  const mZero = assertValidSolution(pZeroGap, rZero);
  assert.equal(mZero.get('Z1').box.minXNm, 5 * MM);
  assert.equal(mZero.get('Z2').box.minXNm, 5 * MM);
  assert.ok(Object.is(mZero.get('Z1').dyNm, 0), 'zero dyNm must be +0 not -0');

  // 2. Non-grid-aligned initial coordinates still yield dxNm/dyNm as exact multiples of gridNm
  const pOffGrid = {
    usable: box(0, 0, 40 * MM, 40 * MM),
    anchor: box(10 * MM, 10 * MM, 20 * MM, 20 * MM),
    obstacles: [],
    gapNm: 0.5 * MM,
    gridNm: 100_000,
    maxReachNm: 6 * MM,
    parts: [
      {
        id: 'OFFGRID',
        bounds: box(100_023_456, 100_077_777, 102_023_456, 101_077_777),
        pin: { xNm: 100_323_456, yNm: 100_577_777 },
        target: { xNm: 19_800_000, yNm: 15_000_000 },
      },
    ],
  };
  const rOffGrid = solvePeripherals(pOffGrid);
  assert.equal(rOffGrid.length, 1);
  assertValidSolution(pOffGrid, rOffGrid);

  // 3. Exact 3-4-5 Euclidean reach boundary (5mm exact passes; 5mm - 1nm fails!)
  // Anchor [0..10mm, 0..10mm], target at (10mm, 10mm), usable forces part to sit ONLY at pin=(13mm, 14mm)
  const makeReachCase = (maxReachNm) => ({
    usable: box(13 * MM, 14 * MM, 15 * MM, 15 * MM),
    anchor: box(0, 0, 10 * MM, 10 * MM),
    obstacles: [],
    gapNm: 0.5 * MM,
    gridNm: 1 * MM,
    maxReachNm,
    parts: [
      {
        id: 'DIAG',
        bounds: box(100 * MM, 100 * MM, 102 * MM, 101 * MM),
        pin: { xNm: 100 * MM, yNm: 100 * MM }, // pin at bottom-left corner of bounds
        target: { xNm: 10 * MM, yNm: 10 * MM },
      },
    ],
  });
  const rExact = solvePeripherals(makeReachCase(5 * MM));
  assert.equal(rExact.length, 1, 'exact 3-4-5 reach must be accepted');
  assertValidSolution(makeReachCase(5 * MM), rExact);
  assert.equal(solvePeripherals(makeReachCase(5 * MM - 1)).length, 0, '5mm - 1nm must be rejected');

  // 4. Strict shortening required: part already at 2mm from target cannot stay at >= 2mm,
  // and origDist === 0 is also skipped.
  const pAlreadyClose = {
    usable: box(12 * MM, 10 * MM, 20 * MM, 20 * MM),
    anchor: box(0, 0, 10 * MM, 20 * MM),
    obstacles: [],
    gapNm: 2 * MM,
    gridNm: 1 * MM,
    maxReachNm: 10 * MM,
    parts: [
      {
        id: 'NO_SHRINK',
        bounds: box(12 * MM, 14 * MM, 14 * MM, 15 * MM),
        pin: { xNm: 12 * MM, yNm: 14.5 * MM }, // already at dist = 2mm (closest possible!)
        target: { xNm: 10 * MM, yNm: 14.5 * MM },
      },
      {
        id: 'ZERO_ORIG_DIST',
        bounds: box(9 * MM, 14 * MM, 11 * MM, 15 * MM),
        pin: { xNm: 10 * MM, yNm: 14.5 * MM }, // origDist === 0
        target: { xNm: 10 * MM, yNm: 14.5 * MM },
      },
    ],
  };
  assert.deepEqual(solvePeripherals(pAlreadyClose), [], 'must skip when distance cannot strictly decrease');

  // 5. Two decoupling caps sharing the exact same anchor target pin (mixed sizes, order-invariant)
  const pSharedPin = {
    usable: box(0, 0, 40 * MM, 40 * MM),
    anchor: box(15 * MM, 15 * MM, 25 * MM, 25 * MM),
    obstacles: [],
    gapNm: 0.4 * MM,
    gridNm: 0.1 * MM,
    maxReachNm: 6 * MM,
    parts: [
      offBoardPart('C_SMALL', { w: 1.0 * MM, h: 0.6 * MM, origX: 100 * MM, origY: 100 * MM, targetX: 20 * MM, targetY: 15.2 * MM }),
      offBoardPart('C_BULK', { w: 2.4 * MM, h: 1.4 * MM, origX: 110 * MM, origY: 100 * MM, targetX: 20 * MM, targetY: 15.2 * MM }),
    ],
  };
  const rShared1 = solvePeripherals(pSharedPin);
  const rShared2 = solvePeripherals({ ...pSharedPin, parts: [...pSharedPin.parts].reverse() });
  assert.equal(rShared1.length, 2);
  assert.deepEqual(rShared1, rShared2, 'shared-target placement must be order-invariant');
  assertValidSolution(pSharedPin, rShared1);
});

test('anchor straddling usable edge and heavy obstacle budget stress stay valid, fast, and deterministic', () => {
  // Anchor extends past usable.minXNm (e.g. edge connector body outside inset usable)
  const pStraddle = {
    usable: box(0, 0, 30 * MM, 30 * MM),
    anchor: box(-4 * MM, 10 * MM, 4 * MM, 20 * MM),
    obstacles: [],
    gapNm: 0.5 * MM,
    gridNm: 0.1 * MM,
    maxReachNm: 6 * MM,
    parts: [
      offBoardPart('S1', { w: 1.6 * MM, h: 0.8 * MM, targetX: 3.8 * MM, targetY: 13 * MM }),
      offBoardPart('S2', { w: 1.6 * MM, h: 0.8 * MM, targetX: 3.8 * MM, targetY: 17 * MM }),
    ],
  };
  const rStraddle = solvePeripherals(pStraddle);
  assert.equal(rStraddle.length, 2);
  assertValidSolution(pStraddle, rStraddle);

  // Heavy obstacle field (200 obstacles) + 12 parts stays within bounded search budget & fast
  const obstacles = [];
  for (let i = 0; i < 200; i++) {
    const x = (2 + (i % 20) * 3) * MM;
    const y = (2 + Math.floor(i / 20) * 6) * MM;
    // Leave anchor core [25..35, 25..35] clear-ish around immediate perimeter while keeping obstacles dense nearby
    if (x >= 23 * MM && x <= 37 * MM && y >= 23 * MM && y <= 37 * MM) continue;
    obstacles.push(box(x, y, x + 1.2 * MM, y + 1.2 * MM));
  }
  const parts = Array.from({ length: 12 }, (_, i) =>
    offBoardPart(`H${i}`, {
      w: 1.7 * MM,
      h: 0.9 * MM,
      origX: (150 + i * 3) * MM,
      origY: 150 * MM,
      targetX: i < 6 ? (26 + i * 1.5) * MM : 34.7 * MM,
      targetY: i < 6 ? 25.3 * MM : (26 + (i - 6) * 1.5) * MM,
    }),
  );
  const pStress = {
    usable: box(0, 0, 70 * MM, 70 * MM),
    anchor: box(25 * MM, 25 * MM, 35 * MM, 35 * MM),
    obstacles,
    parts,
    gapNm: 0.4 * MM,
    gridNm: 0.5 * MM, // coarse grid with non-grid-multiple part dimensions
    maxReachNm: 10 * MM,
  };
  const t0 = performance.now();
  const rStress = solvePeripherals(pStress);
  const elapsedMs = performance.now() - t0;
  assert.equal(rStress.length, 12);
  assertValidSolution(pStress, rStress);
  assert.ok(elapsedMs < 300, `stress case took too long: ${elapsedMs.toFixed(1)}ms`);
  assert.deepEqual(
    solvePeripherals({
      ...pStress,
      parts: seededShuffle(parts, 42),
      obstacles: seededShuffle(obstacles, 99),
    }),
    rStress,
  );
});

test('stability and order invariance on 24-part 4-side layout with obstacles', () => {
  const anchor = box(20 * MM, 20 * MM, 36 * MM, 36 * MM);
  const gapNm = 0.4 * MM;
  const gridNm = 0.05 * MM;

  const parts = [];
  // 6 parts per side = 24 parts, mixed sizes & off-center pins
  for (let i = 0; i < 6; i++) {
    const small = i % 2 === 0;
    const w = (small ? 1.4 : 2.0) * MM;
    const h = (small ? 0.8 : 1.2) * MM;
    parts.push(
      offBoardPart(`L${i}`, {
        w: h,
        h: w,
        origX: (100 + i * 3) * MM,
        origY: 100 * MM,
        pinOffX: h - 0.25 * MM,
        pinOffY: w / 2,
        targetX: 20.3 * MM,
        targetY: (22 + i * 2.4) * MM,
      }),
      offBoardPart(`R${i}`, {
        w: h,
        h: w,
        origX: (100 + i * 3) * MM,
        origY: 110 * MM,
        pinOffX: 0.25 * MM,
        pinOffY: w / 2,
        targetX: 35.7 * MM,
        targetY: (22.5 + i * 2.1) * MM,
      }),
      offBoardPart(`B${i}`, {
        w,
        h,
        origX: (100 + i * 3) * MM,
        origY: 120 * MM,
        pinOffX: w / 2,
        pinOffY: h - 0.25 * MM,
        targetX: (22 + i * 2.3) * MM,
        targetY: 20.3 * MM,
      }),
      offBoardPart(`T${i}`, {
        w,
        h,
        origX: (100 + i * 3) * MM,
        origY: 130 * MM,
        pinOffX: w / 2,
        pinOffY: 0.25 * MM,
        targetX: (23 + i * 1.6) * MM,
        targetY: 35.7 * MM,
      }),
    );
  }
  assert.equal(parts.length, 24);

  const obstacles = [
    box(16 * MM, 26 * MM, 19.2 * MM, 29 * MM),
    box(36.8 * MM, 24 * MM, 39 * MM, 26.5 * MM),
    box(25 * MM, 17 * MM, 29 * MM, 19.3 * MM),
    box(27 * MM, 36.8 * MM, 30 * MM, 39.2 * MM),
    box(5 * MM, 5 * MM, 10 * MM, 10 * MM),
    box(46 * MM, 46 * MM, 52 * MM, 52 * MM),
  ];

  const baseProblem = {
    usable: box(4 * MM, 4 * MM, 52 * MM, 52 * MM),
    anchor,
    obstacles,
    parts,
    gapNm,
    gridNm,
    maxReachNm: 9 * MM,
  };

  const t0 = performance.now();
  const baseline = solvePeripherals(baseProblem);
  const elapsedMs = performance.now() - t0;

  assert.equal(baseline.length, 24, 'all 24 peripherals should place cleanly');
  assertValidSolution(baseProblem, baseline);
  assert.ok(elapsedMs < 300, `24-part solve should be well within budget, took ${elapsedMs.toFixed(1)}ms`);

  // Repeat call determinism
  assert.deepEqual(solvePeripherals(baseProblem), baseline);

  // Input order invariance across reversed and seeded-shuffled parts & obstacles
  assert.deepEqual(
    solvePeripherals({
      ...baseProblem,
      parts: [...parts].reverse(),
      obstacles: [...obstacles].reverse(),
    }),
    baseline,
  );
  for (let seed = 1; seed <= 12; seed++) {
    const permuted = {
      ...baseProblem,
      parts: seededShuffle(parts, seed * 97),
      obstacles: seededShuffle(obstacles, seed * 31 + 7),
    };
    assert.deepEqual(solvePeripherals(permuted), baseline, `permutation seed ${seed} altered output`);
  }
});

test('invalid inputs are rejected and empty parts returns []', () => {
  const valid = {
    usable: box(0, 0, 50 * MM, 50 * MM),
    anchor: box(20 * MM, 20 * MM, 30 * MM, 30 * MM),
    obstacles: [],
    parts: [],
    gapNm: 0.5 * MM,
    gridNm: 0.1 * MM,
    maxReachNm: 5 * MM,
  };
  assert.deepEqual(solvePeripherals(valid), []);

  const invalidCases = [
    null,
    undefined,
    [],
    'bad',
    { ...valid, usable: box(10, 0, 10, 10) },
    { ...valid, usable: box(0, 10, 10, 5) },
    { ...valid, usable: { minXNm: NaN, minYNm: 0, maxXNm: 10, maxYNm: 10 } },
    { ...valid, anchor: box(20, 20, 19, 30) },
    { ...valid, obstacles: 'not-array' },
    { ...valid, obstacles: [box(0, 0, 0, 10)] },
    { ...valid, parts: 'not-array' },
    { ...valid, gapNm: -1 },
    { ...valid, gapNm: Number.POSITIVE_INFINITY },
    { ...valid, gridNm: 0 },
    { ...valid, gridNm: -100 },
    { ...valid, gridNm: 1e-100 },
    { ...valid, maxReachNm: 0 },
    { ...valid, maxReachNm: -5 },
    { ...valid, maxReachNm: NaN },
    {
      ...valid,
      parts: [offBoardPart('', { targetX: 25 * MM, targetY: 20 * MM })],
    },
    {
      ...valid,
      parts: [
        offBoardPart('DUP', { targetX: 25 * MM, targetY: 20 * MM }),
        offBoardPart('DUP', { targetX: 26 * MM, targetY: 20 * MM }),
      ],
    },
    {
      ...valid,
      parts: [
        {
          id: 'BAD_BOUNDS',
          bounds: box(5, 5, 5, 10),
          pin: { xNm: 5, yNm: 6 },
          target: { xNm: 25 * MM, yNm: 20 * MM },
        },
      ],
    },
    {
      ...valid,
      parts: [
        {
          id: 'BAD_PIN',
          bounds: box(0, 0, 10, 10),
          pin: { xNm: Infinity, yNm: 5 },
          target: { xNm: 25 * MM, yNm: 20 * MM },
        },
      ],
    },
    {
      ...valid,
      parts: [
        {
          id: 'BAD_TARGET',
          bounds: box(0, 0, 10, 10),
          pin: { xNm: 5, yNm: 5 },
          target: { xNm: 25 * MM, yNm: NaN },
        },
      ],
    },
  ];

  for (let i = 0; i < invalidCases.length; i++) {
    assert.throws(
      () => solvePeripherals(invalidCases[i]),
      `invalid case #${i} should throw`,
    );
  }
});

test('peripheralSolver.ts is browser-pure with no Node runtime dependencies', () => {
  const src = readFileSync(new URL('../src/pcb/peripheralSolver.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /['"]node:/, 'must not import node:* modules');
  assert.doesNotMatch(src, /\brequire\s*\(/, 'must not call require()');
  assert.doesNotMatch(src, /\bprocess\b/, 'must not reference Node process global');
  assert.doesNotMatch(src, /\bBuffer\b/, 'must not reference Node Buffer global');
});

test('choose a side using both pads: no long connection across an outward-facing resistor',()=>{
  // Measured C25804 footprint, 2 mil displacement grid. Both R pins are on
  // their right side; simply choosing the nearest U edge strands R1's pin.
  const make=(id,x,y,side)=>offBoardPart(id,{w:2922574,h:1473606,
    origX:x*25400-1461287,origY:y*25400-736803,pinOffX:1461287+753364,
    targetX:900*25400+side*753364,targetY:-900*25400});
  const problem={usable:box(500000,-45220000,45220000,-500000),
    anchor:box(21398713,-23596803,24321287,-22123197),gapNm:300000,gridNm:50800,maxReachNm:8000000,
    obstacles:[],parts:[make('R1',2600,-600,1),make('R2',2500,-900,-1)]};
  const result=solvePeripherals(problem);assert.equal(result.length,2);
  const placed=assertValidSolution(problem,result);
  for (const p of problem.parts){const {pin}=placed.get(p.id);
    assert.ok(Math.hypot(pin.xNm-p.target.xNm,pin.yNm-p.target.yNm)<1.81*MM,p.id);
  }
});
