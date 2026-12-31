import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PcbConstraintsSchema } from '@eda-pi/protocol';
import { clearToolsConfigCache } from '../dist/tools/toolsConfig.js';
import {
  clearSearchProviderCooldowns,
  unifiedWebSearch,
} from '../dist/tools/searchProvider.js';
import {
  ocrDatasheetPages,
  resolveDatasheetPath,
} from '../dist/tools/ocrVisionService.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';
import { packNonRectModuleBlocksWithMacroPrior } from '../dist/pcb/blockMacroPacker.js';
import { verifyPmosReversePolarity } from '../dist/tools/electricalVerify.js';

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const origFetch = globalThis.fetch;
const origPiHome = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  globalThis.fetch = origFetch;
  clearSearchProviderCooldowns();
  clearToolsConfigCache();
  if (origPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = origPiHome;
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('v30 tool reliability hardening (daemon)', () => {
  test('1. web_search retries transient network blip once, requires 2 consecutive failures to cool down, and resets on success', async () => {
    const dir = makeTmp('eda-search-hardening-');
    const cfgPath = path.join(dir, 'tools-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        search: {
          provider: 'auto',
          enabledEngines: ['gemini_grounding'],
          geminiApiKey: 'test-gemini-key-v30',
          geminiModel: 'gemini-2.5-flash',
        },
      }),
      'utf8',
    );
    process.env.PI_CODING_AGENT_DIR = dir;
    clearToolsConfigCache();
    clearSearchProviderCooldowns();

    // Case A: transient single connect error heals immediately on built-in retry
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) throw new Error('Unable to connect. Is the computer able to access the url?');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: 'TP4057 PMOS reverse polarity protection verified summary.' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://ti.com/slva139', title: 'TI SLVA139' } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const healed = await unifiedWebSearch({ query: 'TP4057 PMOS reverse polarity', limit: 3 });
    expect(healed.ok).toBe(true);
    expect(calls).toBe(2);
    expect(healed.provider_used).toBe('gemini_grounding');

    // Case B: 1st full failure (both attempt + retry throw) must NOT trip cooldown yet;
    // 2nd consecutive full failure trips cooldown; 3rd skips network call via cooldown.
    let failCalls = 0;
    globalThis.fetch = async () => {
      failCalls++;
      throw new Error('Unable to connect. Is the computer able to access the url?');
    };

    const fail1 = await unifiedWebSearch({ query: 'offline test 1', limit: 3 });
    expect(fail1.ok).toBe(false);
    expect(failCalls).toBe(2);
    expect(fail1.error).toContain('请勿连续重复调用 web_search');

    const fail2 = await unifiedWebSearch({ query: 'offline test 2', limit: 3 });
    expect(fail2.ok).toBe(false);
    expect(failCalls).toBe(4); // Not skipped yet after only 1 prior failure

    const fail3 = await unifiedWebSearch({ query: 'offline test 3', limit: 3 });
    expect(fail3.ok).toBe(false);
    expect(failCalls).toBe(4); // Now cooled down!
    expect(fail3.tried?.[0]?.reason).toContain('已熔断跳过');
  });

  test('2. resolveDatasheetPath finds <LCSC>_official.pdf & suffixed variants, and ocrDatasheetPages calls autoFetchPdf when missing', async () => {
    const dir = makeTmp('eda-ocr-path-');
    const dsDir = path.join(dir, '.eda-agent', 'datasheets');
    fs.mkdirSync(dsDir, { recursive: true });

    const officialPdf = path.join(dsDir, 'C7507406_official.pdf');
    fs.writeFileSync(officialPdf, '%PDF-1.4 dummy official content');
    expect(resolveDatasheetPath({ lcsc_id: 'C7507406', cwd: dir })).toBe(officialPdf);
    expect(resolveDatasheetPath({ lcsc_id: '7507406', cwd: dir })).toBe(officialPdf);

    // Also verifies case-insensitive / custom suffix match
    const customPdf = path.join(dsDir, 'c3029440_vendor.pdf');
    fs.writeFileSync(customPdf, '%PDF-1.4 dummy vendor');
    expect(resolveDatasheetPath({ lcsc_id: 'C3029440', cwd: dir })).toBe(customPdf);

    // Auto-fetch hook invoked when file does not exist locally
    const cfgPath = path.join(dir, 'tools-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ ocr: { enabled: true, provider: 'mistral', modelId: 'mistral-ocr-latest' } }),
      'utf8',
    );
    process.env.PI_CODING_AGENT_DIR = dir;
    clearToolsConfigCache();

    const autoFetchedIds = [];
    const autoTarget = path.join(dsDir, 'C999888_official.pdf');
    const cachedMd = path.join(dsDir, 'C999888_official_ocr_p1.md');
    const res = await ocrDatasheetPages({
      lcsc_id: 'C999888',
      pages: '1',
      cwd: dir,
      autoFetchPdf: async (id) => {
        autoFetchedIds.push(id);
        fs.writeFileSync(autoTarget, '%PDF-1.4 fetched');
        fs.writeFileSync(cachedMd, '# Pinout\n1: VIN\n2: GND');
        return autoTarget;
      },
    });
    expect(autoFetchedIds).toEqual(['C999888']);
    expect(res.ok).toBe(true);
    expect(res.cached).toBe(true);
    expect(res.markdown).toContain('VIN');
  });

  test('3. /api/eda/pcb/tools/spec allows pcb_silkscreen even with include_source=true', () => {
    const { resolveDefaultRoutePolicy } = createDefaultRoutePolicyResolver({
      blockFirst: { getToolSpec: () => ({ kind: 'patch' }) },
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(['/health']),
      PCB_GATE_STATUS_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_CONSTRAINTS_READ_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });
    const specWithSrc = resolveDefaultRoutePolicy('POST', '/api/eda/pcb/tools/spec', { tool_id: 'silk.draw_svg', include_source: true }, new URLSearchParams());
    expect(specWithSrc.allowedRoles).toContain('pcb_silkscreen');
  });

  test('4. PcbConstraintsSchema accepts source="circuit" on net_rules and pin_name_overrides', () => {
    const parsed = PcbConstraintsSchema.parse({
      assembly_clearances: [{ ref: 'J3', edges_mm: [0, 0, 3, 0], source: 'circuit', reason: 'plug' }],
      net_rules: [
        { net: 'VDD_BAT', width_mm: 0.5, clearance_mm: 0.2, source: 'circuit', reason: '500mA' },
        { net: 'LED_K', width_mm: 0.3, source: 'agent' },
      ],
      pin_name_overrides: [{ ref: 'U1', pin: '1', name: 'VCC', source: 'circuit' }],
    });
    expect(parsed.net_rules[0].source).toBe('circuit');
    expect(parsed.pin_name_overrides[0].source).toBe('circuit');
  });

  test('5. blockMacroPacker auto-aligns virtualBoardMm originY=0 to -height when seedOriginsMm are all in EasyEDA -Y quadrant', async () => {
    const dummyScene = {
      target: { tab: 't1', pcb: 'p1', project: 'proj1' },
      board: { minXNm: 0, minYNm: 0, maxXNm: 0, maxYNm: 0 },
      outlineMissing: true,
      parts: [
        {
          id: 'c1',
          ref: 'R1',
          layer: 1,
          xNm: 0,
          yNm: 0,
          rotation: 0,
          body: { minXNm: -1e6, minYNm: -0.5e6, maxXNm: 1e6, maxYNm: 0.5e6 },
          pads: [],
          holes: [],
        },
      ],
      keepouts: [],
      tracks: [],
      vias: [],
      pours: [],
      fills: [],
      silk: [],
      selected: [],
    };
    const dummyBlock = {
      blockId: 'T1-power',
      refs: ['R1'],
      activeVariantId: 'v0',
      variants: [
        {
          variantId: 'v0',
          aabb: { minX: -4, minY: -3, maxX: 4, maxY: 3 },
          realAreaMm2: 48,
          collisionRects: [{ minX: -4, minY: -3, maxX: 4, maxY: 3, layer: 1, kind: 'body' }],
          partsRel: [{ ref: 'R1', id: 'c1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 }],
          ports: [],
        },
      ],
    };

    const packed = await packNonRectModuleBlocksWithMacroPrior(dummyScene, [dummyBlock], {
      useMacroPrior: false,
      legalizeOnly: true,
      allowRotation: false,
      includeLocalCopper: false,
      pinnedBlockIds: ['T1-power'],
      virtualBoardMm: { width: 56, height: 70, originX: 0, originY: 0 },
      seedOriginsMm: { 'T1-power': { xMm: 28, yMm: -20 } },
    });
    expect(packed.boardViolationBlocks.length).toBe(0);
    expect(packed.boardInfo.boardBoundsNm.minYNm).toBe(-70_000_000);
    expect(packed.boardInfo.boardBoundsNm.maxYNm).toBe(0);
    expect(packed.warnings.some((w) => w.includes('已自动将 virtual_board_mm.originY 从 0 对齐至 -70'))).toBe(true);
  });

  test('6. pmos_revpol negative vinV error clearly instructs positive forward supply range', () => {
    const rep = verifyPmosReversePolarity({
      target: 'Q1 AO3401A',
      vinV: { min: -5.25, nom: 5, max: 5.25 },
      vgsAbsMaxV: 12,
      vgsFullOnReqV: 2.5,
      iLoadMaxA: 0.35,
      rdsOnMaxOhm: 0.12,
      maxPowerW: 1.4,
    });
    expect(rep.verdict).toBe('FAIL');
    expect(rep.assertions[0].detail).toContain('positive normal operating input range');
  });
});
