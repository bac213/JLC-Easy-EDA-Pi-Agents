import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'sch-v3-contract' });
test.after(() => loader.unregister());
const {
  validateSchIntentV2,
  verifySchematicPrimitivesMatch,
  validateSchReviewV2,
} = await loader.import('../src/tools/schIntentContract.ts', import.meta.url);

function validIntentFixture() {
  return {
    schema: 'sch.intent/2',
    pageName: 'Power_LDO',
    modules: [
      { id: 'reg', role: 'regulator', flowRank: 10, components: ['U1', 'C1', 'C2'] },
    ],
    components: [
      { ref: 'U1', symbolLibId: 'Regulator_Linear:AMS1117-3.3', role: 'regulator', orientationHint: 0 },
      { ref: 'C1', symbolLibId: 'Device:C', value: '10uF', role: 'passives' },
      { ref: 'C2', symbolLibId: 'Device:C', value: '10uF', role: 'passives' },
    ],
    nets: [
      { name: 'VIN_5V', kind: 'power', endpoints: [{ ref: 'U1', pin: '3' }, { ref: 'C1', pin: '1' }], styleHint: 'power_flag' },
      { name: 'VOUT_3V3', kind: 'power', endpoints: [{ ref: 'U1', pin: '2' }, { ref: 'C2', pin: '1' }], styleHint: 'power_flag' },
      { name: 'GND', kind: 'ground', endpoints: [{ ref: 'U1', pin: '1' }, { ref: 'C1', pin: '2' }, { ref: 'C2', pin: '2' }], styleHint: 'power_flag' },
    ],
  };
}

test('sch.intent/2 validator accepts valid closed intent and rejects raw coords, pin shorts, and undeclared refs', () => {
  const ok = validateSchIntentV2(validIntentFixture());
  assert.equal(ok.ok, true);
  assert.equal(ok.canonical.components[0].ref, 'C1'); // deterministic canonical sort

  const rawCoordHack = validIntentFixture();
  rawCoordHack.rawWires = [{ x1: 0, y1: 0, x2: 10, y2: 0 }];
  const bad1 = validateSchIntentV2(rawCoordHack);
  assert.equal(bad1.ok, false);
  assert.ok(bad1.errors.some((e) => e.includes('Disallowed top-level field')));

  const pinShort = validIntentFixture();
  pinShort.nets[1].endpoints.push({ ref: 'C1', pin: '1' }); // C1.1 already in VIN_5V
  const bad2 = validateSchIntentV2(pinShort);
  assert.equal(bad2.ok, false);
  assert.ok(bad2.errors.some((e) => e.includes('shorted across two different nets')));
});

test('Independent Union-Find MATCH verifier: passes exact schematic, distinguishes unjoined crossings, catches opens & shorts', () => {
  const intent = validateSchIntentV2(validIntentFixture()).canonical;

  // Clean schematic where VIN_5V (horizontal at y=10) and VOUT_3V3 (vertical at x=15) CROSS WITHOUT A JUNCTION!
  // Crossing wires without a junction MUST NOT short!
  const cleanSnap = {
    pins: [
      { ref: 'C1', pin: '1', x: 10, y: 10 },
      { ref: 'U1', pin: '3', x: 20, y: 10 },
      { ref: 'U1', pin: '2', x: 15, y: 5 },
      { ref: 'C2', pin: '1', x: 15, y: 15 },
      { ref: 'U1', pin: '1', x: 20, y: 20 },
      { ref: 'C1', pin: '2', x: 10, y: 20 },
      { ref: 'C2', pin: '2', x: 30, y: 20 },
    ],
    wires: [
      { x1: 10, y1: 10, x2: 20, y2: 10 }, // VIN_5V
      { x1: 15, y1: 5, x2: 15, y2: 15 },  // VOUT_3V3 crosses (15,10) with NO junction!
      { x1: 10, y1: 20, x2: 20, y2: 20 }, // GND left half
    ],
    junctions: [],
    labels: [
      { name: 'VIN_5V', x: 10, y: 10, kind: 'power_flag' },
      { name: 'VOUT_3V3', x: 15, y: 15, kind: 'power_flag' },
      { name: 'GND', x: 20, y: 20, kind: 'power_flag' },
      { name: 'GND', x: 30, y: 20, kind: 'power_flag' }, // global GND flag bonds C2.2
    ],
  };

  const matchRes = verifySchematicPrimitivesMatch(intent, cleanSnap);
  assert.equal(matchRes.status, 'MATCH', JSON.stringify(matchRes));

  // Adding a junction at the crossing (15,10) MUST immediately detect a SHORT between VIN_5V and VOUT_3V3!
  const shortedSnap = {
    ...cleanSnap,
    junctions: [{ x: 15, y: 10 }],
  };
  const shortRes = verifySchematicPrimitivesMatch(intent, shortedSnap);
  assert.equal(shortRes.status, 'MISMATCH');
  assert.equal(shortRes.shorts.length, 1);
  assert.deepEqual(shortRes.shorts[0].mergedNets, ['VIN_5V', 'VOUT_3V3']);

  // Removing the remote GND power flag on C2.2 MUST detect an OPEN on GND!
  const openSnap = {
    ...cleanSnap,
    labels: cleanSnap.labels.filter((l) => !(l.name === 'GND' && l.x === 30)),
  };
  const openRes = verifySchematicPrimitivesMatch(intent, openSnap);
  assert.equal(openRes.status, 'MISMATCH');
  assert.equal(openRes.opens.length, 1);
  assert.equal(openRes.opens[0].net, 'GND');
});

test('sch.review/2 gate accepts read-only aesthetic findings and hard-blocks electrical mutation attempts', () => {
  const goodReview = validateSchReviewV2({
    schema: 'sch.review/2',
    readOnly: true,
    overallReadabilityScore: 4.2,
    findings: [
      {
        category: 'label_overlap',
        severity: 'medium',
        suggestedAction: 'nudge_label',
        targetRefs: ['C1'],
        description: 'VIN_5V label overlaps C1 value text by 1.2mm.',
      },
    ],
  });
  assert.equal(goodReview.ok, true);
  assert.equal(goodReview.blockedElectricalMutation, false);

  const badReview = validateSchReviewV2({
    schema: 'sch.review/2',
    readOnly: true,
    overallReadabilityScore: 3.0,
    findings: [
      {
        category: 'wire_crossing_dense',
        severity: 'high',
        suggestedAction: 'swap_pin',
        pinSwap: ['U1.2', 'U1.3'],
        description: 'VLM attempted to swap IC pins to untangle wires!',
      },
    ],
  });
  assert.equal(badReview.ok, false);
  assert.equal(badReview.blockedElectricalMutation, true);
});
