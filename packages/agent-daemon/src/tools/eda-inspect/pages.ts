import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  computeSheetSafeAreaLive,
  isExplicitlyDisabledFlag,
  matchSheetPresetKey,
  roundHalf,
  SHEET_PRESETS,
  type SheetSafeArea,
} from '../edaGeometry.js';
import {
  clearNetlistCache,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  str,
} from './netlist.js';

const DEFAULT_BLANK_PAGE_NAME_RE = /^(p\d+|page\s*\d+|schematic\s*page\s*\d+|原理图页\s*\d+)$/i;

/**
 * Wait for EasyEDA Pro's asynchronous project tree (DMT_Project.waitForReady, v4.1.79+).
 * Falls back cleanly to a brief settle delay on older builds or test mocks.
 */
export async function waitForProjectTreeReady(
  bridge: EdaBridge,
  timeoutMs = 10000,
): Promise<boolean> {
  try {
    const res = await bridge.callEda('dmt_Project.waitForReady', [undefined, timeoutMs], timeoutMs + 2000);
    if (res === true) return true;
  } catch {
    // Older client or mock without waitForReady
  }
  await new Promise((r) => setTimeout(r, 150));
  return false;
}

/**
 * Wait for EasyEDA Pro schematic canvas/read-model consistency (SCH_Document.waitForAllDocsConsistent, v4.1.118+).
 * Safe no-op on older builds or test mocks.
 */
export async function waitForSchematicDocsConsistent(
  bridge: EdaBridge,
  timeoutMs = 15000,
): Promise<boolean> {
  try {
    const res = (await bridge.callEda(
      'sch_Document.waitForAllDocsConsistent',
      [{ timeoutMs }],
      timeoutMs + 2000,
    )) as Record<string, unknown> | boolean | undefined;
    if (res === true) return true;
    if (res && typeof res === 'object' && res.ok === true) return true;
  } catch {
    // Older client or mock without waitForAllDocsConsistent
  }
  return false;
}

/**
 * Wait until a newly created schematic page actually appears in EasyEDA Pro's async project tree.
 * Empirically on v4.1.126 cloud/team projects, `dmt_Project.waitForReady()` returns `true` immediately
 * even before a newly created page or rename propagates into `getSchematicPageInfo` (~450-1500ms).
 */
export async function waitForSchematicPageInTree(
  bridge: EdaBridge,
  pageUuid: string,
  maxWaitMs = 3500,
): Promise<{ found: boolean; name?: string }> {
  if (!pageUuid) return { found: false };
  const deadline = Date.now() + maxWaitMs;
  let lastName = '';
  while (Date.now() <= deadline) {
    try {
      const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (info && typeof info === 'object' && str(info.uuid)) {
        lastName = str(info.name);
        return { found: true, name: lastName || undefined };
      }
    } catch {
      // Fallback to getAllSchematicPagesInfo
    }
    try {
      const all = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 5000)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(all)) {
        const hit = all.find((p) => str(p.uuid) === pageUuid);
        if (hit) {
          lastName = str(hit.name);
          return { found: true, name: lastName || undefined };
        }
      } else {
        // Legacy mock doesn't return array
        return { found: true };
      }
    } catch {
      return { found: true };
    }
    if (Date.now() + 250 > deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return { found: false, name: lastName || undefined };
}

/**
 * Rename a schematic page with async tree registration check, boolean/exception diagnostics,
 * and patient read-back polling (fixes EasyEDA Pro's ~450-1500ms async project-tree propagation
 * where `waitForReady()` returns `true` immediately while `getSchematicPageInfo` still holds the old name).
 */
export async function renameSchematicPageVerified(
  bridge: EdaBridge,
  pageUuid: string,
  desiredName: string,
): Promise<{ ok: boolean; actualName?: string; error?: string }> {
  const desired = desiredName.trim();
  if (!pageUuid || !desired) {
    return { ok: false, error: 'renameSchematicPageVerified 需要非空 pageUuid 与 desiredName' };
  }

  const readCurrentName = async (): Promise<{
    known: boolean;
    exists: boolean;
    name: string;
  }> => {
    try {
      const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (info && typeof info === 'object' && str(info.name)) {
        return { known: true, exists: true, name: str(info.name) };
      }
    } catch {
      // Fall back to getAllSchematicPagesInfo
    }
    try {
      const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(rawPages)) {
        const found = rawPages.find((p) => str(p.uuid) === pageUuid);
        if (found) {
          return { known: true, exists: true, name: str(found.name) };
        }
        return { known: true, exists: false, name: '' };
      }
    } catch {
      // Ignore read errors on minimal mocks
    }
    return { known: false, exists: false, name: '' };
  };

  let lastActualName = '';
  let lastApiDetail = '';
  let closedTabToReopen = false;

  const findOpenTabId = async (expectedName: string): Promise<string> => {
    try {
      const curDoc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)) as
        | Record<string, unknown>
        | undefined;
      if (curDoc && str(curDoc.uuid) === pageUuid && str(curDoc.tabId)) {
        return str(curDoc.tabId);
      }
    } catch {
      // Fall through to split-screen tree inspection
    }
    try {
      const tree = (await bridge.callEda('dmt_EditorControl.getSplitScreenTree', [], 4000)) as
        | Record<string, unknown>
        | undefined;
      if (!tree || typeof tree !== 'object') return '';
      const matchedByUuid: string[] = [];
      const matchedByTitle: string[] = [];
      const wantTitle = expectedName.trim().toLowerCase();
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        const rec = node as Record<string, unknown>;
        if (Array.isArray(rec.tabs)) {
          for (const t of rec.tabs) {
            if (!t || typeof t !== 'object') continue;
            const tab = t as Record<string, unknown>;
            const tid = str(tab.tabId);
            if (!tid) continue;
            if (str(tab.uuid) === pageUuid || str(tab.documentUuid) === pageUuid) {
              matchedByUuid.push(tid);
            } else if (wantTitle && str(tab.title).trim().toLowerCase() === wantTitle) {
              matchedByTitle.push(tid);
            }
          }
        }
        if (Array.isArray(rec.children)) {
          for (const ch of rec.children) walk(ch);
        }
      };
      walk(tree);
      if (matchedByUuid.length > 0) return matchedByUuid[0];
      // Only use title match if unambiguous across all open tabs
      if (matchedByTitle.length === 1) return matchedByTitle[0];
    } catch {
      // Not available on older clients / unit test mocks
    }
    return '';
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await waitForProjectTreeReady(bridge, 8000);
      let renameOk = false;
      try {
        const res = await bridge.callEda(
          'dmt_Schematic.modifySchematicPageName',
          [pageUuid, desired],
          8000,
        );
        lastApiDetail = `ret=${String(res)}`;
        // Treat undefined as legacy/mock success; explicit false means rename was rejected!
        renameOk = res !== false;
      } catch (err) {
        renameOk = false;
        lastApiDetail = `err=${err instanceof Error ? err.message : String(err)}`;
      }

      await waitForProjectTreeReady(bridge, 8000);

      // When EasyEDA Pro accepted the rename (`res !== false`), poll patiently for up to 2.75s
      // (empirically takes ~450-1200ms on cloud/team projects) before retrying the write!
      const maxPolls = renameOk ? 11 : 1;
      for (let poll = 0; poll < maxPolls; poll++) {
        const snap = await readCurrentName();
        if (!snap.known || !snap.exists) {
          if (renameOk) return { ok: true, actualName: desired };
          break;
        }
        lastActualName = snap.name;
        if (lastActualName.toLowerCase() === desired.toLowerCase()) {
          return { ok: true, actualName: lastActualName };
        }
        if (poll + 1 < maxPolls) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      if (attempt === 0 && !renameOk) {
        // Escalation 1: save any dirty schematic state first; if the target page is currently open in a tab,
        // safely close it (ONLY after save succeeds!) so `modifySchematicPageName` runs on an un-locked closed page
        // (matching EasyEDA Pro's official SDK example). Otherwise open+activate it.
        let closedTargetTab = false;
        const openTabId = await findOpenTabId(lastActualName);
        if (openTabId) {
          const saved = await bridge.callEda('sch_Document.save', [], 6000).catch(() => false);
          if (saved !== false) {
            const closed = await bridge
              .callEda('dmt_EditorControl.closeDocument', [openTabId], 6000)
              .catch(() => false);
            if (closed !== false) {
              closedTargetTab = true;
              closedTabToReopen = true;
            }
          }
        }
        if (!closedTargetTab) {
          await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
          await bridge
            .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 5000], 6000)
            .catch(() => {});
          await bridge.callEda('sch_Document.save', [], 6000).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 400));
      } else if (attempt === 1) {
        if (!renameOk) {
          // Escalation 2: try the active-open + saved state so both closed-tab and open-tab paths are covered
          await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
          await bridge
            .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 5000], 6000)
            .catch(() => {});
          await bridge.callEda('sch_Document.save', [], 6000).catch(() => {});
          closedTabToReopen = false;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    return {
      ok: false,
      actualName: lastActualName || undefined,
      error: `重命名原理图页失败：期望 "${desired}"，工程树回读仍为 "${lastActualName || '未知'}"（pageUuid=${pageUuid}${lastApiDetail ? `, ${lastApiDetail}` : ''}）`,
    };
  } finally {
    if (closedTabToReopen) {
      await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
      await bridge
        .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 5000], 6000)
        .catch(() => {});
    }
  }
}

export interface SchematicPageTitleBlockFieldPatch {
  value: string | number | boolean;
  showTitle?: boolean;
  showValue?: boolean;
}

export interface SchematicPagePropertiesInput {
  /** Preset sheet size: A4 / A3 / A2 / A1 / A0 / LETTER / Custom */
  page_size?: string;
  /** Sheet width in schematic 10mil units (e.g. A3 = 1655, A4 = 1170) */
  width?: number;
  /** Sheet height in schematic 10mil units (e.g. A3 = 1170, A4 = 825) */
  height?: number;
  /** Show or hide the bottom-right title block (明细表). Newly created pages default to false. */
  show_title_block?: boolean;
  /** Show or hide the drawing border (边框). */
  show_border?: boolean;
  /** Title block corner position (e.g. "3" = bottom-right / 右下). */
  title_block_position?: string;
  /** Border zone/region start corner (e.g. "1" = top-left / 左上). */
  region_start?: string;
  /** Horizontal border zone count (X轴分区数量). */
  x_region_count?: number;
  /** Vertical border zone count (Y轴分区数量). */
  y_region_count?: number;
  /** Border blade width in 10mil units (刃带宽, e.g. 10 = 0.1inch). */
  blade_width?: number;
  /** Border color hex string (e.g. "#A000" or ""). */
  border_color?: string;
  /** Arbitrary title block fields (Company, Version, Drawed, Reviewed, Part Number, Name, Description, Page Size, etc.) */
  title_block_fields?: Record<
    string,
    string | number | boolean | SchematicPageTitleBlockFieldPatch
  >;
}

export const DEFAULT_NEW_PAGE_PROPERTIES: SchematicPagePropertiesInput = {
  page_size: 'A3',
  show_title_block: false,
};

function normalizePageSizeRequest(raw?: string): {
  presetKey?: string;
  canonicalName?: string;
  isCustom?: boolean;
  error?: string;
} {
  if (raw === undefined) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const upper = trimmed.toUpperCase();
  if (upper === 'CUSTOM' || trimmed === '自定义') {
    return { canonicalName: 'Custom', isCustom: true };
  }
  if (SHEET_PRESETS[upper]) {
    return {
      presetKey: upper,
      canonicalName: upper === 'LETTER' ? 'Letter' : upper,
    };
  }
  return {
    error: `不支持的图幅尺寸 "${raw}"（合法值：A4 / A3 / A2 / A1 / A0 / LETTER / Custom）`,
  };
}

function readTitleBlockNum(
  tb: Record<string, { value?: unknown }> | undefined,
  key: string,
): number | undefined {
  const v = tb?.[key]?.value;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Configure schematic page properties (sheet size, width/height, border, title block visibility & fields)
 * via EasyEDA Pro's `dmt_Schematic.modifySchematicPageTitleBlock` with active-page switching,
 * 3-field normalization, defensive fallback across EDA kernel versions, and read-back verification.
 */
/**
 * Detect whether EasyEDA Pro's `titleBlockData` on a schematic page is ready for
 * `dmt_Schematic.modifySchematicPageTitleBlock`.
 * - Non-empty `titleBlockData` object => `true`.
 * - Explicit empty object `{}` on a page with a sheet (`hasSheet !== false`) => `false`
 *   (EasyEDA Pro kernel rejects `modifySchematicPageTitleBlock` with "明细表定义尚未就绪").
 * - Omitted `titleBlockData` (e.g. minimal unit-test mocks) => `true` for backward compatibility.
 */
export function isTitleBlockDataReady(
  pageInfo: Record<string, unknown> | null | undefined,
  safeArea?: SheetSafeArea,
): boolean {
  if (!pageInfo || typeof pageInfo !== 'object') return true;
  if (!('titleBlockData' in pageInfo) || pageInfo.titleBlockData === undefined || pageInfo.titleBlockData === null) {
    return true;
  }
  if (typeof pageInfo.titleBlockData === 'object' && !Array.isArray(pageInfo.titleBlockData)) {
    const keys = Object.keys(pageInfo.titleBlockData as Record<string, unknown>);
    if (keys.length === 0) {
      return safeArea?.has_sheet === false;
    }
    return true;
  }
  return true;
}

export async function configureSchematicPageProperties(
  bridge: EdaBridge,
  targetPage: string | undefined,
  props: SchematicPagePropertiesInput,
  opts: { skipPageSwitch?: boolean } = {},
): Promise<{
  ok: boolean;
  page_uuid?: string;
  page_name?: string;
  applied_keys?: string[];
  show_title_block?: boolean;
  page_size?: string;
  width?: number;
  height?: number;
  show_border?: boolean;
  canvas?: SheetSafeArea;
  warning?: string;
  title_block_uninitialized?: boolean;
  retryable?: boolean;
  error?: string;
}> {
  if (!props || typeof props !== 'object') {
    return { ok: false, error: 'update_page 缺少 page_properties 参数对象' };
  }

  const sizeNorm = normalizePageSizeRequest(props.page_size);
  if (sizeNorm.error) {
    return { ok: false, error: sizeNorm.error };
  }
  if (props.width !== undefined && (!Number.isFinite(props.width) || props.width < 300)) {
    return { ok: false, error: `图页宽度 width=${String(props.width)} 无效（需 >= 300，单位 10mil；如 A3=1655）` };
  }
  if (props.height !== undefined && (!Number.isFinite(props.height) || props.height < 300)) {
    return { ok: false, error: `图页高度 height=${String(props.height)} 无效（需 >= 300，单位 10mil；如 A3=1170）` };
  }

  const hasAnyProp =
    sizeNorm.canonicalName !== undefined ||
    props.width !== undefined ||
    props.height !== undefined ||
    props.show_title_block !== undefined ||
    props.show_border !== undefined ||
    props.title_block_position !== undefined ||
    props.region_start !== undefined ||
    props.x_region_count !== undefined ||
    props.y_region_count !== undefined ||
    props.blade_width !== undefined ||
    props.border_color !== undefined ||
    (props.title_block_fields !== undefined && Object.keys(props.title_block_fields).length > 0);

  if (!hasAnyProp) {
    return {
      ok: false,
      error:
        'update_page 至少需要提供一个图页属性（page_size / width / height / show_title_block / show_border / title_block_position / region_start / x_region_count / y_region_count / blade_width / border_color / title_block_fields）',
    };
  }

  let pageUuid = '';
  let pageName = '';
  let pageInfo: Record<string, unknown> | undefined;

  if (!opts.skipPageSwitch && targetPage?.trim()) {
    const sw = await ensureTargetSchematicPage(bridge, targetPage.trim());
    if (!sw.ok) {
      return { ok: false, error: sw.error ?? `无法切换到目标图页 "${targetPage.trim()}"` };
    }
    pageUuid = str(sw.pageUuid);
    pageName = str(sw.pageName);
    pageInfo = sw.pageInfo ?? undefined;
  } else {
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
      if (cur && typeof cur === 'object') {
        pageInfo = cur;
        pageUuid = str(cur.uuid);
        pageName = str(cur.name);
      }
    } catch {
      // Non-fatal on minimal mocks
    }
  }

  const readLatestPageInfo = async (): Promise<Record<string, unknown> | undefined> => {
    if (pageUuid) {
      try {
        const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 6000)) as
          | Record<string, unknown>
          | undefined;
        if (info && typeof info === 'object') return info;
      } catch {
        // Fallback below
      }
    }
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
      if (cur && typeof cur === 'object') return cur;
    } catch {
      // Ignore on minimal mocks
    }
    return undefined;
  };

  if (!pageInfo) {
    pageInfo = await readLatestPageInfo();
    if (pageInfo) {
      pageUuid = pageUuid || str(pageInfo.uuid);
      pageName = pageName || str(pageInfo.name);
    }
  }

  // If EasyEDA Pro returned an empty `titleBlockData: {}` (newly created/unopened sheet),
  // attempt one openDocument + waitForDocumentReady cycle and re-read pageInfo to see if kernel initializes it.
  if (pageInfo && !isTitleBlockDataReady(pageInfo) && pageUuid) {
    await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 4000], 5000)
      .catch(() => {});
    const refreshed = await readLatestPageInfo();
    if (refreshed) {
      pageInfo = refreshed;
    }
  }

  const existingTb =
    pageInfo?.titleBlockData && typeof pageInfo.titleBlockData === 'object'
      ? (pageInfo.titleBlockData as Record<
          string,
          { showTitle?: unknown; showValue?: unknown; value?: unknown }
        >)
      : undefined;

  const getVisibility = (
    key: string,
    defaultShowValue = false,
  ): { showTitle: boolean; showValue: boolean } => {
    const cur = existingTb?.[key];
    return {
      showTitle: cur?.showTitle === true,
      showValue: typeof cur?.showValue === 'boolean' ? cur.showValue : defaultShowValue,
    };
  };

  type TbEntry = { showTitle: boolean; showValue: boolean; value: unknown };
  const tbData: Record<string, TbEntry> = {};

  let targetWidth: number | undefined;
  let targetHeight: number | undefined;

  if (sizeNorm.presetKey) {
    const preset = SHEET_PRESETS[sizeNorm.presetKey];
    targetWidth = roundHalf(props.width ?? preset.width);
    targetHeight = roundHalf(props.height ?? preset.height);
    tbData['Size'] = { showTitle: false, showValue: false, value: sizeNorm.canonicalName };
    tbData['Page Size'] = { ...getVisibility('Page Size', false), value: sizeNorm.canonicalName };
    tbData['Width'] = { showTitle: false, showValue: false, value: targetWidth };
    tbData['Height'] = { showTitle: false, showValue: false, value: targetHeight };
  } else {
    if (sizeNorm.isCustom) {
      tbData['Size'] = { showTitle: false, showValue: false, value: 'Custom' };
    }
    if (props.width !== undefined) {
      targetWidth = roundHalf(props.width);
      tbData['Width'] = { showTitle: false, showValue: false, value: targetWidth };
    }
    if (props.height !== undefined) {
      targetHeight = roundHalf(props.height);
      tbData['Height'] = { showTitle: false, showValue: false, value: targetHeight };
    }
    if (targetWidth !== undefined && targetHeight !== undefined && !sizeNorm.isCustom) {
      const matched = matchSheetPresetKey(targetWidth, targetHeight);
      if (matched) {
        const canonical = matched === 'LETTER' ? 'Letter' : matched;
        tbData['Size'] = { showTitle: false, showValue: false, value: canonical };
        tbData['Page Size'] = { ...getVisibility('Page Size', false), value: canonical };
      }
    }
  }

  const currentBorderDisabled = isExplicitlyDisabledFlag(existingTb?.Border?.value);
  if (props.show_border !== undefined) {
    const wantDisabled = !props.show_border;
    // EasyEDA Pro's `modifySchematicPageTitleBlock` can accidentally toggle Border OFF when re-sending
    // `{ showTitle: false, showValue: false, value: '1' }` on a page whose border is ALREADY visible!
    // Skip writing `Border` when already in the requested state; otherwise preserve showValue=true.
    if (wantDisabled !== currentBorderDisabled) {
      tbData['Border'] = {
        showTitle: false,
        showValue: props.show_border,
        value: props.show_border ? '1' : '0',
      };
    }
  }
  if (props.title_block_position !== undefined && props.title_block_position.trim() !== '') {
    tbData['Title Block Position'] = {
      showTitle: false,
      showValue: false,
      value: props.title_block_position.trim(),
    };
  }
  if (props.region_start !== undefined && props.region_start.trim() !== '') {
    tbData['Region Start'] = {
      showTitle: false,
      showValue: false,
      value: props.region_start.trim(),
    };
  }
  if (props.x_region_count !== undefined && Number.isFinite(props.x_region_count)) {
    tbData['X Region Count'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(1, Math.round(props.x_region_count)),
    };
  }
  if (props.y_region_count !== undefined && Number.isFinite(props.y_region_count)) {
    tbData['Y Region Count'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(1, Math.round(props.y_region_count)),
    };
  }
  if (props.blade_width !== undefined && Number.isFinite(props.blade_width)) {
    tbData['Blade Width'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(0, roundHalf(props.blade_width)),
    };
  }
  if (props.border_color !== undefined) {
    tbData['Color'] = { showTitle: false, showValue: false, value: props.border_color.trim() };
  }

  if (props.title_block_fields) {
    for (const [rawKey, rawVal] of Object.entries(props.title_block_fields)) {
      const key = rawKey.trim();
      if (!key || rawVal === undefined) continue;
      if (typeof rawVal === 'object' && rawVal !== null && 'value' in rawVal) {
        const baseVis = getVisibility(key, true);
        tbData[key] = {
          showTitle: typeof rawVal.showTitle === 'boolean' ? rawVal.showTitle : baseVis.showTitle,
          showValue: typeof rawVal.showValue === 'boolean' ? rawVal.showValue : baseVis.showValue,
          value: rawVal.value,
        };
      } else {
        tbData[key] = {
          ...getVisibility(key, true),
          value: rawVal,
        };
      }
    }
  }

  const showTitleBlockArg =
    typeof props.show_title_block === 'boolean' ? props.show_title_block : undefined;

  const invokeModify = async (
    showTb: boolean | undefined,
    data: Record<string, TbEntry> | undefined,
  ): Promise<{ ok: boolean; error?: string }> => {
    const hasData = Boolean(data && Object.keys(data).length > 0);
    if (showTb === undefined && !hasData) return { ok: true };
    const args: unknown[] = hasData ? [showTb, data] : [showTb];
    try {
      const res = await bridge.callEda('dmt_Schematic.modifySchematicPageTitleBlock', args, 10000);
      if (res === false) {
        return { ok: false, error: 'dmt_Schematic.modifySchematicPageTitleBlock 返回 false' };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // EasyEDA Pro kernel throws `TypeError: Cannot convert undefined or null to object` when
      // modifying only `showTitleBlock` without a 2nd object argument `{}`: retry once with `[showTb, {}]`.
      if (!hasData && /TypeError|cannot convert undefined or null to object/i.test(msg)) {
        try {
          const retryRes = await bridge.callEda(
            'dmt_Schematic.modifySchematicPageTitleBlock',
            [showTb, {}],
            10000,
          );
          if (retryRes !== false) return { ok: true };
          return { ok: false, error: 'dmt_Schematic.modifySchematicPageTitleBlock([showTb, {}]) 返回 false' };
        } catch (retryErr) {
          return { ok: false, error: retryErr instanceof Error ? retryErr.message : String(retryErr) };
        }
      }
      return { ok: false, error: msg };
    }
  };

  const warnings: string[] = [];
  let appliedKeys = Object.keys(tbData);
  let writeRes = await invokeModify(showTitleBlockArg, appliedKeys.length > 0 ? tbData : undefined);
  const isTitleBlockNotReadyErr = (errMsg?: string) =>
    typeof errMsg === 'string' && /明细表定义尚未就绪/.test(errMsg);

  // Defensive fallbacks for EasyEDA Pro kernel strictness on `Size` / `Width` / `Height`:
  if (!writeRes.ok && appliedKeys.length > 0 && !isTitleBlockNotReadyErr(writeRes.error)) {
    // Fallback 1: if `Size` + `Width`/`Height` together triggered TypeError/INVALID_PARAM, send `Size` without Width/Height
    if (tbData['Size'] && (tbData['Width'] || tbData['Height'])) {
      const withoutWH: Record<string, TbEntry> = { ...tbData };
      delete withoutWH['Width'];
      delete withoutWH['Height'];
      const retry1 = await invokeModify(showTitleBlockArg, withoutWH);
      if (retry1.ok) {
        writeRes = retry1;
        appliedKeys = Object.keys(withoutWH);
      }
    }
    // Fallback 2: if `Size` itself was rejected (e.g. Custom / Letter casing), send `Width`/`Height` + remaining fields without `Size`
    if (!writeRes.ok && tbData['Size']) {
      const withoutSize: Record<string, TbEntry> = { ...tbData };
      delete withoutSize['Size'];
      const retry2 = await invokeModify(showTitleBlockArg, withoutSize);
      if (retry2.ok) {
        writeRes = retry2;
        appliedKeys = Object.keys(withoutSize);
        warnings.push(`Size 键未被当前 EDA 内核接受，已回退通过 Width/Height 更新图幅`);
      }
    }
    // Fallback 3: apply `showTitleBlock` standalone if combined call failed
    if (!writeRes.ok && showTitleBlockArg !== undefined) {
      const retry3 = await invokeModify(showTitleBlockArg, undefined);
      if (retry3.ok) {
        warnings.push(
          `明细表可见性已更新为 ${showTitleBlockArg}，但部分图页属性未写入：${writeRes.error ?? '未知错误'}`,
        );
        writeRes = retry3;
        appliedKeys = [];
      }
    }
  }

  if (!writeRes.ok) {
    const rawErr = writeRes.error ?? '未知错误';
    if (isTitleBlockNotReadyErr(rawErr)) {
      return {
        ok: false,
        ...(pageUuid ? { page_uuid: pageUuid } : {}),
        ...(pageName ? { page_name: pageName } : {}),
        title_block_uninitialized: true,
        retryable: false,
        error: `修改图页属性失败：${rawErr}。立创当前图页 titleBlockData 为空，API 无法修改图幅/明细表，重复重试无效；请勿循环重试 update_page，请直接在当前图幅安全区内排布（避开 title_block_bbox）或拆新页。`,
      };
    }
    return {
      ok: false,
      ...(pageUuid ? { page_uuid: pageUuid } : {}),
      ...(pageName ? { page_name: pageName } : {}),
      error: `修改图页属性失败：${rawErr}`,
    };
  }

  // Read back & self-heal if EasyEDA Pro accepted `Size` without updating `Width`/`Height` (or vice versa)
  let afterInfo = await readLatestPageInfo();
  const afterTb =
    afterInfo?.titleBlockData && typeof afterInfo.titleBlockData === 'object'
      ? (afterInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;

  if (targetWidth !== undefined && targetHeight !== undefined && afterTb) {
    const readW = readTitleBlockNum(afterTb, 'Width');
    const readH = readTitleBlockNum(afterTb, 'Height');
    if (
      readW !== undefined &&
      readH !== undefined &&
      (Math.abs(readW - targetWidth) > 20 || Math.abs(readH - targetHeight) > 20)
    ) {
      const whFix = await invokeModify(undefined, {
        Width: { showTitle: false, showValue: false, value: targetWidth },
        Height: { showTitle: false, showValue: false, value: targetHeight },
      });
      if (whFix.ok) {
        if (!appliedKeys.includes('Width')) appliedKeys.push('Width');
        if (!appliedKeys.includes('Height')) appliedKeys.push('Height');
        afterInfo = (await readLatestPageInfo()) ?? afterInfo;
      } else {
        warnings.push(
          `回读尺寸仍为 ${readW}×${readH}（期望 ${targetWidth}×${targetHeight}），补写 Width/Height 失败：${whFix.error ?? ''}`,
        );
      }
    }
  }

  if (
    showTitleBlockArg !== undefined &&
    afterInfo &&
    typeof afterInfo.showTitleBlock === 'boolean' &&
    afterInfo.showTitleBlock !== showTitleBlockArg
  ) {
    const tbFix = await invokeModify(showTitleBlockArg, {
      'Title Block': { showTitle: false, showValue: false, value: showTitleBlockArg ? '1' : '0' },
    });
    if (tbFix.ok) {
      afterInfo = (await readLatestPageInfo()) ?? afterInfo;
    }
  }

  // Self-heal Border visibility if caller explicitly requested show_border and readback still disagrees
  if (props.show_border !== undefined && afterInfo) {
    const curAfterTb =
      afterInfo.titleBlockData && typeof afterInfo.titleBlockData === 'object'
        ? (afterInfo.titleBlockData as Record<string, { value?: unknown }>)
        : undefined;
    const readBorderEnabled = !isExplicitlyDisabledFlag(curAfterTb?.Border?.value);
    if (readBorderEnabled !== props.show_border) {
      for (const candidateVal of props.show_border ? [true, 1, '1'] : [false, 0, '0']) {
        const borderFix = await invokeModify(undefined, {
          Border: { showTitle: false, showValue: props.show_border, value: candidateVal },
        });
        if (!borderFix.ok) continue;
        const refreshed = await readLatestPageInfo();
        if (refreshed) {
          afterInfo = refreshed;
          const refTb =
            refreshed.titleBlockData && typeof refreshed.titleBlockData === 'object'
              ? (refreshed.titleBlockData as Record<string, { value?: unknown }>)
              : undefined;
          if (!isExplicitlyDisabledFlag(refTb?.Border?.value) === props.show_border) {
            if (!appliedKeys.includes('Border')) appliedKeys.push('Border');
            break;
          }
        }
      }
    }
  }

  const finalInfo = afterInfo ?? pageInfo;
  const finalTb =
    finalInfo?.titleBlockData && typeof finalInfo.titleBlockData === 'object'
      ? (finalInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;

  let canvas: SheetSafeArea | undefined;
  try {
    const rawComps = await fetchAllSchematicComponents(bridge);
    canvas = await computeSheetSafeAreaLive(
      bridge,
      Array.isArray(rawComps) ? rawComps : [],
      finalInfo,
    );
  } catch {
    // Non-fatal on mocks that don't expose getAll
  }

  const finalWidth = readTitleBlockNum(finalTb, 'Width') ?? canvas?.sheet_size?.width ?? targetWidth;
  const finalHeight = readTitleBlockNum(finalTb, 'Height') ?? canvas?.sheet_size?.height ?? targetHeight;
  const finalShowTitleBlock =
    typeof finalInfo?.showTitleBlock === 'boolean'
      ? finalInfo.showTitleBlock
      : (canvas?.show_title_block ?? showTitleBlockArg);
  const finalShowBorder =
    finalTb?.Border !== undefined
      ? String(finalTb.Border.value ?? '1').trim() !== '0'
      : (canvas?.show_border ?? props.show_border);

  return {
    ok: true,
    ...(pageUuid ? { page_uuid: pageUuid } : {}),
    ...(pageName ? { page_name: pageName } : {}),
    applied_keys: showTitleBlockArg !== undefined ? ['showTitleBlock', ...appliedKeys] : appliedKeys,
    ...(finalShowTitleBlock !== undefined ? { show_title_block: finalShowTitleBlock } : {}),
    ...(canvas?.page_size ? { page_size: canvas.page_size } : sizeNorm.canonicalName ? { page_size: sizeNorm.canonicalName } : {}),
    ...(finalWidth !== undefined ? { width: finalWidth } : {}),
    ...(finalHeight !== undefined ? { height: finalHeight } : {}),
    ...(finalShowBorder !== undefined ? { show_border: finalShowBorder } : {}),
    ...(canvas ? { canvas } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
  };
}

/**
 * Schematic "worktree" provisioner: ensure `targetPage` exists before launching a script subsession.
 * 1. Reuses exact matching existing page (by UUID or name);
 * 2. Else if a default blank page (e.g. "P1" with 0 parts & 0 wires) exists, renames and reuses it;
 * 3. Else creates a brand new schematic page with `targetPage` name, waiting on DMT_Project.waitForReady.
 * Newly created or blank-reused pages are automatically configured to A3 (1655×1170) with title block hidden
 * unless explicit `pageProperties` overrides are supplied.
 */
export async function ensureOrCreateSchematicPage(
  bridge: EdaBridge,
  targetPage: string,
  pageProperties?: SchematicPagePropertiesInput,
): Promise<{
  ok: boolean;
  action?: 'reused' | 'renamed_blank' | 'created' | 'reused_blank_unrenamed' | 'created_unrenamed';
  pageName?: string;
  pageUuid?: string;
  requestedName?: string;
  renameWarning?: string;
  pageConfig?: {
    applied: boolean;
    page_size?: string;
    width?: number;
    height?: number;
    show_title_block?: boolean;
    warning?: string;
  };
  error?: string;
}> {
  const desired = targetPage.trim();
  if (!desired) {
    return { ok: false, error: 'ensureOrCreateSchematicPage 需要非空的 target_page 名称' };
  }

  const applyPageDefaultsBestEffort = async (
    pageUuid: string,
    propsToApply: SchematicPagePropertiesInput,
  ) => {
    try {
      const cfg = await configureSchematicPageProperties(bridge, pageUuid, propsToApply, {
        skipPageSwitch: true,
      });
      if (cfg.ok) {
        return {
          applied: true,
          ...(cfg.page_size ? { page_size: cfg.page_size } : {}),
          ...(cfg.width !== undefined ? { width: cfg.width } : {}),
          ...(cfg.height !== undefined ? { height: cfg.height } : {}),
          ...(cfg.show_title_block !== undefined ? { show_title_block: cfg.show_title_block } : {}),
          ...(cfg.warning ? { warning: cfg.warning } : {}),
        };
      }
      return { applied: false, warning: cfg.error };
    } catch (err) {
      return {
        applied: false,
        warning: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const pages = Array.isArray(rawPages) ? rawPages : [];

  const desiredLow = desired.toLowerCase();
  const exact =
    pages.find((p) => str(p.uuid).toLowerCase() === desiredLow) ??
    pages.find((p) => str(p.name).toLowerCase() === desiredLow);

  if (exact) {
    const exactUuid = str(exact.uuid);
    let pageConfig:
      | {
          applied: boolean;
          page_size?: string;
          width?: number;
          height?: number;
          show_title_block?: boolean;
          warning?: string;
        }
      | undefined;
    if (pageProperties && Object.keys(pageProperties).length > 0 && exactUuid) {
      const sw = await ensureTargetSchematicPage(bridge, exactUuid);
      if (sw.ok) {
        pageConfig = await applyPageDefaultsBestEffort(exactUuid, pageProperties);
      }
    }
    return {
      ok: true,
      action: 'reused',
      pageName: str(exact.name) || desired,
      pageUuid: exactUuid,
      ...(pageConfig ? { pageConfig } : {}),
    };
  }

  const effectiveNewPageProps: SchematicPagePropertiesInput = {
    ...DEFAULT_NEW_PAGE_PROPERTIES,
    ...(pageProperties ?? {}),
  };

  // Check if there is a default empty blank page ("P1" / "Page1" / leftover empty "P2") we can cleanly rename and reuse
  const blankCandidates = pages.filter((p) => DEFAULT_BLANK_PAGE_NAME_RE.test(str(p.name)));
  for (const blankCandidate of blankCandidates) {
    const candUuid = str(blankCandidate.uuid);
    if (!candUuid) continue;
    const sw = await ensureTargetSchematicPage(bridge, candUuid);
    if (!sw.ok) continue;
    const [cRes, wRes] = await Promise.allSettled([
      fetchAllSchematicComponents(bridge, { types: ['part'] }),
      fetchAllSchematicWires(bridge),
    ]);
    const partCount =
      cRes.status === 'fulfilled' && Array.isArray(cRes.value)
        ? (cRes.value as Array<Record<string, unknown>>).filter(
            (c) => str(c.componentType) === 'part',
          ).length
        : 1;
    const wireCount =
      wRes.status === 'fulfilled' && Array.isArray(wRes.value) ? wRes.value.length : 1;
    if (partCount === 0 && wireCount === 0) {
      const renamed = await renameSchematicPageVerified(bridge, candUuid, desired);
      const pageConfig = await applyPageDefaultsBestEffort(candUuid, effectiveNewPageProps);
      clearNetlistCache();
      if (!renamed.ok) {
        const fallbackName = renamed.actualName || str(blankCandidate.name) || 'P1';
        return {
          ok: true,
          action: 'reused_blank_unrenamed',
          pageName: fallbackName,
          pageUuid: candUuid,
          requestedName: desired,
          renameWarning: renamed.error ?? `空白页重命名为 "${desired}" 失败，已回退绑定真实存在的空白页 "${fallbackName}"`,
          pageConfig,
        };
      }
      return {
        ok: true,
        action: 'renamed_blank',
        pageName: renamed.actualName || desired,
        pageUuid: candUuid,
        pageConfig,
      };
    }
  }

  // Create a brand new schematic page under the active schematic
  let schematicUuid = '';
  try {
    const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
      | Record<string, unknown>
      | undefined;
    schematicUuid = str(cur?.parentSchematicUuid);
  } catch {
    /* fallback below */
  }
  if (!schematicUuid && pages.length > 0) {
    schematicUuid = str(pages[0].parentSchematicUuid);
  }
  if (!schematicUuid) {
    const all = (await bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    schematicUuid = str(all?.[0]?.uuid);
  }
  if (!schematicUuid) {
    return { ok: false, error: '未找到所属原理图（Schematic），无法自动创建目标原理图页' };
  }

  const newPageUuid = str(
    await bridge.callEda('dmt_Schematic.createSchematicPage', [schematicUuid], 10000),
  );
  if (!newPageUuid) {
    return { ok: false, error: 'dmt_Schematic.createSchematicPage 未返回新页 UUID' };
  }
  // Wait for the newly created page to settle in the project tree, then rename BEFORE opening the tab
  // (matches EasyEDA Pro's official SDK example and avoids open-tab / dirty-doc lock rejections on 12+ page projects).
  await waitForSchematicPageInTree(bridge, newPageUuid, 3500);
  await new Promise((r) => setTimeout(r, 350));

  const renamed = await renameSchematicPageVerified(bridge, newPageUuid, desired);
  await bridge.callEda('dmt_EditorControl.openDocument', [newPageUuid], 10000).catch(() => {});
  await bridge
    .callEda('dmt_EditorControl.waitForDocumentReady', [newPageUuid, 8000], 9000)
    .catch(() => {});
  const pageConfig = await applyPageDefaultsBestEffort(newPageUuid, effectiveNewPageProps);
  clearNetlistCache();
  if (!renamed.ok) {
    const fallbackName = renamed.actualName || newPageUuid;
    return {
      ok: true,
      action: 'created_unrenamed',
      pageName: fallbackName,
      pageUuid: newPageUuid,
      requestedName: desired,
      renameWarning: renamed.error ?? `新建页重命名为 "${desired}" 失败，已回退绑定真实存在的新建页 "${fallbackName}"`,
      pageConfig,
    };
  }

  return {
    ok: true,
    action: 'created',
    pageName: renamed.actualName || desired,
    pageUuid: newPageUuid,
    pageConfig,
  };
}

export async function ensureTargetSchematicPage(
  bridge: EdaBridge,
  targetPage?: string,
): Promise<{
  ok: boolean;
  pageName?: string;
  pageUuid?: string;
  pageInfo?: Record<string, unknown> | null;
  switched?: boolean;
  error?: string;
}> {
  if (!targetPage?.trim()) {
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      return {
        ok: true,
        pageName: str(cur?.name),
        pageUuid: str(cur?.uuid),
        pageInfo: cur ?? null,
        switched: false,
      };
    } catch {
      return { ok: true, pageInfo: null, switched: false };
    }
  }

  const wanted = targetPage.trim().toLowerCase();
  const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const pages = Array.isArray(rawPages) ? rawPages : [];
  const matched =
    pages.find((p) => str(p.uuid).toLowerCase() === wanted) ??
    pages.find((p) => str(p.name).toLowerCase() === wanted) ??
    pages.find((p) => str(p.name).toLowerCase().includes(wanted));

  if (!matched) {
    return {
      ok: false,
      error: `未找到目标原理图页 "${targetPage}"，可用页面：${pages.map((p) => str(p.name)).join(', ')}`,
    };
  }

  const pageUuid = str(matched.uuid);
  const pageName = str(matched.name);

  // Always prefer getCurrentSchematicPageInfo() over getCurrentDocumentInfo() —
  // EasyEDA Pro's getCurrentDocumentInfo() can lag behind or return a parent schematic UUID.
  const readActivePageUuid = async (): Promise<string> => {
    try {
      const curSch = (await bridge.callEda(
        'dmt_Schematic.getCurrentSchematicPageInfo',
        [],
        4000,
      )) as Record<string, unknown> | undefined;
      const u = str(curSch?.uuid);
      if (u) return u;
    } catch {
      /* fallback below */
    }
    try {
      const curDoc = (await bridge.callEda(
        'dmt_SelectControl.getCurrentDocumentInfo',
        [],
        4000,
      )) as Record<string, unknown> | undefined;
      return str(curDoc?.uuid);
    } catch {
      return '';
    }
  };

  const curUuid = await readActivePageUuid();
  if (pageUuid && pageUuid !== curUuid) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const openRes = await bridge
        .callEda('dmt_EditorControl.openDocument', [pageUuid], 10000)
        .catch(() => undefined);
      // If openDocument returned a tabId (string), try activateDocument when switching to an already-open tab
      if (typeof openRes === 'string' && openRes.trim()) {
        await bridge
          .callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000)
          .catch(() => {});
      }
      await bridge
        .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 8000], 9000)
        .catch(() => {});
      await new Promise((r) => setTimeout(r, attempt === 0 ? 300 : 350));

      const afterUuid = await readActivePageUuid();
      // If bridge doesn't report a page UUID (e.g. unit test mocks) or matches target, we're done
      if (!afterUuid || afterUuid === pageUuid) {
        return { ok: true, pageName, pageUuid, pageInfo: matched, switched: true };
      }
    }

    const finalUuid = await readActivePageUuid();
    if (finalUuid && finalUuid !== pageUuid) {
      return {
        ok: false,
        pageName,
        pageUuid,
        pageInfo: matched,
        switched: false,
        error: `切页未能生效：已请求打开 "${pageName}" (${pageUuid})，但 EasyEDA 当前活跃页仍为 ${finalUuid}。请检查嘉立创 EDA 窗口状态或重试。`,
      };
    }
    return { ok: true, pageName, pageUuid, pageInfo: matched, switched: true };
  }

  return { ok: true, pageName, pageUuid, pageInfo: matched, switched: false };
}

export interface SourcePageIdentity {
  projectId: string;
  schematicName: string;
  pageName: string;
  pageUuid: string;
  pageInfo?: Record<string, unknown> | null;
}

/**
 * Resolve the official EasyEDA Pro Source API identity triple `{ projectId, schematicName, pageName }`
 * for `targetPage` (or the currently active schematic page when omitted).
 * Returns null gracefully on older builds or test mocks that do not expose project/schematic info.
 */
export async function resolveSourcePageIdentity(
  bridge: EdaBridge,
  targetPage?: string,
): Promise<SourcePageIdentity | null> {
  try {
    const [projRes, schRes, curPageRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000),
    ]);
    const proj =
      projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
        ? (projRes.value as Record<string, unknown>)
        : null;
    const projectId = str(proj?.uuid);
    if (!projectId) return null;

    const schs =
      schRes.status === 'fulfilled' && Array.isArray(schRes.value)
        ? (schRes.value as Array<Record<string, unknown>>)
        : [];
    const curPage =
      curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
        ? (curPageRes.value as Record<string, unknown>)
        : null;

    const wanted = (targetPage ?? '').trim().toLowerCase();
    for (const s of schs) {
      const schName = str(s.name);
      const pageArr = Array.isArray(s.page) ? (s.page as Array<Record<string, unknown>>) : [];
      for (const p of pageArr) {
        const pUuid = str(p.uuid);
        const pName = str(p.name);
        if (!wanted) {
          if (curPage && pUuid && pUuid === str(curPage.uuid)) {
            return { projectId, schematicName: schName, pageName: pName, pageUuid: pUuid, pageInfo: p };
          }
        } else if (
          pUuid.toLowerCase() === wanted ||
          pName.toLowerCase() === wanted ||
          `${schName}/${pName}`.toLowerCase() === wanted
        ) {
          return { projectId, schematicName: schName, pageName: pName, pageUuid: pUuid, pageInfo: p };
        }
      }
    }
    if (!wanted && curPage && str(curPage.uuid)) {
      const fallbackSch = str(curPage.parentSchematicName) || str(schs[0]?.name);
      if (fallbackSch) {
        return {
          projectId,
          schematicName: fallbackSch,
          pageName: str(curPage.name),
          pageUuid: str(curPage.uuid),
          pageInfo: curPage,
        };
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

export interface ReadOnlySchPlacement {
  ref: string;
  sheetId: string;
  x: number;
  y: number;
  sheetDiag: number;
}

/**
 * Collect schematic component `(ref, sheetId, x, y, sheetDiag)` across up to `maxPages` pages
 * strictly via the read-only Source API (`sch_Document.getElementsInRegion`) with ZERO tab switches.
 * Used to feed optional schematic-proximity features (`pair_feats[16..19]`) into GraphGPS v2/v2.1.
 * Gracefully returns an empty Map whenever the Source API is unavailable.
 */
export async function collectSchematicPlacementsReadOnly(
  bridge: EdaBridge,
  opts: { maxPages?: number; timeoutMs?: number } = {},
): Promise<Map<string, ReadOnlySchPlacement[]>> {
  const result = new Map<string, ReadOnlySchPlacement[]>();
  const timeoutMs = opts.timeoutMs ?? 2500;
  const maxPages = Math.max(1, Math.min(20, opts.maxPages ?? 12));
  try {
    const [projRes, schRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], timeoutMs),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], timeoutMs),
    ]);
    const proj =
      projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
        ? (projRes.value as Record<string, unknown>)
        : null;
    const projectId = str(proj?.uuid);
    if (!projectId) return result;

    const schs =
      schRes.status === 'fulfilled' && Array.isArray(schRes.value)
        ? (schRes.value as Array<Record<string, unknown>>)
        : [];
    const pages: Array<{ schematicName: string; pageName: string; sheetId: string }> = [];
    for (const s of schs) {
      const schName = str(s.name);
      const pageArr = Array.isArray(s.page) ? (s.page as Array<Record<string, unknown>>) : [];
      for (const p of pageArr) {
        const pName = str(p.name);
        if (!pName) continue;
        pages.push({
          schematicName: schName,
          pageName: pName,
          sheetId: str(p.uuid) || `${schName}/${pName}`,
        });
        if (pages.length >= maxPages) break;
      }
      if (pages.length >= maxPages) break;
    }
    if (!pages.length) return result;

    const reads = await Promise.allSettled(
      pages.map(async (pg) => {
        const elemRes = (await bridge.callEda(
          'sch_Document.getElementsInRegion',
          [
            {
              projectId,
              schematicName: pg.schematicName,
              pageName: pg.pageName,
              region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
            },
          ],
          timeoutMs,
        )) as Record<string, unknown> | undefined;
        if (!elemRes || elemRes.ok !== true || !Array.isArray(elemRes.value)) return [];
        const comps: Array<{ ref: string; x: number; y: number }> = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const el of elemRes.value as Array<Record<string, unknown>>) {
          if (str(el.type) !== 'Component') continue;
          const ref = str(el.designator);
          const x = typeof el.x === 'number' && Number.isFinite(el.x) ? el.x : NaN;
          const y = typeof el.y === 'number' && Number.isFinite(el.y) ? el.y : NaN;
          if (!ref || !Number.isFinite(x) || !Number.isFinite(y)) continue;
          if (ref.startsWith('#')) continue;
          comps.push({ ref, x, y });
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const diag =
          comps.length >= 2 ? Math.max(100, Math.hypot(maxX - minX, maxY - minY)) : 1000;
        return comps.map((c) => ({
          ref: c.ref,
          sheetId: pg.sheetId,
          x: c.x,
          y: c.y,
          sheetDiag: diag,
        }));
      }),
    );

    for (const r of reads) {
      if (r.status !== 'fulfilled') continue;
      for (const item of r.value) {
        const key = item.ref.toUpperCase();
        const arr = result.get(key) ?? [];
        arr.push(item);
        result.set(key, arr);
      }
    }
  } catch {
    // Strictly best-effort
  }
  return result;
}

export function rotationFromPinSide(side?: string): number {
  const s = (side ?? '').trim().toLowerCase();
  if (s === 'right') return 0;
  if (s === 'top') return 90;
  if (s === 'left') return 180;
  if (s === 'bottom') return 270;
  return 0;
}

export async function captureActivePcbTabSnapshot(
  bridge: EdaBridge,
): Promise<{ uuid: string; tabId?: string } | null> {
  try {
    const doc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)) as
      | Record<string, unknown>
      | undefined;
    if (doc && Number(doc.documentType) === 3) {
      const uuid = str(doc.uuid);
      const tabId = str(doc.tabId) || undefined;
      if (uuid) return { uuid, tabId };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function restorePcbTabSnapshot(
  bridge: EdaBridge,
  snap: { uuid: string; tabId?: string } | null,
): Promise<boolean> {
  if (!snap?.uuid) return false;
  try {
    const cur = (await bridge
      .callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)
      .catch(() => null)) as Record<string, unknown> | null;
    if (cur && Number(cur.documentType) === 3 && str(cur.uuid) === snap.uuid) {
      return false;
    }
    if (snap.tabId) {
      await bridge.callEda('dmt_EditorControl.activateDocument', [snap.tabId], 5000).catch(() => {});
      const afterAct = (await bridge
        .callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 3000)
        .catch(() => null)) as Record<string, unknown> | null;
      if (afterAct && Number(afterAct.documentType) === 3 && str(afterAct.uuid) === snap.uuid) {
        return true;
      }
    }
    const openRes = await bridge
      .callEda('dmt_EditorControl.openDocument', [snap.uuid], 8000)
      .catch(() => undefined);
    if (typeof openRes === 'string' && openRes.trim()) {
      await bridge.callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000).catch(() => {});
    }
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [snap.uuid, 6000], 7000)
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function resolveFirstSchematicPageUuid(bridge: EdaBridge): Promise<string | null> {
  try {
    const pages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 5000)) as
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(pages)) {
      const first = pages.find((p) => str(p?.uuid));
      if (first) return str(first.uuid);
    }
  } catch {
    /* ignore */
  }
  return null;
}
