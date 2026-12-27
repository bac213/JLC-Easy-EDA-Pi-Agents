/**
 * Live EasyEDA Pro API Smoke Probe for S2.5 Library Builder.
 *
 * Requires an active EasyEDA Pro v4.1.109+ window with an open project.
 * Verifies:
 *   1. getProjectLibraryUuid() & getSystemLibraryUuid()
 *   2. Tier 1: searchLibraryFootprints('SOT-23-6') + buildCustomDevice(mode='reuse')
 *   3. Tier 2: buildCustomDevice(mode='wizard', QFN-16)
 *   4. Tier 3: buildCustomDevice(mode='custom', 0.96" OLED 4-pin module)
 *   5. Dual PNG renders + getGeometry + clean deletion of temporary probe items
 *
 * Usage:
 *   bun E:\rwkk\packages\agent-daemon\scripts\smoke-library-builder.mjs
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EdaBridge } from '../dist/bridge/edaBridge.js';
import {
  buildCustomDevice,
  inspectLibraryItem,
  searchLibraryFootprints,
} from '../dist/tools/edaLibraryBuildService.js';
import { placeSchematicComponents } from '../dist/tools/edaSchematicWriteService.js';

const bridge = new EdaBridge(() => {}, () => {}, { mode: 'cli' });
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-lib-smoke-'));
const created = [];
const placedPrimitiveIds = [];
let preExistingFpUuids = new Set();

try {
  const connected = await bridge.probeCliNow(true);
  if (!connected) {
    console.error('[SKIP] 未检测到已打开工程的嘉立创 EDA 专业版会话，请先在立创 EDA 中打开一个测试工程后重跑本脚本。');
    process.exit(2);
  }

  const projectLib = await bridge.callEda('lib_LibrariesList.getProjectLibraryUuid', [], 8000);
  const systemLib = await bridge.callEda('lib_LibrariesList.getSystemLibraryUuid', [], 8000);
  const projInfo = await bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 8000);
  const projUuid = projInfo?.uuid || projectLib;
  console.log('[1] Libraries:', { projectLib, projUuid, systemLib });
  if (!projectLib) throw new Error('getProjectLibraryUuid returned empty (no open project)');

  // Snapshot pre-existing project library footprints so we can also clean up any auto-copied Tier-1 footprints
  const preFps = await bridge.callEda('lib_Footprint.search', ['', 'project', undefined, 200, 1], 8000).catch(() => []);
  if (Array.isArray(preFps)) {
    preExistingFpUuids = new Set(preFps.map((f) => String(f?.uuid ?? '').trim()).filter(Boolean));
  }

  // Create dummy datasheet file for Class A evidence check
  const dsRel = '.eda-agent/datasheets/SMOKE_TEST.pdf';
  const dsAbs = path.join(tmpDir, dsRel);
  await fs.mkdir(path.dirname(dsAbs), { recursive: true });
  await fs.writeFile(dsAbs, '%PDF-1.4\n', 'utf8');

  // Tier 1: Search & reuse system footprint
  const fpSearch = await searchLibraryFootprints(bridge, {
    query: 'SOT-23-6',
    scope: 'system',
    limit: 3,
    include_geometry: true,
  });
  console.log('[2] System SOT-23-6 search:', fpSearch.count, fpSearch.footprints[0]);
  const fpHit = fpSearch.footprints.find((f) => (f.electrical_pad_count ?? 0) === 6) ?? fpSearch.footprints[0];
  let t1 = null;
  if (fpHit) {
    t1 = await buildCustomDevice(bridge, tmpDir, {
      device_name: `SMOKE_T1_${Date.now()}`,
      designator_prefix: 'U',
      evidence: { category: 'ic', datasheet_path: dsRel, pinout_page: 2 },
      symbol: {
        pins: [
          { number: '1', name: 'VIN', electrical_type: 'Power' },
          { number: '2', name: 'GND', electrical_type: 'Ground' },
          { number: '3', name: 'EN', electrical_type: 'IN' },
          { number: '4', name: 'FB', electrical_type: 'IN' },
          { number: '5', name: 'SW', electrical_type: 'OUT' },
          { number: '6', name: 'VOUT', electrical_type: 'OUT' },
        ],
      },
      footprint: { mode: 'reuse', footprint_uuid: fpHit.uuid, footprint_library_uuid: fpHit.library_uuid },
    });
    console.log('[3] Tier 1 result:', { ok: t1.ok, device_uuid: t1.device_uuid, renders: [t1.render_symbol_path, t1.render_footprint_path], warnings: t1.warnings, error: t1.error });
    if (!t1.ok) throw new Error(`Tier 1 build failed: ${t1.error}`);
    created.push({ dev: t1.device_uuid, sym: t1.symbol_uuid, lib: t1.library_uuid, delLib: projUuid });
  }

  // Tier 2: IPC QFN-16 wizard
  const t2 = await buildCustomDevice(bridge, tmpDir, {
    device_name: `SMOKE_T2_QFN16_${Date.now()}`,
    designator_prefix: 'U',
    evidence: { category: 'ic', datasheet_path: dsRel, pinout_page: 3, land_pattern_page: 19 },
    symbol: {
      pins: Array.from({ length: 16 }, (_, i) => ({
        number: String(i + 1),
        name: i === 0 ? 'VDD' : i === 15 ? 'GND' : `IO${i}`,
        electrical_type: i === 0 ? 'Power' : i === 15 ? 'Ground' : 'BI',
      })),
    },
    footprint: {
      mode: 'wizard',
      allow_extra_thermal_pads: true,
      wizard_params: {
        type: 'QFN',
        rowsPins: 4,
        columnsPins: 4,
        bodyLength: 3.0,
        bodyWidth: 3.0,
        pinLength: 0.4,
        pinWidth: 0.25,
        pinPitch: 0.5,
        thermalPad: { thermalPadWidth: 1.6, thermalPadHeight: 1.6, hasThermalVias: false },
      },
    },
  });
  console.log('[4] Tier 2 QFN wizard result:', { ok: t2.ok, device_uuid: t2.device_uuid, renders: [t2.render_symbol_path, t2.render_footprint_path], mfg: t2.manufacturing, warnings: t2.warnings, error: t2.error });
  if (!t2.ok) throw new Error(`Tier 2 build failed: ${t2.error}`);
  created.push({ dev: t2.device_uuid, sym: t2.symbol_uuid, fp: t2.footprint_uuid, lib: t2.library_uuid, delLib: projUuid });

  // Tier 3: Custom 0.96" OLED I2C module
  const t3 = await buildCustomDevice(bridge, tmpDir, {
    device_name: `SMOKE_T3_OLED_${Date.now()}`,
    designator_prefix: 'M',
    evidence: { category: 'module', source_note: '0.96 OLED I2C 4Pin 2.54mm 27.3x27.8mm', human_confirmed: true },
    symbol: {
      pins: [
        { number: '1', name: 'GND', electrical_type: 'Ground' },
        { number: '2', name: 'VCC', electrical_type: 'Power' },
        { number: '3', name: 'SCL', electrical_type: 'IN' },
        { number: '4', name: 'SDA', electrical_type: 'BI' },
      ],
    },
    footprint: {
      mode: 'custom',
      custom: {
        header_array: { count: 4, pitch_mm: 2.54, pad_diameter_mm: 1.7, drill_mm: 1.0 },
        mounting_holes: [
          { x_mm: -11.5, y_mm: -1.5, drill_mm: 2.2, plated: false },
          { x_mm: 11.5, y_mm: -1.5, drill_mm: 2.2, plated: false },
        ],
        silkscreen_outline: { width_mm: 27.3, height_mm: 27.8, center_y_mm: -12 },
        silkscreen_label: '0.96 OLED',
        allow_offcenter_origin: true,
      },
    },
  });
  console.log('[5] Tier 3 OLED module result:', { ok: t3.ok, device_uuid: t3.device_uuid, renders: [t3.render_symbol_path, t3.render_footprint_path], mfg: t3.manufacturing, warnings: t3.warnings, error: t3.error });
  if (!t3.ok) throw new Error(`Tier 3 build failed: ${t3.error}`);
  created.push({ dev: t3.device_uuid, sym: t3.symbol_uuid, fp: t3.footprint_uuid, lib: t3.library_uuid, delLib: projUuid });

  // [6] Verify inspectLibraryItem on project-library devices (must bind real symbolUuid + non-empty footprintUuid)
  const inspT1 = t1
    ? await inspectLibraryItem(bridge, { kind: 'device', uuid: t1.device_uuid, library_uuid: 'project' })
    : null;
  const inspT3 = await inspectLibraryItem(bridge, { kind: 'device', uuid: t3.device_uuid, library_uuid: 'project' });
  console.log('[6] Inspect project devices:', {
    t1Ok: inspT1?.ok,
    t1SymPins: inspT1?.symbol_geometry?.pins?.length,
    t1FpPads: inspT1?.footprint_geometry?.pads?.length,
    t1BoundFootprint: inspT1?.item?.footprintUuid,
    t3Ok: inspT3.ok,
    t3SymPins: inspT3.symbol_geometry?.pins?.length,
    t3FpPads: inspT3.footprint_geometry?.pads?.length,
    t3BoundFootprint: inspT3.item?.footprintUuid,
  });
  if (inspT1 && (!inspT1.ok || inspT1.symbol_geometry?.pins?.length !== 6 || !inspT1.item?.footprintUuid)) {
    throw new Error(`Tier 1 inspect binding check failed: ${JSON.stringify(inspT1)}`);
  }
  if (!inspT3.ok || inspT3.symbol_geometry?.pins?.length !== 4 || !inspT3.item?.footprintUuid) {
    throw new Error(`Tier 3 inspect binding check failed: ${JSON.stringify(inspT3)}`);
  }

  // [7] Verify real S3 schematic preview + placement of Tier 1 & Tier 3 project-library custom devices
  const pages = await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000).catch(() => []);
  const targetPage = Array.isArray(pages) && pages[0]?.name ? String(pages[0].name) : undefined;
  const s3Comps = [
    ...(t1 ? [{ ref: 'U991', eda_device_uuid: t1.device_uuid, library_uuid: 'project', x: 300, y: 500 }] : []),
    { ref: 'M991', eda_device_uuid: t3.device_uuid, library_uuid: 'project', x: 550, y: 500 },
  ];
  const prevRes = await placeSchematicComponents(bridge, {
    target_page: targetPage,
    preview_only: true,
    components: s3Comps,
  });
  const countSymPins = (sym) => {
    const pbs = sym?.geometry?.pins_by_side ?? {};
    return Object.values(pbs).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
  };
  console.log('[7a] S3 preview_only:', {
    ok: prevRes.ok,
    symbols: prevRes.symbols?.map((s) => ({
      ref: s.ref,
      body: s.geometry?.body_size,
      pinCount: countSymPins(s),
    })),
    errors: prevRes.errors,
  });
  if (!prevRes.ok || !Array.isArray(prevRes.symbols) || !prevRes.symbols.every((s) => countSymPins(s) >= 4)) {
    throw new Error(`S3 preview_only failed to resolve custom symbol geometry: ${JSON.stringify(prevRes)}`);
  }

  const placeRes = await placeSchematicComponents(bridge, {
    target_page: targetPage,
    components: s3Comps,
  });
  for (const p of placeRes.placed ?? []) {
    const pid = p.primitive_id ?? p.primitiveId;
    if (pid) placedPrimitiveIds.push(pid);
  }
  console.log('[7b] S3 real schematic placement:', {
    ok: placeRes.ok,
    placed: placeRes.placed?.map((p) => ({
      ref: p.ref,
      pid: p.primitive_id ?? p.primitiveId,
      x: p.x,
      y: p.y,
      pins: p.pins?.map((pin) =>
        typeof pin === 'string'
          ? pin
          : `${pin.number ?? pin.pinNumber}:${pin.name ?? pin.pinName}@(${pin.x},${pin.y})`,
      ),
    })),
    errors: placeRes.errors,
  });
  if (!placeRes.ok || (placeRes.placed?.length ?? 0) !== s3Comps.length) {
    throw new Error(`S3 placement failed: ${JSON.stringify(placeRes)}`);
  }

  // Optional: preserve rendered PNGs when SMOKE_KEEP_DIR is set
  const keepDir = process.env.SMOKE_KEEP_DIR;
  if (keepDir) {
    await fs.rm(keepDir, { recursive: true, force: true });
    await fs.mkdir(keepDir, { recursive: true });
    for (const [tag, r] of [['t1', t1], ['t2', t2], ['t3', t3]]) {
      if (r?.render_symbol_path) await fs.copyFile(r.render_symbol_path, path.join(keepDir, `${tag}_symbol.png`)).catch(() => {});
      if (r?.render_footprint_path) await fs.copyFile(r.render_footprint_path, path.join(keepDir, `${tag}_footprint.png`)).catch(() => {});
    }
  }
  console.log('[PASS] S2.5 Tier 1/2/3 build + inspect + S3 schematic placement all succeeded!');
} finally {
  // 1. Delete placed test components from schematic page
  if (placedPrimitiveIds.length > 0) {
    await bridge.callEda('sch_PrimitiveComponent.delete', [placedPrimitiveIds], 8000).catch(() => {});
    await bridge.callEda('sch_Document.save', [], 8000).catch(() => {});
  }
  // 2. Clean up temporary probe entries from the user's project library
  for (const item of created) {
    if (item.dev) await bridge.callEda('lib_Device.delete', [item.dev, item.delLib || item.lib], 6000).catch(() => {});
    if (item.sym) await bridge.callEda('lib_Symbol.delete', [item.sym, item.lib], 6000).catch(() => {});
    if (item.fp) await bridge.callEda('lib_Footprint.delete', [item.fp, item.lib], 6000).catch(() => {});
  }
  // 3. Clean up any auto-copied footprints (e.g. from Tier 1 cross-library bind) created during this smoke run
  const postFps = await bridge.callEda('lib_Footprint.search', ['', 'project', undefined, 200, 1], 8000).catch(() => []);
  if (Array.isArray(postFps)) {
    for (const f of postFps) {
      const uid = String(f?.uuid ?? '').trim();
      const fname = String(f?.name ?? '');
      if (uid && (!preExistingFpUuids.has(uid) || fname.startsWith('SMOKE_T') || fname.startsWith('SOT-23-6_L2.9'))) {
        await bridge.callEda('lib_Footprint.delete', [uid, 'project'], 6000).catch(() => {});
      }
    }
  }
  const remDevs = await bridge.callEda('lib_Device.search', ['', 'project', [], undefined, 200, 1], 8000).catch(() => []);
  const remSyms = await bridge.callEda('lib_Symbol.search', ['', 'project', undefined, 200, 1], 8000).catch(() => []);
  const remFps = await bridge.callEda('lib_Footprint.search', ['', 'project', undefined, 200, 1], 8000).catch(() => []);
  console.log('[Cleanup] Remaining in project library:', {
    devs: Array.isArray(remDevs) ? remDevs.map((x) => x.name) : '?',
    syms: Array.isArray(remSyms) ? remSyms.map((x) => x.name) : '?',
    fps: Array.isArray(remFps) ? remFps.map((x) => x.name) : '?',
  });
  bridge.dispose();
  await fs.rm(tmpDir, { recursive: true, force: true });
}
