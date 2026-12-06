#!/usr/bin/env node
/**
 * Automated Quantitative Eval & Live CLI Health Benchmark for EDA Agent Engine.
 *
 * Usage:
 *   node packages/agent-daemon/scripts/eval-schematic-engine.mjs          # Deterministic offline engine eval (6 benchmark cases)
 *   node packages/agent-daemon/scripts/eval-schematic-engine.mjs --live   # Also run read-only live JLCEDA/EasyEDA Pro CLI checks
 *   node packages/agent-daemon/scripts/eval-schematic-engine.mjs --json   # Machine-readable JSON output
 */
import { performance } from 'node:perf_hooks';
import {
  analyzeLayoutCollisions,
  computeSheetSafeArea,
  routeOrthogonalWire,
  snapOriginToPinGrid,
} from '../dist/tools/edaGeometry.js';
import {
  connectSchematicNets,
  placeSchematicComponents,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  analyzeElectricalIntent,
  auditSchematic,
} from '../dist/tools/edaAuditTidyService.js';
import {
  getProjectOverview,
  getSchematicPageSummary,
  renameSchematicPageVerified,
  renderSchematicPage,
} from '../dist/tools/edaInspectService.js';
import { EdaBridge } from '../dist/bridge/edaBridge.js';

const args = new Set(process.argv.slice(2));
const runLive = args.has('--live');
const jsonOut = args.has('--json');

function toSegments(line) {
  if (!Array.isArray(line) || line.length === 0) return [];
  if (Array.isArray(line[0])) return line;
  if (line.length === 4) return [line];
  const segs = [];
  for (let i = 0; i + 3 < line.length; i += 4) {
    segs.push([line[i], line[i + 1], line[i + 2], line[i + 3]]);
  }
  return segs;
}

function hasBacktrackSpike(segs) {
  for (let i = 1; i < segs.length; i++) {
    const [ax, ay, bx, by] = segs[i - 1];
    const [cx, cy, dx, dy] = segs[i];
    if ((bx - ax) * (dx - cx) + (by - ay) * (dy - cy) < -0.01) return true;
  }
  return false;
}

function internalVerticesOn10Grid(segs) {
  for (let i = 0; i < segs.length - 1; i++) {
    const [, , x, y] = segs[i];
    if (Math.abs(x % 10) > 0.01 || Math.abs(y % 10) > 0.01) return false;
  }
  return true;
}

async function runCase(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    return {
      name,
      ok: detail.score === 100 && (detail.failures?.length ?? 0) === 0,
      score: detail.score,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      metrics: detail.metrics ?? {},
      failures: detail.failures ?? [],
    };
  } catch (err) {
    return {
      name,
      ok: false,
      score: 0,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      metrics: {},
      failures: [err instanceof Error ? err.message : String(err)],
    };
  }
}

const cases = [
  () =>
    runCase('1-typec-vbus-trunk-and-cc-branch', async () => {
      const failures = [];
      const createdWires = [];
      let wSeq = 0;
      const comps = [
        { primitiveId: 'cJ1', componentType: 'part', designator: 'J1', x: 155, y: 505, rotation: 0 },
        { primitiveId: 'cD1', componentType: 'part', designator: 'D1', x: 300, y: 640, rotation: 270 },
        { primitiveId: 'cR1', componentType: 'part', designator: 'R1', x: 340, y: 490, rotation: 270 },
        { primitiveId: 'cD2', componentType: 'part', designator: 'D2', x: 400, y: 490, rotation: 270 },
      ];
      const pinMap = {
        cJ1: [
          { primitiveId: 'p1', pinNumber: 'A4B9', pinName: 'VBUS', x: 190, y: 550, rotation: 0 },
          { primitiveId: 'p2', pinNumber: 'A5', pinName: 'CC1', x: 190, y: 530, rotation: 0 },
          { primitiveId: 'p3', pinNumber: 'B4A9', pinName: 'VBUS', x: 190, y: 460, rotation: 0 },
          { primitiveId: 'p4', pinNumber: 'B8', pinName: 'SBU2', x: 190, y: 540, rotation: 0 },
        ],
        cD1: [
          { primitiveId: 'p5', pinNumber: '1', pinName: '1', x: 300, y: 660, rotation: 90 },
          { primitiveId: 'p6', pinNumber: '2', pinName: '2', x: 300, y: 620, rotation: 270 },
        ],
        cR1: [
          { primitiveId: 'p7', pinNumber: '1', pinName: '1', x: 340, y: 510, rotation: 90 },
          { primitiveId: 'p8', pinNumber: '2', pinName: '2', x: 340, y: 470, rotation: 270 },
        ],
        cD2: [
          { primitiveId: 'p9', pinNumber: '1', pinName: '1', x: 400, y: 510, rotation: 90 },
          { primitiveId: 'p10', pinNumber: '2', pinName: '2', x: 400, y: 470, rotation: 270 },
        ],
      };
      const ncMarked = [];
      const mockBridge = {
        async callEda(method, a) {
          if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg1', name: 'P1' };
          if (method === 'sch_PrimitiveComponent.getAll') return comps;
          if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinMap[a[0]] ?? [];
          if (method === 'sch_PrimitiveWire.getAll') return createdWires;
          if (method === 'sch_PrimitiveWire.create') {
            const w = { primitiveId: `w${++wSeq}`, line: a[0], net: a[1] };
            createdWires.push(w);
            return w;
          }
          if (method === 'sch_PrimitivePin.modify') {
            ncMarked.push(a);
            return true;
          }
          return true;
        },
      };

      const res = await connectSchematicNets(mockBridge, {
        wires: [
          { from: 'J1.B4A9', to: 'D1.1' },
          { from: 'J1.A4B9', to: 'D1.1' },
          { from: 'J1.A5', to: 'R1.1' },
          { from: 'R1.1', to: 'D2.1' },
        ],
        no_connect: ['J1.B8'],
      });
      if (!res.ok) failures.push('connectSchematicNets returned ok=false');
      let spikes = 0;
      let offGrid = 0;
      for (const w of createdWires) {
        const s = toSegments(w.line);
        if (hasBacktrackSpike(s)) spikes++;
        if (!internalVerticesOn10Grid(s)) offGrid++;
      }
      if (spikes > 0) failures.push(`detected ${spikes} backtrack hair-spikes`);
      if (offGrid > 0) failures.push(`detected ${offGrid} off-grid turns`);
      const w2Segs = toSegments(createdWires[1]?.line);
      const w2Last = w2Segs[w2Segs.length - 1];
      const tappedVbus = w2Last && !(w2Last[2] === 300 && w2Last[3] === 660);
      if (!tappedVbus) failures.push('VBUS second pin did not tap existing trunk');
      const w4Segs = toSegments(createdWires[3]?.line);
      if (!w4Segs.some((s) => s[1] === 530 && s[3] === 530)) {
        failures.push('D2.1 did not join horizontal CC1 main rail y=530');
      }
      if (ncMarked.length !== 1) failures.push(`expected 1 NC pin marked, got ${ncMarked.length}`);
      return {
        score: Math.max(0, 100 - failures.length * 25),
        metrics: { wires: createdWires.length, spikes, offGrid, tappedVbus, ncMarked: ncMarked.length },
        failures,
      };
    }),

  () =>
    runCase('2-bq24075-flush-ladder-zero-spikes', async () => {
      const failures = [];
      const pairs = [
        { name: 'U1.TS->R6.1', p1: { x: 610, y: 630, rotation: 180, hasPinDirection: true }, p2: { x: 420, y: 630, rotation: 90, hasPinDirection: true } },
        { name: 'U1.TMR->R5.1', p1: { x: 610, y: 570, rotation: 180, hasPinDirection: true }, p2: { x: 480, y: 570, rotation: 90, hasPinDirection: true } },
        { name: 'U1.ILIM->R4.1', p1: { x: 610, y: 550, rotation: 180, hasPinDirection: true }, p2: { x: 520, y: 550, rotation: 90, hasPinDirection: true } },
        { name: 'U1.ISET->R3.1', p1: { x: 610, y: 530, rotation: 180, hasPinDirection: true }, p2: { x: 570, y: 530, rotation: 90, hasPinDirection: true } },
      ];
      let spikes = 0;
      let badEntry = 0;
      let offGrid = 0;
      for (const item of pairs) {
        const segs = toSegments(routeOrthogonalWire(item.p1, item.p2));
        if (hasBacktrackSpike(segs)) spikes++;
        if (!internalVerticesOn10Grid(segs)) offGrid++;
        const first = segs[0];
        const last = segs[segs.length - 1];
        if (!first || first[0] - first[2] < 10) badEntry++;
        if (!last || last[0] !== item.p2.x || last[1] - last[3] < 10) badEntry++;
      }
      if (spikes > 0) failures.push(`spikes=${spikes}`);
      if (badEntry > 0) failures.push(`pin-tip 90° violations=${badEntry}`);
      if (offGrid > 0) failures.push(`off-grid turns=${offGrid}`);
      return {
        score: Math.max(0, 100 - failures.length * 35),
        metrics: { testedPairs: pairs.length, spikes, badEntry, offGrid },
        failures,
      };
    }),

  () =>
    runCase('3-offgrid-pin-stub-adapter-and-j1-snap', async () => {
      const failures = [];
      const j1Geom = {
        pins: [
          { pinNumber: 'A1B12', pinName: 'GND', x: 35, y: 55, rotation: 0 },
          { pinNumber: 'A4B9', pinName: 'VBUS', x: 35, y: 45, rotation: 0 },
        ],
        bodyBBox: { minX: -20, minY: -70, maxX: 20, maxY: 70 },
        fullBBox: { minX: -35, minY: -70, maxX: 35, maxY: 70 },
      };
      const snapped = snapOriginToPinGrid(150, 500, j1Geom, 0, false, 10);
      if ((snapped.x + 35) % 10 !== 0 || (snapped.y + 55) % 10 !== 0) {
        failures.push(`J1 pins did not snap to 10-grid: origin=(${snapped.x},${snapped.y})`);
      }

      // Off-grid legacy pins (185, 525) facing RIGHT -> (345, 415) facing UP
      const segs = toSegments(
        routeOrthogonalWire(
          { x: 185, y: 525, rotation: 0, hasPinDirection: true },
          { x: 345, y: 415, rotation: 90, hasPinDirection: true },
        ),
      );
      const first = segs[0];
      const last = segs[segs.length - 1];
      if (!first || first[0] !== 185 || first[1] !== 525) failures.push('start endpoint drifted off real pin');
      if (!last || last[2] !== 345 || last[3] !== 415) failures.push('end endpoint drifted off real pin');
      if (first && first[2] - first[0] < 10) failures.push('off-grid start lead-out < 10');
      if (last && last[1] - last[3] < 10) failures.push('off-grid end lead-in < 10');
      if (hasBacktrackSpike(segs)) failures.push('off-grid route has backtrack spike');
      return {
        score: Math.max(0, 100 - failures.length * 25),
        metrics: { j1SnappedOrigin: [snapped.x, snapped.y], offGridSegCount: segs.length },
        failures,
      };
    }),

  () =>
    runCase('4-wire-body-collision-and-crowding-guards', async () => {
      const failures = [];
      const safeArea = computeSheetSafeArea([], { titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } });
      const crowd = analyzeLayoutCollisions(
        [
          {
            ref: 'R1', primitiveId: 'cR1', x: 340, y: 500, rotation: 270, mirror: false, pinCount: 2,
            bodyBBox: { minX: 334, minY: 490, maxX: 346, maxY: 510 },
            fullBBox: { minX: 334, minY: 480, maxX: 346, maxY: 520 },
          },
          {
            ref: 'D2', primitiveId: 'cD2', x: 370, y: 500, rotation: 270, mirror: false, pinCount: 2,
            bodyBBox: { minX: 364, minY: 490, maxX: 376, maxY: 510 },
            fullBBox: { minX: 364, minY: 480, maxX: 376, maxY: 520 },
          },
        ],
        safeArea,
      );
      if (!crowd.some((w) => w.includes('并排竖直'))) failures.push('missed R1/D2 side-by-side dx=30 crowding');

      // Audit wire-slicing-body check
      const mockBridge = {
        async callEda(m) {
          if (m === 'dmt_Schematic.getAllSchematicPagesInfo') {
            return [{ uuid: 'pg1', name: 'P1', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } }];
          }
          if (m === 'dmt_Schematic.getCurrentSchematicPageInfo') {
            return { uuid: 'pg1', name: 'P1', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } };
          }
          if (m === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg1' };
          if (m === 'sch_PrimitiveComponent.getAll') {
            return [{ primitiveId: 'cD3', componentType: 'part', designator: 'D3', x: 230, y: 445, rotation: 270 }];
          }
          if (m === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
            return [
              { pinNumber: '1', pinName: '1', x: 230, y: 465, rotation: 90 },
              { pinNumber: '2', pinName: '2', x: 230, y: 425, rotation: 270 },
            ];
          }
          if (m === 'sch_PrimitiveWire.getAll') return [{ primitiveId: 'w1', net: 'VBUS', line: [180, 445, 280, 445] }];
          if (m === 'sch_Netlist.getNetlist') return JSON.stringify({});
          return [];
        },
      };
      const aud = await auditSchematic(mockBridge, { scope: 'page', page: 'P1', compare_blueprints: false, run_drc: false });
      if (aud.summary.wire_intrusion_issues !== 1) failures.push('audit missed VBUS slicing D3 body');
      return {
        score: Math.max(0, 100 - failures.length * 50),
        metrics: { crowdWarnings: crowd.length, wireIntrusions: aud.summary.wire_intrusion_issues },
        failures,
      };
    }),

  () =>
    runCase('5-electrical-intent-E008-I001-I002', async () => {
      const failures = [];
      const fakeNl = {
        components: [
          {
            designator: 'U1', name: 'MCU', value: 'MCU', mpn: 'MCU', dnp: false,
            pins: [
              { number: '1', name: 'VCC', net: 'VDD_3V3' },
              { number: '2', name: 'GND', net: 'GND' },
              { number: '3', name: 'TX', net: 'BUS_CONFLICT' },
              { number: '4', name: 'P4', net: 'N1' },
              { number: '5', name: 'P5', net: 'N2' },
              { number: '6', name: 'P6', net: 'N3' },
            ],
          },
          {
            designator: 'U2', name: 'BUF', value: '74HC14', mpn: '74HC14', dnp: false,
            pins: [{ number: '2', name: '1Y', net: 'BUS_CONFLICT' }],
          },
          {
            designator: 'D4', part: 'KT-0603R', value: 'RED', description: 'LED Red', dnp: false,
            pins: [
              { number: '1', name: 'A', net: 'GND' }, // Reversed LED anode on GND -> I001!
              { number: '2', name: 'K', net: 'VSYS' },
            ],
          },
          {
            designator: 'D1', part: 'PESD5V0S1BA', value: 'PESD5V0S1BA', description: 'ESD TVS', dnp: false,
            pins: [
              { number: '1', name: 'A', net: 'GND' }, // Shunt TVS anode on GND -> MUST BE EXEMPT!
              { number: '2', name: 'K', net: 'VBUS' },
            ],
          },
        ],
        nets: new Map([
          ['BUS_CONFLICT', [
            { designator: 'U1', pin: '3', pinName: 'TX', dnp: false },
            { designator: 'U2', pin: '2', pinName: '1Y', dnp: false },
          ]],
          ['GND', [
            { designator: 'U1', pin: '2', pinName: 'GND', dnp: false },
            { designator: 'D4', pin: '1', pinName: 'A', dnp: false },
            { designator: 'D1', pin: '1', pinName: 'A', dnp: false },
          ]],
          ['VDD_3V3', [{ designator: 'U1', pin: '1', pinName: 'VCC', dnp: false }]],
        ]),
      };
      const dirs = new Map([['U1.3', 'OUT'], ['U2.2', 'OUTPUT']]);
      const issues = analyzeElectricalIntent(fakeNl, dirs);
      const codes = issues.map((i) => i.code);
      if (!codes.includes('E008')) failures.push('missed E008 output-driver contention');
      if (!issues.some((i) => i.code === 'I001' && i.refs.includes('D4'))) failures.push('missed I001 reversed LED D4');
      if (issues.some((i) => i.code === 'I001' && i.refs.includes('D1'))) failures.push('false positive I001 on TVS D1');
      if (!issues.some((i) => i.code === 'I002' && i.net === 'VDD_3V3')) failures.push('missed I002 missing decoupling on VDD_3V3');
      return {
        score: Math.max(0, 100 - failures.length * 25),
        metrics: { issuesFound: issues.length, codes },
        failures,
      };
    }),

  () =>
    runCase('6-worktree-async-rename-barrier', async () => {
      const failures = [];
      const pages = [{ uuid: 'pg3', name: 'P3', parentSchematicUuid: 's1' }];
      let attempts = 0;
      const mockBridge = {
        async callEda(m, a) {
          if (m === 'dmt_Project.waitForReady') return true;
          if (m === 'dmt_Schematic.modifySchematicPageName') {
            attempts++;
            if (attempts === 1) return false;
            pages[0].name = a[1];
            return true;
          }
          if (m === 'dmt_Schematic.getAllSchematicPagesInfo') return pages.map((p) => ({ ...p }));
          return true;
        },
      };
      const res = await renameSchematicPageVerified(mockBridge, 'pg3', 'P3_Mode_LED');
      if (!res.ok || res.actualName !== 'P3_Mode_LED') failures.push(`rename failed: ${JSON.stringify(res)}`);
      if (attempts !== 2) failures.push(`expected 2 attempts, got ${attempts}`);
      return {
        score: failures.length === 0 ? 100 : 0,
        metrics: { attempts, actualName: res.actualName },
        failures,
      };
    }),
];

async function runLiveCliChecks() {
  const bridge = new EdaBridge(() => {}, () => {}, { mode: 'cli' });
  const results = [];
  try {
    const t0 = performance.now();
    const ok = await bridge.probeCliNow(true);
    results.push({
      name: 'live-cli-probe',
      ok,
      ms: Math.round(performance.now() - t0),
      info: bridge.getTransportInfo().cli,
    });
    if (!ok) return results;

    const t1 = performance.now();
    const ov = await getProjectOverview(bridge);
    const activeBefore = ov.current_schematic_page?.name;
    const allSchPages = Array.isArray(ov.schematic_pages) ? ov.schematic_pages : [];
    const otherPage = allSchPages.find((p) => p.name && p.name !== activeBefore);
    results.push({
      name: 'live-project-overview-batched',
      ok: Boolean(ov.ok),
      ms: Math.round(performance.now() - t1),
      info: { project: ov.project?.name, activePage: activeBefore, pageCount: allSchPages.length },
    });

    if (otherPage) {
      const t2 = performance.now();
      const sum = await getSchematicPageSummary(bridge, { target_page: otherPage.name, include_wires: false });
      const activeAfterSum = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000))?.name;
      results.push({
        name: 'live-crosspage-summary-no-tab-switch',
        ok: Boolean(sum.ok && activeAfterSum === activeBefore),
        ms: Math.round(performance.now() - t2),
        info: {
          queriedPage: otherPage.name,
          partCount: sum.counts?.parts_total ?? sum.parts?.length ?? 0,
          tabPreserved: activeAfterSum === activeBefore,
        },
      });

      const t3 = performance.now();
      const reg = await renderSchematicPage(bridge, {
        page: otherPage.name,
        region: { minX: 100, minY: 380, maxX: 430, maxY: 600 },
        width: 1000,
      });
      results.push({
        name: 'live-crosspage-renderRegion-png',
        ok: Boolean(reg.ok && reg.mode === 'region'),
        ms: Math.round(performance.now() - t3),
        info: { page: reg.page, mode: reg.mode, size_kb: reg.size_kb },
      });
    }
  } finally {
    bridge.dispose();
  }
  return results;
}

const offlineResults = [];
for (const c of cases) offlineResults.push(await c());
const liveResults = runLive ? await runLiveCliChecks() : [];

const totalScore = Math.round(
  offlineResults.reduce((s, r) => s + r.score, 0) / Math.max(1, offlineResults.length),
);
const allOk =
  offlineResults.every((r) => r.ok) && liveResults.every((r) => r.ok);

if (jsonOut) {
  console.log(JSON.stringify({ ok: allOk, avgScore: totalScore, offline: offlineResults, live: liveResults }, null, 2));
} else {
  console.log(`\n=== EDA Schematic Engine Eval (Avg Score: ${totalScore}/100) ===`);
  for (const r of offlineResults) {
    console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.name} | score=${r.score} | ${r.ms}ms | ${JSON.stringify(r.metrics)}`);
    for (const f of r.failures) console.log(`         ! ${f}`);
  }
  if (liveResults.length > 0) {
    console.log('\n=== Live EasyEDA Pro CLI Read-Only Health Checks ===');
    for (const r of liveResults) {
      console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.name} | ${r.ms}ms | ${JSON.stringify(r.info)}`);
    }
  }
}

process.exit(allOk ? 0 : 1);
