import type { PcbBoardIdentity, PcbGateScheduler, PcbGateSchedulerRegistry } from '../../scheduler/pcbGateScheduler.js';
import { assemblyZone } from '../assembly.js';
import type { GuideV2 } from '../congestionRescue.js';
import type { runAgent } from '../layoutAgent.js';
import type { ModuleWorkOrder } from '../macroWorkOrder.js';
import type { MicroAlternateCandidate, MicroCanonicalSample, MicroJudgeMode, MicroJudgeReport, MicroPlacementMetadata, MicroTierRequest } from '../microLayoutPlacer.js';
import type { ApprovedCopperStroke, ApprovedVia } from '../pcbCanvasTx.js';
import type { comparePeripherals, Proposal } from '../peripheralPlan.js';
import type { PassiveArrayTicketMeta } from '../peripheralPolicy.js';
import type { FloorplanAnchorHint, ModuleAnchorSummary, VirtualAnchorMoveSpec } from '../peripheralScope.js';
import { type Edit, editRefs, type SnapCollisionDiagnosis } from '../placementEdit.js';
import type { PriorityAdvice } from '../placementPriority.js';
import { anchorExit, measure } from '../placementQuality.js';
import { canTurn, canTurnCap, pose } from '../pose.js';
import { routeGuides } from '../routeGuides.js';
import type { RouteHint3DInput } from '../rustCoreBridge.js';
import { bomLabel, clear, EDGE, expand, GAP, type Pin, type Scene } from '../scene.js';

export interface Cli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}
export type Lock = <T>(fn: () => Promise<T>) => Promise<T>;
type Prepared=ReturnType<typeof comparePeripherals>;
export type History={edit:Edit;plan:Proposal;adopted?:true}[];
export const historyLocks=(history:History)=>[...new Set(history.flatMap(({edit})=>editRefs(edit)))];
type CopperSnapshot = {
  choice: 'best' | 'translation' | 'before';
  planJson: string;
  strokes: ApprovedCopperStroke[];
  vias: ApprovedVia[];
  proposedSegments: number;
  copperDigest: string;
};
export type LayoutMode = 'relaxed' | 'compact';
export type MicroConfig = {
  enabled?: boolean;
  tier?: MicroTierRequest;
  judgeMode?: MicroJudgeMode;
};
export interface PcbLayoutTicketGateContext {
  partitionKey: string;
  identity?: PcbBoardIdentity;
  boardRevision?: string;
  moduleId?: string;
  dispatchEpoch?: number;
  workOrderHash?: string;
}

export interface PcbLayoutTicketGateInfo {
  ticket: string;
  ticketKind: 'peripheral' | 'passive_array';
  session: string;
  target: Scene['target'];
  stamp: string;
  workOrder?: ModuleWorkOrder;
  gateContext: PcbLayoutTicketGateContext;
}

export interface PcbLayoutPreApplyResult {
  ok: boolean;
  code?: string;
  error?: string;
}

export interface PcbLayoutGateOptions {
  /** Optional registry to automatically resolve board schedulers for pre-apply & preview checks. */
  gateRegistry?: PcbGateSchedulerRegistry;
  /** Optional custom scheduler resolver. */
  getScheduler?: (identity: PcbBoardIdentity, partitionKey?: string) => PcbGateScheduler | undefined;
  /** V2-P0-04: Pre-apply gate verification hook executed INSIDE canvas lock right before apply/applyCombined. */
  preApplyGateCheck?: (
    ticketInfo: PcbLayoutTicketGateInfo,
    liveScene: Scene,
    confirmMeta?: { boardRevision?: string },
  ) => PcbLayoutPreApplyResult | Promise<PcbLayoutPreApplyResult>;
}

export type Ticket = { session: string; target: Scene['target']; selected: string[]; stamp: string; expires: number; plan: Proposal; translation?: Proposal;
  ticketKind?: 'peripheral' | 'passive_array';
  workOrder?: ModuleWorkOrder;
  arrayMeta?: PassiveArrayTicketMeta;
  arrayScene?: Scene;
  virtualAnchorMove?: VirtualAnchorMoveSpec;
  moduleAnchors?: ModuleAnchorSummary[];
  selectedAnchorRef?: string;
  floorplanAnchors?: ReadonlyArray<FloorplanAnchorHint>;
  gateContext?: PcbLayoutTicketGateContext;
  layoutMode?: LayoutMode;
  microConfig?: MicroConfig;
  microMetrics?: MicroPlacementMetadata;
  microSample?: MicroCanonicalSample;
  microSampleConstraintsSig?: string;
  microJudge?: MicroJudgeReport;
  microAlternates?: MicroAlternateCandidate[];
  routeHints?: RouteHint3DInput[];
  guideRevision?: number;
  guidesV2?: GuideV2[];
  guideRulesHash?: string;
  advice?:PriorityAdvice; before?:Proposal; copper?: CopperSnapshot;
  discovery?: {scene: Scene; toggled: string[]; allowed: Set<string>; groupChanges:Map<string,string[]>; previous?:Proposal;
    root:Prepared;history:History;fromBefore:boolean} };

export class SnapCollisionError extends Error {
  readonly collision = true;
  readonly diagnosis: SnapCollisionDiagnosis | null;
  constructor(message: string, diagnosis: SnapCollisionDiagnosis | null) {
    super(message);
    this.name = 'SnapCollisionError';
    this.diagnosis = diagnosis;
  }
}

export function flattenProposedCopper(
  segments: ReadonlyArray<{
    layer: 'top' | 'bottom';
    net: string;
    widthMm: number;
    status: 'proposed' | 'preserved' | 'unsupported';
    points: ReadonlyArray<{ xNm: number; yNm: number }>;
  }>,
): ApprovedCopperStroke[] {
  const out: ApprovedCopperStroke[] = [];
  for (const seg of segments) {
    if (seg.status !== 'proposed' || seg.points.length < 2) continue;
    const layer: 1 | 2 = seg.layer === 'bottom' ? 2 : 1;
    const widthNm = Math.round(seg.widthMm * 1e6);
    for (let i = 1; i < seg.points.length; i++) {
      const a = seg.points[i - 1];
      const b = seg.points[i];
      if (a.xNm === b.xNm && a.yNm === b.yNm) continue;
      out.push({ net: seg.net, layer, widthNm, a: { xNm: a.xNm, yNm: a.yNm }, b: { xNm: b.xNm, yNm: b.yNm } });
    }
  }
  return out;
}
export const scripts = new URL('../../../dist/pcb/', import.meta.url);
export const lifetime = 30*60_000;
// Coalesce renewals within one minute. Expired tickets are removed before
// dispatch; no timer, hover or status poll is allowed to keep a ticket alive.
export const renew=(expires:number)=>expires-Date.now()<=lifetime-60_000?Date.now()+lifetime:expires;
export type TrialStatus={state:'running'}|{state:'done';report:Awaited<ReturnType<typeof runAgent>>}|{state:'failed';error:string};

// A structured local drawing, not injected HTML. No full netlist, source text,
// movement vectors or executable command is exposed to the browser.
export function drawing(scene: Scene, plan: Proposal,
    guides?: Pick<ReturnType<typeof comparePeripherals>,'channels'|'unresolved'|'priorities'|'feeds'>) {
  const anchor = scene.parts.find(p => p.id === plan.anchor)!;
  let crop = anchor.bounds;
  const moves = plan.moves.map(m => {
    const source = scene.parts.find(p => p.id === m.id)!, c = pose(source, m);
    const pin = c.pins.find(p => p.net === m.net && p.number === m.pin) ?? c.pins[0];
    const t = anchor.pins.find(p => p.net === m.net && p.number === m.target) ?? pin ?? { xNm: anchor.xNm, yNm: anchor.yNm };
    const bounds = c.bounds;
    crop = { minXNm: Math.min(crop.minXNm, bounds.minXNm), minYNm: Math.min(crop.minYNm, bounds.minYNm),
      maxXNm: Math.max(crop.maxXNm, bounds.maxXNm), maxYNm: Math.max(crop.maxYNm, bounds.maxYNm) };
    const x = pin ? pin.xNm : c.xNm, y = pin ? pin.yNm : c.yNm;
    return { ref: c.ref, ...bomLabel(c), net: m.net, pin: m.pin, target: m.target, bounds,
      ...(m.turn ? { from: source.rotation, to: c.rotation } : {}),
      frame: c.frame, pads: c.pins.map(p => p.bounds),padNets:c.pins.map(p=>p.net),
      rotatable:canTurn(source)||canTurnCap(source),rotation:c.rotation,
      x, y, tx: t.xNm, ty: t.yNm, mm: Math.hypot(x - t.xNm, y - t.yNm) / 1e6 };
  });
  // Keep the review in pin order instead of random primitive UUID order.
  moves.sort((a,b)=>a.target.localeCompare(b.target,'en',{numeric:true}) || a.ref.localeCompare(b.ref,'en',{numeric:true}));
  const assembly=scene.assembly?.map(rule=>{
    const c=scene.parts.find(p=>p.ref===rule.ref)!;
    const move=plan.moves.find(m=>m.id===c.id);
    const zone=assemblyZone(scene,move?pose(c,move):c)!;
    if(!move && c!==anchor) return {ref:zone.ref,edges:zone.edges,bounds:undefined};
    const b=zone.bounds;
    crop={minXNm:Math.min(crop.minXNm,b.minXNm),maxXNm:Math.max(crop.maxXNm,b.maxXNm),
      minYNm:Math.min(crop.minYNm,b.minYNm),maxYNm:Math.max(crop.maxYNm,b.maxYNm)};
    return zone;
  });
  const allMovesAnchorDirect = plan.moves.every(
    (m) => m.id !== anchor.id && anchor.pins.some((p) => p.net === m.net && p.number === m.target),
  );
  const routes = allMovesAnchorDirect ? routeGuides(scene, plan, guides) : [];
  for(const route of routes) for(const {xNm,yNm} of route.points) {
    crop={minXNm:Math.min(crop.minXNm,xNm),maxXNm:Math.max(crop.maxXNm,xNm),
      minYNm:Math.min(crop.minYNm,yNm),maxYNm:Math.max(crop.maxYNm,yNm)};
  }
  crop = expand(crop, Math.max(crop.maxXNm - crop.minXNm, crop.maxYNm - crop.minYNm) * 0.09);
  const obstacles = [...scene.parts.filter(c => c !== anchor && !plan.moves.some(m => m.id === c.id)), ...scene.obstacles]
    .map(p => p.bounds).filter(b => !clear(crop, b, 0));
  const blocked=new Set<string>(),exits=new Set<Pin>();
  const score = allMovesAnchorDirect
    ? measure(scene, plan, blocked, exits)
    : {
        count: plan.moves.length,
        maxNm: 0,
        totalNm: 0,
        blocked: 0,
        escapeBlocked: 0,
        crossings: 0,
        bankCostNm: 0,
        mstNm: 0,
        mixedAxes: 0,
        turns: plan.moves.filter((m) => m.turn).length,
      };
  const affected=[...exits].map(p=>{
    const {x,y,depth}=anchorExit(p,anchor.bounds);
    return {pin:p.number,net:p.net,x:p.xNm,y:p.yNm,tx:p.xNm+x*(depth+1_500_000),ty:p.yNm+y*(depth+1_500_000)};
  });
  return { crop, routes, board: scene.board, obstacles, silkDeferred: Array.isArray(scene.silk),
    ...(assembly?.length?{assembly}:{}),
    access:{affected,crossings:score.crossings,blocked:plan.moves.filter(m=>blocked.has(m.id)).map(m=>m.ref)},
    ...(guides?.channels.length ? {channels:guides.channels} : {}),
    ...(guides?.unresolved.length ? {unresolved:guides.unresolved} : {}),
    ...(guides?.priorities?.length ? {priorities:guides.priorities} : {}),
    ...(guides?.feeds?.length ? {feeds:guides.feeds} : {}),
    anchor: { ref: anchor.ref, name: anchor.name, ...bomLabel(anchor), bounds: anchor.bounds, frame: anchor.frame,
    pads: anchor.pins.map(p => p.bounds) }, moves, skipped: plan.skipped, gap: GAP / 1e6, edge: EDGE / 1e6 };
}
