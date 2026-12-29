// Extracted from jlcOrderDfmCore.ts
// 7. Headless Live EasyEDA Pro Read-Only Probe Script Generator
// ============================================================================

/**
 * Generates a zero-dialog, strictly read-only EasyEDA Pro CLI invoke script body that:
 * 1) Probes official native `eda.pcb_Dfm.getDfmAvailability()` and, if available, runs `checkDfm()`.
 * 2) Collects lightweight read-only silkscreen text font metrics & blind-via IDs to enrich L2 checks.
 *
 * Compatible with `pcbPatchService.runCliScript({ readOnly: true })` (uses only `get*`/`check*`/`getState_*`
 * methods and dot-property access, with zero global/host references).
 */
export function buildHeadlessJlcOrderDfmScript(opts?: {
  probeNativeDfm?: boolean;
  collectLiveMetadata?: boolean;
}): string {
  const probeNative = opts?.probeNativeDfm !== false;
  const collectMeta = opts?.collectLiveMetadata !== false;
  return `
const out = {
  nativeDfm: { available: false, buildType: 'unknown', reason: 'not_probed', checked: false, issues: [] },
  liveMetadata: { silkTexts: [], silkLines: [], blindViaIds: [], buriedViaIds: [] },
};

if (${probeNative ? 'true' : 'false'}) {
  try {
    const dfmNs = eda.pcb_Dfm;
    if (!dfmNs || typeof dfmNs.getDfmAvailability !== 'function') {
      out.nativeDfm = {
        available: false,
        buildType: 'public_without_pcb_dfm',
        reason: 'eda.pcb_Dfm.getDfmAvailability is not exposed in this EasyEDA Pro build',
        checked: false,
        issues: [],
      };
    } else {
      const avail = await dfmNs.getDfmAvailability();
      const isAvail = Boolean(avail && (avail === true || avail.available === true || avail.isAvailable === true));
      const buildType = String((avail && (avail.buildType || avail.edition || avail.channel)) || (isAvail ? 'native_dfm_enabled' : 'public'));
      const reason = String((avail && (avail.reason || avail.message)) || (isAvail ? 'available' : 'unavailable_in_current_build'));
      out.nativeDfm = { available: isAvail, buildType, reason, checked: false, issues: [] };
      if (isAvail && typeof dfmNs.checkDfm === 'function') {
        try {
          const rawCheck = await dfmNs.checkDfm();
          out.nativeDfm.checked = true;
          if (Array.isArray(rawCheck)) {
            out.nativeDfm.issues = rawCheck.slice(0, 200);
          } else if (rawCheck && typeof rawCheck === 'object') {
            const list = rawCheck.issues || rawCheck.items || rawCheck.violations || rawCheck.results || [];
            out.nativeDfm.issues = Array.isArray(list) ? list.slice(0, 200) : [];
          }
        } catch (checkErr) {
          out.nativeDfm.reason = 'checkDfm_error: ' + String(checkErr && checkErr.message ? checkErr.message : checkErr);
        }
      }
    }
  } catch (probeErr) {
    out.nativeDfm = {
      available: false,
      buildType: 'probe_error',
      reason: String(probeErr && probeErr.message ? probeErr.message : probeErr),
      checked: false,
      issues: [],
    };
  }
}

if (${collectMeta ? 'true' : 'false'}) {
  const milToMm = (m) => Number(m) * 0.0254;
  try {
    const texts = [];
    const silkLines = [];
    const compRefById = new Map();
    if (eda.pcb_PrimitiveComponent && typeof eda.pcb_PrimitiveComponent.getAll === 'function') {
      const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
      for (const c of comps) {
        const cid = String(c.getState_PrimitiveId ? c.getState_PrimitiveId() : '');
        const cref = String(c.getState_Designator ? c.getState_Designator() : '');
        if (cid && cref) compRefById.set(cid, cref);
      }
    }
    if (eda.pcb_PrimitiveString && typeof eda.pcb_PrimitiveString.getAll === 'function') {
      const strings = (await eda.pcb_PrimitiveString.getAll()) || [];
      for (const s of strings) {
        const fsMil = Number(s.getState_FontSize ? s.getState_FontSize() : 0) || 0;
        const lwMil = Number(s.getState_LineWidth ? s.getState_LineWidth() : 0) || 0;
        const layerNum = Number(s.getState_Layer ? s.getState_Layer() : 3) || 3;
        if (fsMil <= 0) continue;
        texts.push({
          id: String(s.getState_PrimitiveId ? s.getState_PrimitiveId() : ''),
          xMm: milToMm(s.getState_X ? s.getState_X() : 0),
          yMm: milToMm(s.getState_Y ? s.getState_Y() : 0),
          fontSizeMm: milToMm(fsMil),
          lineWidthMm: milToMm(lwMil),
          text: String(s.getState_Text ? s.getState_Text() : '').slice(0, 48),
          layer: layerNum,
          mirror: Boolean(s.getState_Mirror ? s.getState_Mirror() : false),
          visible: true,
          rotationDeg: Number(s.getState_Rotation ? s.getState_Rotation() : 0) || 0,
          alignMode: Number(s.getState_AlignMode ? s.getState_AlignMode() : 5) || 5,
          reverse: Boolean(s.getState_Reverse ? s.getState_Reverse() : false),
          kind: 'string',
        });
        if (texts.length >= 400) break;
      }
    }
    if (eda.pcb_PrimitiveAttribute && typeof eda.pcb_PrimitiveAttribute.getAll === 'function') {
      const attrs = (await eda.pcb_PrimitiveAttribute.getAll()) || [];
      for (const a of attrs) {
        const key = String(a.getState_Key ? a.getState_Key() : '');
        if (key !== 'Designator') continue;
        const visible = a.getState_ValueVisible ? Boolean(a.getState_ValueVisible()) : true;
        const fsMil = Number(a.getState_FontSize ? a.getState_FontSize() : 0) || 0;
        const lwMil = Number(a.getState_LineWidth ? a.getState_LineWidth() : 0) || 0;
        const layerNum = Number(a.getState_Layer ? a.getState_Layer() : 3) || 3;
        if (fsMil <= 0) continue;
        const parentId = String(a.getState_ParentPrimitiveId ? a.getState_ParentPrimitiveId() : '');
        texts.push({
          id: String(a.getState_PrimitiveId ? a.getState_PrimitiveId() : ''),
          xMm: milToMm(a.getState_X ? a.getState_X() : 0),
          yMm: milToMm(a.getState_Y ? a.getState_Y() : 0),
          fontSizeMm: milToMm(fsMil),
          lineWidthMm: milToMm(lwMil),
          text: String(a.getState_Value ? a.getState_Value() : '').slice(0, 32),
          layer: layerNum,
          mirror: Boolean(a.getState_Mirror ? a.getState_Mirror() : false),
          visible,
          rotationDeg: Number(a.getState_Rotation ? a.getState_Rotation() : 0) || 0,
          alignMode: Number(a.getState_AlignMode ? a.getState_AlignMode() : 5) || 5,
          ownerId: parentId || undefined,
          ownerRef: parentId ? compRefById.get(parentId) : undefined,
          kind: 'designator',
        });
        if (texts.length >= 800) break;
      }
    }
    if (eda.pcb_PrimitivePolyline && typeof eda.pcb_PrimitivePolyline.getAll === 'function') {
      for (const lyr of [3, 4]) {
        const polys = (await eda.pcb_PrimitivePolyline.getAll(undefined, lyr)) || [];
        for (const pl of polys) {
          const lwMil = Number(pl.getState_LineWidth ? pl.getState_LineWidth() : 0) || 0;
          if (lwMil <= 0) continue;
          silkLines.push({
            id: String(pl.getState_PrimitiveId ? pl.getState_PrimitiveId() : ''),
            layer: lyr,
            lineWidthMm: milToMm(lwMil),
          });
          if (silkLines.length >= 600) break;
        }
      }
    }
    out.liveMetadata.silkTexts = texts;
    out.liveMetadata.silkLines = silkLines;
  } catch {}
  try {
    if (eda.pcb_PrimitiveVia && typeof eda.pcb_PrimitiveVia.getAll === 'function') {
      const vias = (await eda.pcb_PrimitiveVia.getAll()) || [];
      for (const v of vias) {
        const vt = v.getState_ViaType ? Number(v.getState_ViaType()) : 0;
        const bRule = v.getState_DesignRuleBlindViaName ? v.getState_DesignRuleBlindViaName() : null;
        if (vt === 1 || bRule) {
          const id = String(v.getState_PrimitiveId ? v.getState_PrimitiveId() : '');
          if (id) out.liveMetadata.blindViaIds.push(id);
        }
      }
    }
  } catch {}
}

return out;
`.trim();
}
