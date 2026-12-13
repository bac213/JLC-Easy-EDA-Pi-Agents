import assert from 'node:assert/strict';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { padBounds } = await tsImport('../src/pcb/padBounds.ts', import.meta.url);

const SHAPES = ['RECT', 'ELLIPSE', 'OVAL'];

function sampleBoundary(kind, widthNm, heightNm, steps = 720) {
  const a = widthNm / 2;
  const b = heightNm / 2;
  const pts = [];
  if (kind === 'RECT') {
    pts.push([-a, -b], [a, -b], [a, b], [-a, b]);
  } else if (kind === 'ELLIPSE') {
    for (let i = 0; i < steps; i++) {
      const t = (2 * Math.PI * i) / steps;
      pts.push([a * Math.cos(t), b * Math.sin(t)]);
    }
  } else if (kind === 'OVAL') {
    if (a >= b) {
      const r = b;
      const d = a - b;
      for (let i = 0; i <= steps / 2; i++) {
        const t = -Math.PI / 2 + (Math.PI * i) / (steps / 2);
        pts.push([d + r * Math.cos(t), r * Math.sin(t)]);
        pts.push([-d - r * Math.cos(t), -r * Math.sin(t)]);
      }
    } else {
      const r = a;
      const d = b - a;
      for (let i = 0; i <= steps / 2; i++) {
        const t = (Math.PI * i) / (steps / 2);
        pts.push([r * Math.cos(t), d + r * Math.sin(t)]);
        pts.push([-r * Math.cos(t), -d - r * Math.sin(t)]);
      }
    }
  }
  return pts;
}

test('orthogonal angles are exact without +1nm bloat for all shapes and multi-turn/negative angles', () => {
  // 2mm x 0.5mm triggers +1nm bloat under naive Math.cos(Math.PI / 2) = 6.12e-17.
  const w = 2_000_000;
  const h = 500_000;
  const xNm = -1_250_000;
  const yNm = 3_750_000;

  for (const kind of SHAPES) {
    for (const deg of [0, -0, 180, -180, 360, -360, 720, -720]) {
      assert.deepEqual(
        padBounds({ xNm, yNm, rotationDeg: deg, shape: { kind, widthNm: w, heightNm: h } }),
        { minXNm: xNm - 1_000_000, maxXNm: xNm + 1_000_000, minYNm: yNm - 250_000, maxYNm: yNm + 250_000 },
      );
    }
    for (const deg of [90, -90, 270, -270, 450, -450, 810, -810]) {
      assert.deepEqual(
        padBounds({ xNm, yNm, rotationDeg: deg, shape: { kind, widthNm: w, heightNm: h } }),
        { minXNm: xNm - 250_000, maxXNm: xNm + 250_000, minYNm: yNm - 1_000_000, maxYNm: yNm + 1_000_000 },
      );
    }
  }

  // High aspect ratio orthogonal pad (20mm x 0.1mm) still exact.
  assert.deepEqual(
    padBounds({ xNm: 0, yNm: 0, rotationDeg: 90, shape: { kind: 'RECT', widthNm: 20_000_000, heightNm: 100_000 } }),
    { minXNm: -50_000, maxXNm: 50_000, minYNm: -10_000_000, maxYNm: 10_000_000 },
  );
});

test('odd dimensions and fractional centers round outward to integer nm without -0', () => {
  // Odd widths at orthogonal angles round half-nm outward.
  assert.deepEqual(
    padBounds({ xNm: -100, yNm: 200, rotationDeg: 0, shape: { kind: 'RECT', widthNm: 1001, heightNm: 503 } }),
    { minXNm: -601, maxXNm: 401, minYNm: -52, maxYNm: 452 },
  );
  assert.deepEqual(
    padBounds({ xNm: -100, yNm: 200, rotationDeg: -90, shape: { kind: 'OVAL', widthNm: 1001, heightNm: 503 } }),
    { minXNm: -352, maxXNm: 152, minYNm: -301, maxYNm: 701 },
  );

  // Fractional center whose edges land on integers or -0.15 (Math.ceil(-0.15) is -0).
  const b1 = padBounds({ xNm: 0.5, yNm: -0.5, rotationDeg: 0, shape: { kind: 'RECT', widthNm: 3, heightNm: 3 } });
  assert.deepEqual(b1, { minXNm: -1, maxXNm: 2, minYNm: -2, maxYNm: 1 });

  const b2 = padBounds({ xNm: -0.25, yNm: -0.25, rotationDeg: 0, shape: { kind: 'ELLIPSE', widthNm: 0.2, heightNm: 0.2 } });
  assert.deepEqual(b2, { minXNm: -1, maxXNm: 0, minYNm: -1, maxYNm: 0 });
  assert.ok(Object.is(b2.maxXNm, 0));
  assert.ok(Object.is(b2.maxYNm, 0));
});

test('non-orthogonal 45 deg distinguishes RECT (conservative), OVAL (capsule), and ELLIPSE', () => {
  const base = { xNm: 10_000, yNm: -20_000, rotationDeg: 45 };
  const rect = padBounds({ ...base, shape: { kind: 'RECT', widthNm: 6_000_000, heightNm: 2_000_000, cornerRadiusNm: 250_000 } });
  const oval = padBounds({ ...base, shape: { kind: 'OVAL', widthNm: 6_000_000, heightNm: 2_000_000 } });
  const ellipse = padBounds({ ...base, shape: { kind: 'ELLIPSE', widthNm: 6_000_000, heightNm: 2_000_000 } });

  // a = 3e6, b = 1e6 at 45 deg:
  // RECT: (3e6 + 1e6) / sqrt(2) = 2_828_427.1247... -> 2_828_428
  // OVAL: (3e6 - 1e6) / sqrt(2) + 1e6 = 2_414_213.5623... -> 2_414_214
  // ELLIPSE: sqrt((9e12 + 1e12) / 2) = 2_236_067.9774... -> 2_236_068
  assert.deepEqual(rect, { minXNm: 10_000 - 2_828_428, maxXNm: 10_000 + 2_828_428, minYNm: -20_000 - 2_828_428, maxYNm: -20_000 + 2_828_428 });
  assert.deepEqual(oval, { minXNm: 10_000 - 2_414_214, maxXNm: 10_000 + 2_414_214, minYNm: -20_000 - 2_414_214, maxYNm: -20_000 + 2_414_214 });
  assert.deepEqual(ellipse, { minXNm: 10_000 - 2_236_068, maxXNm: 10_000 + 2_236_068, minYNm: -20_000 - 2_236_068, maxYNm: -20_000 + 2_236_068 });

  // Geometric nesting: ELLIPSE <= OVAL <= RECT.
  assert.ok(ellipse.maxXNm < oval.maxXNm && oval.maxXNm < rect.maxXNm);
});

test('circular ELLIPSE and OVAL (width === height) are rotation-invariant without +1nm drift', () => {
  for (const kind of ['ELLIPSE', 'OVAL']) {
    for (const deg of [0, 1, 17.5, 30, 45, 60, 89, -37, -143]) {
      assert.deepEqual(
        padBounds({ xNm: 500_000, yNm: -500_000, rotationDeg: deg, shape: { kind, widthNm: 1_000_000, heightNm: 1_000_000 } }),
        { minXNm: 0, maxXNm: 1_000_000, minYNm: -1_000_000, maxYNm: 0 },
      );
    }
  }
});

test('negative angles and equivalent mirror/wrapped angles yield identical AABBs', () => {
  for (const kind of SHAPES) {
    for (const deg of [15, 30, 37.5, 45, 60, 73.25]) {
      const ref = padBounds({ xNm: -300_000, yNm: 400_000, rotationDeg: deg, shape: { kind, widthNm: 4_000_000, heightNm: 1_500_000 } });
      for (const equiv of [-deg, 180 - deg, 180 + deg, -180 + deg, -180 - deg, deg + 360, deg - 360, deg - 720]) {
        assert.deepEqual(
          padBounds({ xNm: -300_000, yNm: 400_000, rotationDeg: equiv, shape: { kind, widthNm: 4_000_000, heightNm: 1_500_000 } }),
          ref,
          `${kind} at ${equiv} deg should match ${deg} deg`,
        );
      }
    }
  }
});

test('swapped width/height (tall pads, heightNm > widthNm) matches +90/-90 rotated horizontal pads', () => {
  // Explicit vertical OVAL (width < height) at 30 deg:
  // r = 1_000_000, d = 2_000_000, halfX = 2e6 * sin(30) + 1e6 = 2_000_000 (exact!),
  // halfY = 2e6 * cos(30) + 1e6 = 2_732_050.8075... -> 2_732_051.
  const tallOval30 = padBounds({
    xNm: 0, yNm: 0, rotationDeg: 30,
    shape: { kind: 'OVAL', widthNm: 2_000_000, heightNm: 6_000_000 },
  });
  assert.deepEqual(tallOval30, { minXNm: -2_000_000, maxXNm: 2_000_000, minYNm: -2_732_051, maxYNm: 2_732_051 });

  // Horizontal OVAL at 60 deg must match tall OVAL at 30 deg exactly.
  const wideOval60 = padBounds({
    xNm: 0, yNm: 0, rotationDeg: 60,
    shape: { kind: 'OVAL', widthNm: 6_000_000, heightNm: 2_000_000 },
  });
  assert.deepEqual(wideOval60, tallOval30);

  // General swap + 90 deg invariance across all shapes and angles.
  for (const kind of SHAPES) {
    for (const deg of [0, 12.3, 30, 45, 60, 77.7, 90, -25, -120]) {
      const wide = padBounds({ xNm: 123_456, yNm: -654_321, rotationDeg: deg, shape: { kind, widthNm: 5_000_000, heightNm: 1_200_000 } });
      const tallPlus = padBounds({ xNm: 123_456, yNm: -654_321, rotationDeg: deg + 90, shape: { kind, widthNm: 1_200_000, heightNm: 5_000_000 } });
      const tallMinus = padBounds({ xNm: 123_456, yNm: -654_321, rotationDeg: deg - 90, shape: { kind, widthNm: 1_200_000, heightNm: 5_000_000 } });
      assert.deepEqual(tallPlus, wide, `${kind} swap+90 at ${deg}`);
      assert.deepEqual(tallMinus, wide, `${kind} swap-90 at ${deg}`);
    }
  }
});

test('boundary sampling oracle confirms conservative containment and 1nm tightness', () => {
  const cases = [
    [3_000_000, 1_000_000],
    [1_000_000, 3_000_000], // swapped width/height
    [2_500_001, 750_003],
  ];
  const angles = [-143.5, -60, -37, -15, 0, 22.5, 30, 45, 67.25, 90, 128];

  for (const kind of SHAPES) {
    for (const [widthNm, heightNm] of cases) {
      const localPts = sampleBoundary(kind, widthNm, heightNm, 1440);
      for (const deg of angles) {
        const xNm = -250_000;
        const yNm = 750_000;
        const bounds = padBounds({ xNm, yNm, rotationDeg: deg, shape: { kind, widthNm, heightNm } });
        assert.ok(bounds);

        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [lx, ly] of localPts) {
          const bx = xNm + lx * c - ly * s;
          const by = yNm + lx * s + ly * c;
          if (bx < minX) minX = bx;
          if (bx > maxX) maxX = bx;
          if (by < minY) minY = by;
          if (by > maxY) maxY = by;
        }

        // Every sampled boundary point must be contained within integer bounds.
        assert.ok(bounds.minXNm <= minX + 1e-6, `${kind} ${deg}: minX ${bounds.minXNm} > ${minX}`);
        assert.ok(bounds.maxXNm >= maxX - 1e-6, `${kind} ${deg}: maxX ${bounds.maxXNm} < ${maxX}`);
        assert.ok(bounds.minYNm <= minY + 1e-6, `${kind} ${deg}: minY ${bounds.minYNm} > ${minY}`);
        assert.ok(bounds.maxYNm >= maxY - 1e-6, `${kind} ${deg}: maxY ${bounds.maxYNm} < ${maxY}`);

        // Tight outward rounding: sampled extremes stay within ~1nm (+ discretization margin) of bounds.
        const slack = 1.05 + Math.max(widthNm, heightNm) * 5e-6;
        assert.ok(minX - bounds.minXNm <= slack, `${kind} ${deg}: loose minX`);
        assert.ok(bounds.maxXNm - maxX <= slack, `${kind} ${deg}: loose maxX`);
        assert.ok(minY - bounds.minYNm <= slack, `${kind} ${deg}: loose minY`);
        assert.ok(bounds.maxYNm - maxY <= slack, `${kind} ${deg}: loose maxY`);
      }
    }
  }
});

test('unsupported shapes and invalid inputs return null instead of defaulting to zero', () => {
  const validShape = { kind: 'RECT', widthNm: 1000, heightNm: 2000 };
  const validPad = { xNm: 10, yNm: 20, rotationDeg: 0, shape: validShape };

  // Null / non-object pad or shape.
  for (const badPad of [null, undefined, 0, 'pad', { ...validPad, shape: null }, { ...validPad, shape: undefined }, { ...validPad, shape: 'RECT' }]) {
    assert.equal(padBounds(badPad), null);
  }

  // Unsupported or case-mismatched shape kinds.
  for (const kind of ['POLYGON', 'POLY', 'ROUNDRECT', 'CIRCLE', 'SLOT', 'RECTANGLE', 'rect', 'ellipse', 'oval', '', null, undefined, 123]) {
    assert.equal(padBounds({ ...validPad, shape: { kind, widthNm: 1000, heightNm: 2000 } }), null);
  }

  // Missing, zero, negative, or non-finite dimensions (never default to 0).
  for (const badDim of [undefined, null, 0, -0, -1, -1000, NaN, Infinity, -Infinity, '1000', true, Number.MIN_VALUE]) {
    assert.equal(padBounds({ ...validPad, shape: { kind: 'RECT', widthNm: badDim, heightNm: 1000 } }), null);
    assert.equal(padBounds({ ...validPad, shape: { kind: 'ELLIPSE', widthNm: 1000, heightNm: badDim } }), null);
    assert.equal(padBounds({ ...validPad, shape: { kind: 'OVAL', widthNm: badDim, heightNm: badDim } }), null);
  }
  assert.equal(padBounds({ ...validPad, shape: { kind: 'RECT' } }), null);
  assert.equal(padBounds({ ...validPad, shape: { kind: 'ELLIPSE', widthNm: 1000 } }), null);
  assert.equal(padBounds({ ...validPad, shape: { kind: 'OVAL', heightNm: 1000 } }), null);

  // Missing or non-finite coordinates / rotation (never default to 0).
  for (const badNum of [undefined, null, NaN, Infinity, -Infinity, '0', {}]) {
    assert.equal(padBounds({ ...validPad, xNm: badNum }), null);
    assert.equal(padBounds({ ...validPad, yNm: badNum }), null);
    assert.equal(padBounds({ ...validPad, rotationDeg: badNum }), null);
  }

  // Safe integer overflow returns null.
  assert.equal(padBounds({ xNm: Number.MAX_SAFE_INTEGER, yNm: 0, rotationDeg: 0, shape: validShape }), null);
  assert.equal(padBounds({ xNm: 1e20, yNm: 0, rotationDeg: 0, shape: validShape }), null);
  assert.equal(padBounds({ xNm: 0, yNm: 0, rotationDeg: 45, shape: { kind: 'RECT', widthNm: 1e20, heightNm: 1000 } }), null);
  assert.equal(padBounds({ xNm: 1e308, yNm: 0, rotationDeg: 0, shape: { kind: 'OVAL', widthNm: 1e308, heightNm: 1000 } }), null);
});
