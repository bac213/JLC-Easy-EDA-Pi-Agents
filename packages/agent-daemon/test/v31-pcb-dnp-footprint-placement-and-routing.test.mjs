import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { buildAutoDesignatorsSilkPatch } from '../dist/pcb/silk/autoDesignators.js';
import { computeTwoPinSmdBodyGapNm } from '../dist/pcb/rust-bridge/route3d.js';

const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const mm = (v) => Math.round(v * 1e6);

function makePart(ref, xMm, yMm, wMm, hMm, pins, opts = {}) {
  const layer = opts.layer ?? 1;
  return {
    id: `part_${ref}`,
    ref,
    name: opts.name ?? ref,
    layer,
    rotation: 0,
    xNm: mm(xMm),
    yNm: mm(yMm),
    fixed: Boolean(opts.fixed),
    addIntoBom: opts.addIntoBom,
    frame: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    pins: pins.map((p) => ({
      number: p.num,
      net: p.net,
      layer: p.layer ?? layer,
      xNm: mm(xMm + p.dx),
      yNm: mm(yMm + p.dy),
      bounds: {
        minXNm: mm(xMm + p.dx - (p.w ?? 0.5) / 2),
        maxXNm: mm(xMm + p.dx + (p.w ?? 0.5) / 2),
        minYNm: mm(yMm + p.dy - (p.h ?? 0.5) / 2),
        maxYNm: mm(yMm + p.dy + (p.h ?? 0.5) / 2),
      },
    })),
  };
}

function makeSceneWithDnp() {
  return {
    board: { minXNm: mm(0), maxXNm: mm(50), minYNm: mm(0), maxYNm: mm(35) },
    parts: [
      makePart(
        'U4',
        15,
        15,
        4,
        4,
        [
          { num: '4', net: 'NFC_AC0', dx: 1.5, dy: 0.5 },
          { num: '5', net: 'NFC_AC1', dx: 1.5, dy: -0.5 },
        ],
        { addIntoBom: true },
      ),
      makePart(
        'C24',
        25,
        15,
        1.6,
        0.8,
        [
          { num: '1', net: 'NFC_AC0', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'NFC_AC1', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ],
        { addIntoBom: true },
      ),
      // Real PCB-resident DNP trim capacitor (addIntoBom=false, imported with real copper pads!)
      makePart(
        'C28',
        -10,
        -10,
        1.6,
        0.8,
        [
          { num: '1', net: 'NFC_AC0', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'NFC_AC1', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ],
        { addIntoBom: false },
      ),
      // Real PCB-resident DNP backup battery holder (addIntoBom=false)
      makePart(
        'J2',
        -20,
        -10,
        6,
        6,
        [
          { num: '1', net: 'GND', dx: -2, dy: 0 },
          { num: '2', net: 'VBAT_CR2032', dx: 2, dy: 0 },
        ],
        { addIntoBom: false },
      ),
      // Mechanical mounting hole (non-BOM, no net)
      makePart('MH1', 3, 3, 3.2, 3.2, [{ num: '1', net: '', dx: 0, dy: 0, layer: 12 }], {
        addIntoBom: false,
        fixed: true,
      }),
    ],
    obstacles: [],
    tracks: [],
    vias: [],
  };
}

describe('v31 PCB DNP footprint placement, validation, body-gap & silkscreen fixes', () => {
  test('1. reviewStagedPatch ALLOWS moving PCB-resident DNP footprints (C28, J2) with schematic_ok=true while still blocking phantom non-PCB refs', async () => {
    const ws = makeTmp('v31-pcb-dnp-');
    const edaDir = path.join(ws, '.eda-agent');
    fs.mkdirSync(edaDir, { recursive: true });
    fs.writeFileSync(
      path.join(edaDir, 'pcb-brief.yaml'),
      [
        'schema_version: pcb-brief/v1',
        'source: agent_contract',
        'project_name: dnp-test',
        'pcb_id: PCB1',
        'dnp_refs: [C28, J2]',
        'modules:',
        '  - id: T4-nfc',
        '    name: NFC',
        '    role: NFC matching',
        '    archetype: ic_star',
        '    anchor_refs: [U4]',
        '    refs: [U4, C24, C28, J2]',
        '    dnp_refs: [C28, J2]',
        'nets:',
        '  - name: NFC_AC0',
        '    pins: [U4.4, C24.1, C28.1]',
        '  - name: NFC_AC1',
        '    pins: [U4.5, C24.2, C28.2]',
        '  - name: GND',
        '    pins: [J2.1]',
        '  - name: VBAT_CR2032',
        '    pins: [J2.2]',
      ].join('\n'),
      'utf8',
    );

    const scene = makeSceneWithDnp();
    const stagedDir = path.join(edaDir, 'pcb-staged');
    fs.mkdirSync(stagedDir, { recursive: true });
    const writeStaged = (id, patch) => {
      fs.writeFileSync(
        path.join(stagedDir, `${id}.json`),
        JSON.stringify({
          staged_id: id,
          status: 'pending_review',
          source: 'macro_pack',
          label: id,
          created_at: new Date().toISOString(),
          patch,
        }),
        'utf8',
      );
    };

    const svc = createBlockFirstService({
      toolStore: new PcbToolLibraryStore(path.join(ws, 'tool-library.db')),
      bridge: { callEda: async () => null },
      patchService: {
        captureLiveScene: async () => ({ scene }),
        resolveLockedRefs: () => new Set(['MH1']),
        applyPatch: async () => ({ ok: true }),
      },
      workspaceDir: ws,
    });

    try {
      // Stage a valid patch placing active parts + real PCB-resident DNP footprints C28 & J2
      writeStaged('stg_dnp_ok', {
        moveParts: [
          { ref: 'U4', xMm: 15, yMm: 15, rotationDeg: 0, layer: 1 },
          { ref: 'C24', xMm: 25, yMm: 15, rotationDeg: 0, layer: 1 },
          { ref: 'C28', xMm: 25, yMm: 20, rotationDeg: 0, layer: 1 },
          { ref: 'J2', xMm: 38, yMm: 20, rotationDeg: 0, layer: 1 },
        ],
      });
      const revValid = await svc.reviewStagedPatch({ staged_id: 'stg_dnp_ok', workspaceDir: ws });
      expect(revValid.ok).toBe(true);
      expect(revValid.verdict).toBe('pass');
      expect(revValid.ready_to_land).toBe(true);
      expect(revValid.physical_validation.ok).toBe(true);
      expect(revValid.schematic_consistency.ok).toBe(true);
      expect(revValid.schematic_consistency.errors).toEqual([]);
      expect(revValid.schematic_consistency.placed_dnp_refs.sort()).toEqual(['C28', 'J2']);

      // Phantom non-PCB ref (e.g. add_into_pcb=false virtual part or typo) MUST STILL fail!
      writeStaged('stg_phantom', {
        moveParts: [
          { ref: 'U4', xMm: 15, yMm: 15, rotationDeg: 0, layer: 1 },
          { ref: 'C24', xMm: 25, yMm: 15, rotationDeg: 0, layer: 1 },
          { ref: 'GHOST99', xMm: 30, yMm: 20, rotationDeg: 0, layer: 1 },
        ],
      });
      const revPhantom = await svc.reviewStagedPatch({ staged_id: 'stg_phantom', workspaceDir: ws });
      expect(revPhantom.verdict).toBe('fail');
      expect(revPhantom.schematic_consistency.ok).toBe(false);
      expect(revPhantom.schematic_consistency.errors.some((e) => e.includes('GHOST99'))).toBe(true);
    } finally {
      svc.toolStore?.close?.();
    }
  });

  test('2. validatePcbPatchOffline catches collisions AND via-in-pad on moved in-board DNP footprints (no longer blind)', () => {
    const scene = makeSceneWithDnp();

    // Moving DNP C28 right on top of active C24 at (25, 15) MUST trigger a collision error!
    const collideVal = validatePcbPatchOffline(scene, {
      moveParts: [
        { ref: 'C24', xMm: 25, yMm: 15, rotationDeg: 0, layer: 1 },
        { ref: 'C28', xMm: 25, yMm: 15, rotationDeg: 0, layer: 1 },
      ],
    });
    expect(collideVal.ok).toBe(false);
    expect(collideVal.errors.some((e) => e.includes('C24') && e.includes('C28'))).toBe(true);

    // Dropping a via straight inside moved DNP C28's copper pad at (24.5, 20) MUST trigger Via-in-Pad error!
    const viaInDnpPad = validatePcbPatchOffline(scene, {
      moveParts: [{ ref: 'C28', xMm: 25, yMm: 20, rotationDeg: 0, layer: 1 }],
      addVias: [{ net: 'NFC_AC0', xMm: 24.5, yMm: 20, holeMm: 0.3, diameterMm: 0.5 }],
    });
    expect(viaInDnpPad.ok).toBe(false);
    expect(viaInDnpPad.errors.some((e) => e.includes('C28') || e.includes('盘中孔'))).toBe(true);
  });

  test('3. computeTwoPinSmdBodyGapNm protects DNP 2-pin SMD belly, and autoDesignators labels in-board DNP footprints while skipping MH1', () => {
    const scene = makeSceneWithDnp();
    // Move C28 into the board at (25, 20)
    const c28 = scene.parts.find((p) => p.ref === 'C28');
    c28.xNm = mm(25);
    c28.yNm = mm(20);
    c28.frame = { minXNm: mm(24.2), maxXNm: mm(25.8), minYNm: mm(19.6), maxYNm: mm(20.4) };
    c28.bounds = { ...c28.frame };
    c28.pins[0].xNm = mm(24.5);
    c28.pins[0].yNm = mm(20);
    c28.pins[0].bounds = { minXNm: mm(24.25), maxXNm: mm(24.75), minYNm: mm(19.7), maxYNm: mm(20.3) };
    c28.pins[1].xNm = mm(25.5);
    c28.pins[1].yNm = mm(20);
    c28.pins[1].bounds = { minXNm: mm(25.25), maxXNm: mm(25.75), minYNm: mm(19.7), maxYNm: mm(20.3) };

    const gap = computeTwoPinSmdBodyGapNm(c28);
    expect(gap).toBeDefined();
    expect(gap.layer).toBe(1);

    const silkRes = buildAutoDesignatorsSilkPatch(scene, { sides: ['top'] });
    const movedRefs = (silkRes.patch.moveDesignators ?? []).map((d) => d.ref);
    expect(movedRefs).toContain('U4');
    expect(movedRefs).toContain('C24');
    expect(movedRefs).toContain('C28'); // in-board netted DNP footprint gets clean silkscreen label!
    expect(movedRefs).not.toContain('J2'); // out-of-board DNP skipped
    expect(movedRefs).not.toContain('MH1'); // mechanical mounting hole skipped
  });
});
