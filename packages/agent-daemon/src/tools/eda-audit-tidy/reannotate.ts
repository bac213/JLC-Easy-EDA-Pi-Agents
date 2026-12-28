import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCircuitYaml, stringifyCircuitYaml } from '@eda-pi/protocol';
import type { EdaBridge } from '../../bridge/edaBridge.js';
import { clearNetlistCache, fetchAllSchematicComponents } from '../edaInspectService.js';
import { str } from './helpers.js';

// ============================================================================
// Spatial Re-Annotation & Atomic circuit.yaml Sync
// ============================================================================

export interface ReannotatePlanEntry {
  pageName: string;
  pageUuid: string;
  oldRef: string;
  newRef: string;
  prefix: string;
  primitiveIds: string[];
  anchorX: number;
  anchorY: number;
}

export interface ReannotateResult {
  ok: boolean;
  dry_run: boolean;
  scope: 'page' | 'project';
  total_components: number;
  renamed_count: number;
  ref_map: Record<string, string>;
  circuit_yamls_updated: string[];
  by_page: Array<{ page: string; total: number; renamed: number }>;
  warnings?: string[];
  error?: string;
}

async function syncReannotatedRefsToCircuitYamls(
  cwd: string | undefined,
  refMap: Record<string, string>,
): Promise<string[]> {
  if (!cwd || Object.keys(refMap).length === 0) return [];
  const modsDir = path.join(cwd, '.eda-agent', 'modules');
  let entries: string[];
  try {
    entries = await fs.readdir(modsDir);
  } catch {
    return [];
  }
  const upperMap = new Map<string, string>();
  for (const [oldRef, newRef] of Object.entries(refMap)) {
    if (oldRef !== newRef) upperMap.set(oldRef.toUpperCase(), newRef);
  }
  if (upperMap.size === 0) return [];

  const updatedPaths: string[] = [];
  for (const name of entries) {
    const circuitPath = path.join(modsDir, name, 'circuit.yaml');
    try {
      const raw = await fs.readFile(circuitPath, 'utf8');
      const parsed = parseCircuitYaml(raw);
      let changed = false;
      for (const comp of parsed.components) {
        const mapped = upperMap.get(comp.ref.trim().toUpperCase());
        if (mapped && mapped !== comp.ref) {
          comp.ref = mapped;
          changed = true;
        }
      }
      for (const [netName, eps] of Object.entries(parsed.nets)) {
        parsed.nets[netName] = eps.map((ep) => {
          const dot = ep.indexOf('.');
          if (dot <= 0) return ep;
          const refPart = ep.slice(0, dot).trim();
          const mapped = upperMap.get(refPart.toUpperCase());
          if (mapped && mapped !== refPart) {
            changed = true;
            return `${mapped}${ep.slice(dot)}`;
          }
          return ep;
        });
      }
      if (changed) {
        await fs.writeFile(circuitPath, stringifyCircuitYaml(parsed), 'utf8');
        updatedPaths.push(circuitPath.replace(/\\/g, '/'));
      }
    } catch {
      // Skip incomplete or unreadable module files
    }
  }
  return updatedPaths;
}

export async function runSchematicReannotation(
  bridge: EdaBridge,
  options: {
    targetPage?: string;
    targetPageUuid?: string;
    scope?: 'page' | 'project';
    dryRun: boolean;
    cwd?: string;
    autoRollback: boolean;
  },
): Promise<ReannotateResult> {
  const effectiveScope: 'page' | 'project' = options.scope ?? (options.targetPage ? 'page' : 'project');
  const warnings: string[] = [];

  let originalDocUuid = '';
  try {
    const curDoc = (await bridge.callEda('dmt_EditorControl.getCurrentDocumentInfo', [], 6000)) as
      | Record<string, unknown>
      | undefined;
    originalDocUuid = str(curDoc?.uuid);
  } catch {
    // Non-fatal
  }

  let pages: Array<{ name: string; uuid: string }> = [];
  try {
    const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(rawPages)) {
      pages = rawPages
        .map((p, idx) => ({
          name: str(p.name) || `Page${idx + 1}`,
          uuid: str(p.uuid),
        }))
        .filter((p) => Boolean(p.uuid));
    }
  } catch {
    // Fallback to active page below
  }
  if (pages.length === 0) {
    pages = [{ name: options.targetPage || 'CurrentPage', uuid: options.targetPageUuid || originalDocUuid || '' }];
  }

  const normalizeMatch = (s?: string) => (s ?? '').trim().toLowerCase();
  const isTargetPage = (pg: { name: string; uuid: string }): boolean => {
    if (effectiveScope === 'project') return true;
    if (options.targetPageUuid && pg.uuid === options.targetPageUuid) return true;
    if (options.targetPage && normalizeMatch(pg.name) === normalizeMatch(options.targetPage)) return true;
    return pages.length === 1;
  };

  const restoreOriginalPage = async () => {
    if (!originalDocUuid) return;
    try {
      const curDoc = (await bridge.callEda('dmt_EditorControl.getCurrentDocumentInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (str(curDoc?.uuid) !== originalDocUuid) {
        await bridge.callEda('dmt_EditorControl.openDocument', [originalDocUuid], 8000);
      }
    } catch {
      // Non-fatal
    }
  };

  interface LogicalPart {
    pageName: string;
    pageUuid: string;
    oldRef: string;
    prefix: string;
    oldNum: number;
    primitiveIds: string[];
    anchorX: number;
    anchorY: number;
  }

  const allPageParts: Array<{ page: { name: string; uuid: string }; parts: LogicalPart[]; inScope: boolean }> = [];
  let activeUuid = originalDocUuid;

  try {
    for (const pg of pages) {
      if (pg.uuid && pg.uuid !== activeUuid && pages.length > 1) {
        await bridge.callEda('dmt_EditorControl.openDocument', [pg.uuid], 8000);
        activeUuid = pg.uuid;
      }
      const rawComps = await fetchAllSchematicComponents(bridge, { types: ['part'] });
      const byRef = new Map<string, LogicalPart>();
      for (const c of Array.isArray(rawComps) ? rawComps : []) {
        if (str(c.componentType) !== 'part') continue;
        const pid = str(c.primitiveId);
        const ref = str(c.designator).trim();
        if (!pid || !ref) continue;
        const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
        if (!m) continue;
        const prefix = m[1].toUpperCase();
        const oldNum = Number(m[2]);
        const cx = Number(c.x ?? 0);
        const cy = Number(c.y ?? 0);
        const key = ref.toUpperCase();
        const existing = byRef.get(key);
        if (existing) {
          existing.primitiveIds.push(pid);
          if (cx < existing.anchorX || (Math.abs(cx - existing.anchorX) <= 1 && cy > existing.anchorY)) {
            existing.anchorX = cx;
            existing.anchorY = cy;
          }
        } else {
          byRef.set(key, {
            pageName: pg.name,
            pageUuid: pg.uuid,
            oldRef: ref,
            prefix,
            oldNum,
            primitiveIds: [pid],
            anchorX: cx,
            anchorY: cy,
          });
        }
      }
      const parts = Array.from(byRef.values()).sort((a, b) => {
        const colA = Math.floor(a.anchorX / 60);
        const colB = Math.floor(b.anchorX / 60);
        if (colA !== colB) return colA - colB;
        if (Math.abs(a.anchorY - b.anchorY) > 10) return b.anchorY - a.anchorY;
        if (Math.abs(a.anchorX - b.anchorX) > 1) return a.anchorX - b.anchorX;
        return a.oldRef.localeCompare(b.oldRef);
      });
      allPageParts.push({ page: pg, parts, inScope: isTargetPage(pg) });
    }

    // Track numbers already occupied on out-of-scope pages (when scope='page')
    const lockedNumsByPrefix = new Map<string, Set<number>>();
    for (const grp of allPageParts) {
      if (grp.inScope) continue;
      for (const pt of grp.parts) {
        let set = lockedNumsByPrefix.get(pt.prefix);
        if (!set) {
          set = new Set<number>();
          lockedNumsByPrefix.set(pt.prefix, set);
        }
        set.add(pt.oldNum);
      }
    }

    const nextNumByPrefix = new Map<string, number>();
    const plan: ReannotatePlanEntry[] = [];
    const byPageSummary: Array<{ page: string; total: number; renamed: number }> = [];
    const refMap: Record<string, string> = {};
    let totalComponents = 0;

    for (const grp of allPageParts) {
      if (!grp.inScope) continue;
      let pageRenamed = 0;
      for (const pt of grp.parts) {
        totalComponents += 1;
        const locked = lockedNumsByPrefix.get(pt.prefix);
        let candidate = nextNumByPrefix.get(pt.prefix) ?? 1;
        while (locked?.has(candidate)) candidate += 1;
        nextNumByPrefix.set(pt.prefix, candidate + 1);
        const newRef = `${pt.prefix}${candidate}`;
        plan.push({
          pageName: pt.pageName,
          pageUuid: pt.pageUuid,
          oldRef: pt.oldRef,
          newRef,
          prefix: pt.prefix,
          primitiveIds: pt.primitiveIds,
          anchorX: pt.anchorX,
          anchorY: pt.anchorY,
        });
        if (pt.oldRef !== newRef) {
          refMap[pt.oldRef] = newRef;
          pageRenamed += 1;
        }
      }
      byPageSummary.push({ page: grp.page.name, total: grp.parts.length, renamed: pageRenamed });
    }

    const changedEntries = plan.filter((e) => e.oldRef !== e.newRef);

    if (options.dryRun || changedEntries.length === 0) {
      await restoreOriginalPage();
      return {
        ok: true,
        dry_run: options.dryRun,
        scope: effectiveScope,
        total_components: totalComponents,
        renamed_count: changedEntries.length,
        ref_map: refMap,
        circuit_yamls_updated: [],
        by_page: byPageSummary,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    // Two-phase collision-free rename across target page(s)
    const appliedHistory: Array<{ pageUuid: string; pid: string; oldRef: string }> = [];
    const entriesByPage = new Map<string, ReannotatePlanEntry[]>();
    for (const e of changedEntries) {
      const list = entriesByPage.get(e.pageUuid) ?? [];
      list.push(e);
      entriesByPage.set(e.pageUuid, list);
    }

    try {
      let tmpCounter = 1;
      const tmpByEntry = new Map<ReannotatePlanEntry, string>();
      // Phase A: oldRef -> unique temporary placeholder
      for (const [pgUuid, list] of entriesByPage.entries()) {
        if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
          await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
          activeUuid = pgUuid;
        }
        for (const e of list) {
          const tmpRef = `ZZTMP${tmpCounter++}`;
          tmpByEntry.set(e, tmpRef);
          for (const pid of e.primitiveIds) {
            await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: tmpRef }], 8000);
            appliedHistory.push({ pageUuid: pgUuid, pid, oldRef: e.oldRef });
          }
        }
      }
      // Phase B: temporary placeholder -> final newRef
      for (const [pgUuid, list] of entriesByPage.entries()) {
        if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
          await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
          activeUuid = pgUuid;
        }
        for (const e of list) {
          for (const pid of e.primitiveIds) {
            await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: e.newRef }], 8000);
          }
        }
      }
    } catch (renameErr) {
      if (options.autoRollback && appliedHistory.length > 0) {
        const byPg = new Map<string, Array<{ pid: string; oldRef: string }>>();
        for (const h of appliedHistory) {
          const arr = byPg.get(h.pageUuid) ?? [];
          arr.push({ pid: h.pid, oldRef: h.oldRef });
          byPg.set(h.pageUuid, arr);
        }
        for (const [pgUuid, items] of byPg.entries()) {
          try {
            if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
              await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
              activeUuid = pgUuid;
            }
            for (const item of items) {
              await bridge.callEda('sch_PrimitiveComponent.modify', [item.pid, { designator: item.oldRef }], 6000);
            }
          } catch {
            // Best-effort rollback
          }
        }
      }
      await restoreOriginalPage();
      return {
        ok: false,
        dry_run: false,
        scope: effectiveScope,
        total_components: totalComponents,
        renamed_count: 0,
        ref_map: {},
        circuit_yamls_updated: [],
        by_page: byPageSummary,
        error: `位号重排执行失败${options.autoRollback ? '（已尝试回滚原位号）' : ''}: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`,
      };
    }

    await restoreOriginalPage();
    clearNetlistCache();

    // Sync renamed refs back into .eda-agent/modules/*/circuit.yaml atomically
    const updatedYamls = await syncReannotatedRefsToCircuitYamls(options.cwd, refMap);

    return {
      ok: true,
      dry_run: false,
      scope: effectiveScope,
      total_components: totalComponents,
      renamed_count: changedEntries.length,
      ref_map: refMap,
      circuit_yamls_updated: updatedYamls,
      by_page: byPageSummary,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    await restoreOriginalPage();
    return {
      ok: false,
      dry_run: options.dryRun,
      scope: effectiveScope,
      total_components: 0,
      renamed_count: 0,
      ref_map: {},
      circuit_yamls_updated: [],
      by_page: [],
      error: `位号重排准备异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
