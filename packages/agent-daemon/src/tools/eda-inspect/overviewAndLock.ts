import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  getParsedNetlist,
  resolvePopulateFlags,
  str,
} from './netlist.js';

export async function getProjectOverview(bridge: EdaBridge) {
  const [projRes, docRes, curPageRes, pagesRes, pcbsRes, compsRes, wiresRes, textsRes] =
    await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 6000),
      bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000),
      bridge.callEda('dmt_Pcb.getAllPcbsInfo', [], 6000),
      fetchAllSchematicComponents(bridge),
      fetchAllSchematicWires(bridge),
      bridge.callEda('sch_PrimitiveText.getAll', [], 8000),
    ]);

  const proj =
    projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
      ? (projRes.value as Record<string, unknown>)
      : null;
  const doc =
    docRes.status === 'fulfilled' && docRes.value && typeof docRes.value === 'object'
      ? (docRes.value as Record<string, unknown>)
      : null;
  const curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  const rawPages =
    pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)
      ? (pagesRes.value as Array<Record<string, unknown>>)
      : [];
  const rawPcbs =
    pcbsRes.status === 'fulfilled' && Array.isArray(pcbsRes.value)
      ? (pcbsRes.value as Array<Record<string, unknown>>)
      : [];
  const rawComps =
    compsRes.status === 'fulfilled' && Array.isArray(compsRes.value)
      ? (compsRes.value as Array<Record<string, unknown>>)
      : [];
  const rawWires =
    wiresRes.status === 'fulfilled' && Array.isArray(wiresRes.value) ? wiresRes.value : [];
  const rawTexts =
    textsRes.status === 'fulfilled' && Array.isArray(textsRes.value) ? textsRes.value : [];

  const currentPageUuid = str(curPage?.uuid);

  const pageCounts = { parts: 0, dnp_parts: 0, netflags: 0, netports: 0, sheets: 0 };
  for (const c of rawComps) {
    const t = str(c.componentType);
    if (t === 'part') {
      pageCounts.parts++;
      const other =
        c.otherProperty && typeof c.otherProperty === 'object'
          ? (c.otherProperty as Record<string, unknown>)
          : {};
      const pop = resolvePopulateFlags(
        c.addIntoBom ?? other['Add into BOM'],
        c.addIntoPcb ?? other['Convert to PCB'],
        str(other['Value']),
        str(c.manufacturerId) || str(c.name),
      );
      if (pop.dnp) pageCounts.dnp_parts++;
    } else if (t === 'netflag') pageCounts.netflags++;
    else if (t === 'netport') pageCounts.netports++;
    else if (t === 'sheet') pageCounts.sheets++;
  }

  let netlistSummary: {
    total_components: number;
    dnp_components: number;
    total_nets: number;
    named_nets: number;
  } | null = null;
  try {
    const nl = await getParsedNetlist(bridge);
    let namedNets = 0;
    for (const netName of nl.nets.keys()) {
      if (!netName.startsWith('$')) namedNets++;
    }
    netlistSummary = {
      total_components: nl.components.length,
      dnp_components: nl.components.filter((c) => c.dnp).length,
      total_nets: nl.nets.size,
      named_nets: namedNets,
    };
  } catch {
    /* ignore if not in schematic */
  }

  return {
    ok: true,
    project: proj
      ? {
          uuid: str(proj.uuid),
          name: str(proj.friendlyName) || str(proj.name),
          description: str(proj.description) || undefined,
        }
      : null,
    current_document: doc
      ? {
          documentType: doc.documentType,
          uuid: str(doc.uuid),
          tabId: str(doc.tabId),
        }
      : null,
    current_schematic_page: curPage
      ? {
          uuid: currentPageUuid,
          name: str(curPage.name),
          parentSchematicName: str(curPage.parentSchematicName),
          parentSchematicUuid: str(curPage.parentSchematicUuid),
        }
      : null,
    schematic_pages: rawPages.map((p) => ({
      uuid: str(p.uuid),
      name: str(p.name),
      schematic: str(p.parentSchematicName),
      isCurrent: str(p.uuid) === currentPageUuid,
    })),
    pcbs: rawPcbs.map((b) => ({
      uuid: str(b.uuid),
      name: str(b.name),
      board: str(b.parentBoardName),
    })),
    current_page_counts: {
      ...pageCounts,
      wires: rawWires.length,
      texts: rawTexts.length,
    },
    project_netlist_summary: netlistSummary,
    tip: '如需跨页查询任意原理图页的器件或网络连接，请直接调用 eda_netlist_query（无需手动切页）。',
  };
}

export class CanvasLockCancelledError extends Error {
  readonly code = 'CANVAS_LOCK_CANCELLED';
  constructor(message = 'Client disconnected before acquiring canvas lock') {
    super(message);
    this.name = 'CanvasLockCancelledError';
  }
}

export class CanvasLockBusyError extends Error {
  readonly code = 'CANVAS_BUSY';
  readonly holderOperation: string;
  readonly heldForMs: number;
  readonly waitedMs: number;
  readonly queueDepth: number;
  constructor(info: {
    holderOperation: string;
    heldForMs: number;
    waitedMs: number;
    queueDepth: number;
    requestedOperation?: string;
  }) {
    const reqPart = info.requestedOperation ? `（等待操作：${info.requestedOperation}）` : '';
    super(
      `[CANVAS_BUSY] EasyEDA 画布事务锁正被「${info.holderOperation}」占用（已耗时 ${Math.round(info.heldForMs)} ms，队列 ${info.queueDepth}），等待 ${Math.round(info.waitedMs)} ms 超时且未触碰画布${reqPart}；请稍后重试，勿误判为写失败。`,
    );
    this.name = 'CanvasLockBusyError';
    this.holderOperation = info.holderOperation;
    this.heldForMs = info.heldForMs;
    this.waitedMs = info.waitedMs;
    this.queueDepth = info.queueDepth;
  }
}

export interface CanvasMutexOptions {
  isCancelled?: () => boolean;
  /** Short human-readable label for diagnostics when another caller hits CANVAS_BUSY. */
  operation?: string;
  /** Optional wait cap before acquiring the mutex; rejects with `CanvasLockBusyError` (`CANVAS_BUSY`, never mutates canvas). */
  acquireTimeoutMs?: number;
}

export interface CanvasMutexSnapshot {
  busy: boolean;
  holderOperation: string | null;
  heldForMs: number;
  queueDepth: number;
}

export type CanvasMutexFn = (<T>(fn: () => Promise<T>, opts?: CanvasMutexOptions) => Promise<T>) & {
  getStatus: () => CanvasMutexSnapshot;
};

/**
 * Lightweight FIFO async mutex for serializing EasyEDA Pro active-tab operations.
 * EasyEDA Pro has a single global active document tab across all RPC calls; wrapping each
 * atomic tool call (ensureTargetSchematicPage + read/write) in this mutex guarantees multiple
 * concurrent script subsessions on different pages NEVER race or draw onto each other's sheet!
 *
 * Enhancements:
 * - Tracks live holder operation & elapsed hold duration (`getStatus()`).
 * - Supports `opts.acquireTimeoutMs` to fail fast with structured `CanvasLockBusyError` (`CANVAS_BUSY`)
 *   BEFORE invoking `fn()`, making busy-lock contention strictly distinguishable from in-flight
 *   `WRITE_UNCONFIRMED` timeouts.
 * - Skips cancelled/timed-out queued callbacks immediately so stale callers never occupy the lock.
 */
export function createCanvasMutex(): CanvasMutexFn {
  let tail: Promise<unknown> = Promise.resolve();
  let holderOperation: string | null = null;
  let holderStartedAt = 0;
  let queuedCount = 0;

  const mutex = (<T>(fn: () => Promise<T>, opts?: CanvasMutexOptions): Promise<T> => {
    const reqOp = opts?.operation?.trim() || 'eda_canvas_op';
    const enqueuedAt = Date.now();
    queuedCount++;
    let waitTimedOut = false;
    let acquireTimer: ReturnType<typeof setTimeout> | null = null;

    const resultPromise = new Promise<T>((resolve, reject) => {
      const clearTimer = () => {
        if (acquireTimer) {
          clearTimeout(acquireTimer);
          acquireTimer = null;
        }
      };

      if (
        typeof opts?.acquireTimeoutMs === 'number' &&
        Number.isFinite(opts.acquireTimeoutMs) &&
        opts.acquireTimeoutMs > 0
      ) {
        acquireTimer = setTimeout(() => {
          waitTimedOut = true;
          clearTimer();
          reject(
            new CanvasLockBusyError({
              holderOperation: holderOperation ?? 'unknown_canvas_op',
              heldForMs: holderStartedAt > 0 ? Date.now() - holderStartedAt : 0,
              waitedMs: Date.now() - enqueuedAt,
              queueDepth: Math.max(0, queuedCount - 1),
              requestedOperation: reqOp,
            }),
          );
        }, opts.acquireTimeoutMs);
      }

      const runNext = async () => {
        queuedCount = Math.max(0, queuedCount - 1);
        clearTimer();
        if (waitTimedOut) return;
        if (opts?.isCancelled?.()) {
          reject(new CanvasLockCancelledError());
          return;
        }
        holderOperation = reqOp;
        holderStartedAt = Date.now();
        try {
          const value = await fn();
          resolve(value);
        } catch (err) {
          reject(err);
        } finally {
          holderOperation = null;
          holderStartedAt = 0;
        }
      };

      tail = tail.then(runNext, runNext);
    });

    return resultPromise;
  }) as CanvasMutexFn;

  mutex.getStatus = (): CanvasMutexSnapshot => ({
    busy: holderOperation !== null,
    holderOperation,
    heldForMs: holderStartedAt > 0 ? Date.now() - holderStartedAt : 0,
    queueDepth: queuedCount,
  });

  return mutex;
}
