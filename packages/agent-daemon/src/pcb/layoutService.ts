import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { canTurn, canTurnCap, pose } from './pose.js';
import { projectBriefForAnchor, resolveVerifiedDecouplingForScene } from './briefStore.js';
import { resolveAssemblyForScene } from './localStageService.js';
import { localImage } from './piLayoutAgent.js';
import { assemblyZone, rotateEdges } from './assembly.js';
import {
  applySandboxEdit,
  auditPlanClearance,
  diagnoseSnapCollision,
  editRefs,
  inspectEdit,
  readEdit,
  snapEdit,
  type Edit,
  type PlanClearanceConflict,
  type SnapCollisionDiagnosis,
} from './placementEdit.js';
import { placementPolicy } from './peripheralPolicy.js';
import { anchorExit, measure } from './placementQuality.js';
import { routeGuides } from './routeGuides.js';
import {
  flattenApprovedVias,
  flattenProposedCopper3D,
  previewCopperMaterialized,
  type PreviewCopper3DOptions,
} from './copperPreview3D.js';
import type { RouteHint3DInput } from './rustCoreBridge.js';
import type { CopperEvidence } from './pcbCopperCapture.js';
import type { ApprovedCopperStroke, ApprovedVia } from './pcbCanvasTx.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CliSessionInfo } from '../bridge/cliTransport.js';
import { comparePeripherals, planPeripherals, preparePeripherals, type Proposal } from './peripheralPlan.js';
import { analyzeAnchorSubcircuitGnn } from './gnnSubcircuit.js';
import { buildRelaxedProposal } from './relaxedPlan.js';
import { askAdvisor, withPinNames, type PriorityAdvice, type PriorityAdvisor } from './placementPriority.js';
import type { SchematicSnapshot } from './schematicMap.js';
import { compareTrial, localEvidence, runAgent, type LayoutAgent } from './layoutAgent.js';
import { bomLabel, clear, expand, EDGE, GAP, GRID, requireState, type Pin, type Scene } from './scene.js';

interface Cli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}
type Lock = <T>(fn: () => Promise<T>) => Promise<T>;
type Prepared=ReturnType<typeof comparePeripherals>;
type History={edit:Edit;plan:Proposal;adopted?:true}[];
const historyLocks=(history:History)=>[...new Set(history.flatMap(({edit})=>editRefs(edit)))];
type CopperSnapshot = {
  choice: 'best' | 'translation' | 'before';
  planJson: string;
  strokes: ApprovedCopperStroke[];
  vias: ApprovedVia[];
  proposedSegments: number;
  copperDigest: string;
};
type LayoutMode = 'relaxed' | 'compact';
type Ticket = { session: string; target: Scene['target']; selected: string[]; stamp: string; expires: number; plan: Proposal; translation?: Proposal;
  layoutMode?: LayoutMode;
  routeHints?: RouteHint3DInput[];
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
const scripts = new URL('../../dist/pcb/', import.meta.url);
const lifetime = 30*60_000;
// Coalesce renewals within one minute. Expired tickets are removed before
// dispatch; no timer, hover or status poll is allowed to keep a ticket alive.
const renew=(expires:number)=>expires-Date.now()<=lifetime-60_000?Date.now()+lifetime:expires;
type TrialStatus={state:'running'}|{state:'done';report:Awaited<ReturnType<typeof runAgent>>}|{state:'failed';error:string};

// A structured local drawing, not injected HTML. No full netlist, source text,
// movement vectors or executable command is exposed to the browser.
export function drawing(scene: Scene, plan: Proposal,
    guides?: Pick<ReturnType<typeof comparePeripherals>,'channels'|'unresolved'|'priorities'|'feeds'>) {
  const anchor = scene.parts.find(p => p.id === plan.anchor)!;
  let crop = anchor.bounds;
  const moves = plan.moves.map(m => {
    const source = scene.parts.find(p => p.id === m.id)!, c = pose(source, m);
    const pin = c.pins.find(p => p.net === m.net && p.number === m.pin)!;
    const t = anchor.pins.find(p => p.net === m.net && p.number === m.target)!;
    const bounds = c.bounds;
    crop = { minXNm: Math.min(crop.minXNm, bounds.minXNm), minYNm: Math.min(crop.minYNm, bounds.minYNm),
      maxXNm: Math.max(crop.maxXNm, bounds.maxXNm), maxYNm: Math.max(crop.maxYNm, bounds.maxYNm) };
    const x = pin.xNm, y = pin.yNm;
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
  const routes=routeGuides(scene,plan,guides);
  for(const route of routes) for(const {xNm,yNm} of route.points) {
    crop={minXNm:Math.min(crop.minXNm,xNm),maxXNm:Math.max(crop.maxXNm,xNm),
      minYNm:Math.min(crop.minYNm,yNm),maxYNm:Math.max(crop.maxYNm,yNm)};
  }
  crop = expand(crop, Math.max(crop.maxXNm - crop.minXNm, crop.maxYNm - crop.minYNm) * 0.09);
  const obstacles = [...scene.parts.filter(c => c !== anchor && !plan.moves.some(m => m.id === c.id)), ...scene.obstacles]
    .map(p => p.bounds).filter(b => !clear(crop, b, 0));
  const blocked=new Set<string>(),exits=new Set<Pin>();
  const score=measure(scene,plan,blocked,exits);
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

export async function listPcbGuiSessions(cli: Cli): Promise<Array<{ id: string; title: string }>> {
  const list = (await cli.callCliCommand('session.list', {}, 6000)) as CliSessionInfo[];
  return list
    .filter((s) => s.status === 'alive' && s.headless === false && s.sessionId)
    .map((s) => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
}

/**
 * Read-only PCB scene capture used by Stage 1 handoff & overview tools.
 * Shares the exact same `capture.iife.js` script and canvas lock boundary.
 */
export async function capturePcbSceneReadOnly(
  cli: Cli,
  lock: Lock,
  preferredSession?: string,
): Promise<{ session: string; title: string; scene: Scene; stamp: string }> {
  const alive = await listPcbGuiSessions(cli);
  requireState(alive.length > 0, '未找到运行中的嘉立创专业版窗口');
  const picked = preferredSession
    ? alive.find((s) => s.id === preferredSession)
    : alive.length === 1
      ? alive[0]
      : undefined;
  requireState(
    picked,
    preferredSession
      ? '指定的嘉立创窗口已关闭或不存在'
      : `检测到 ${alive.length} 个嘉立创窗口，请先传入 session 参数指定目标窗口`,
  );
  const script = await readFile(new URL('capture.iife.js', scripts), 'utf8');
  const code = script + `\nreturn await piLayout.capture(eda, __CLI__.args);`;
  const data = (await lock(() =>
    cli.callCliCommand('invoke', { session: picked.id, code, timeout: 20000 }, 20000),
  )) as { scene: Scene; stamp: string };
  requireState(data?.scene?.target?.tab && /^[0-9a-f]{64}$/.test(data.stamp), '画布快照不完整');
  return { session: picked.id, title: picked.title, scene: data.scene, stamp: data.stamp };
}

export function createPcbLayout(
  cli: Cli,
  lock: Lock,
  advisor?: PriorityAdvisor,
  schematic?: SchematicSnapshot,
  agent?: LayoutAgent,
  resolveBrief?: (scene: Scene) => PcbBrief | null | undefined,
  resolveConstraints?: (scene: Scene) => PcbConstraints | null | undefined,
) {
  const pending = new Map<string, Ticket & {restore?:Ticket}>();
  const inFlightConfirms = new Set<string>();
  const previews = new Map<string, symbol>();
  const jobs=new Map<string,AbortController>();
  const trials=new Map<string,{id:string;status:TrialStatus}>();
  function retire(id:string) {
    pending.delete(id);
    inFlightConfirms.delete(id);
    trials.delete(id);
    jobs.get(id)?.abort();
  }
  async function sessions() {
    const list = await cli.callCliCommand('session.list', {}, 6000) as CliSessionInfo[];
    return list.filter(s => s.status === 'alive' && s.headless === false && s.sessionId)
      .map(s => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
  }
  async function invoke(session: string, method: 'capture' | 'apply' | 'applyCombined' | 'copper', args?: object) {
    const script = await readFile(new URL(method + '.iife.js', scripts), 'utf8');
    const code = script + `\nreturn await piLayout.${method}(eda, __CLI__.args);`;
    const alive = await sessions();
    requireState(alive.some(s => s.id === session), '原窗口已关闭，未切换到其他窗口');
    // The generic evalScript can retry on another window. A placement must never do that.
    const timeout = method === 'apply' || method === 'applyCombined' ? 45000 : 20000;
    return cli.callCliCommand('invoke', { session, code, timeout, ...(args ? { args } : {}) }, timeout);
  }
  async function snap(
    session: string,
    expected?: Scene['target'] | { launchTab: string },
    ignoreSelection = false,
  ) {
    const arg = ignoreSelection
      ? {
          target: expected && !('launchTab' in expected) ? expected : undefined,
          ignoreSelection: true,
        }
      : expected;
    const data = await invoke(session, 'capture', arg) as { scene: Scene; stamp: string };
    requireState(data?.scene?.target?.tab && /^[0-9a-f]{64}$/.test(data.stamp), '画布快照不完整');
    return data;
  }
  // Ownership decisions operate only on the snapshot behind a live ticket.
  // Committed activity renews the editing session, never the canvas baseline.
  // A new selection starts fresh history. Keep only the preceding placement
  // as an incremental seed. The browser never supplies final poses.
  async function issue(
    session: string,
    scene: Scene,
    stamp: string,
    compare: boolean,
    toggled?: string[],
    deadline?: number,
    previous?: Proposal,
    requestedMode: LayoutMode = 'compact',
  ) {
    const generation=previews.get(session);
    const expires = deadline===undefined?Date.now()+lifetime:renew(deadline);
    const batch=compare ? preparePeripherals(scene,toggled,previous) : undefined;
    const advice=advisor && batch && (batch.request.groups.length || batch.request.ports.length)
      ? await askAdvisor(advisor,withPinNames(batch.request,scene,schematic)) : undefined;
    requireState(previews.get(session)===generation && expires>Date.now(),'预览已过期或已有更新的请求');
    let pair=batch?.finish(advice);
    const brief = resolveBrief?.(scene) ?? null;
    const constraints = resolveConstraints?.(scene) ?? null;
    let effectiveMode: LayoutMode = 'compact';
    let relaxedMetrics: { crossings: number; blockedExits: number; crowdedPairs: number; totalWireMm: number; durationMs: number } | undefined;
    let plan = pair?.best ?? planPeripherals(scene);
    if (compare && requestedMode === 'relaxed' && pair) {
      const anchorBody = scene.parts.find((p) => p.id === pair!.best.anchor) ?? scene.parts[0];
      const gnnPrior = anchorBody
        ? await analyzeAnchorSubcircuitGnn(scene, anchorBody.ref, { topK: 0 }).catch(() => null)
        : null;
      const relaxed = await buildRelaxedProposal(
        scene,
        toggled,
        constraints,
        {
          best: pair.best,
          channels: pair.channels,
        },
        gnnPrior,
      );
      requireState(previews.get(session) === generation && expires > Date.now(), '预览已过期或已有更新的请求');
      if (relaxed && relaxed.plan.moves.length >= Math.max(1, Math.floor(pair.best.moves.length * 0.8))) {
        plan = relaxed.plan;
        effectiveMode = 'relaxed';
        relaxedMetrics = relaxed.metrics;
        // Cache the same verified poses and guides for review, copper, edits
        // and undo. The compact solver's relief belongs to its own baseline.
        const guides = inspectEdit(scene, plan, pair.priorities, pair.feeds);
        pair = { ...pair, ...guides, best: plan, relief: undefined };
      }
    }
    const review = drawing(scene, plan, pair);
    const translation = pair && pair.best !== pair.base ? pair.base : undefined;
    const before=pair?.relief?.before;
    const scope = pair?.scope;
    const groupChanges=new Map<string,string[]>();
    if (scope) {
      const included=new Set(scope.links.filter(l=>l.active).map(l=>l.ref));
      for (const {refs} of scope.groups) {
        const missing=refs.filter(r=>!included.has(r));
        for (const ref of refs) groupChanges.set(ref,missing.length?missing:refs.slice());
      }
    }
    const discovery = pair && scope && toggled ? {scene,toggled,allowed:new Set(scope.links.map(l=>l.ref)),groupChanges,previous,
      root:pair,history:[],fromBefore:false} : undefined;
    const id = plan.moves.length || discovery?.allowed.size ? randomUUID() : null;
    if (id) pending.set(id, {session,target:scene.target,selected:scene.selected.slice(),stamp,expires,plan,translation,layoutMode:effectiveMode,discovery,advice,before});
    const anchorBody = scene.parts.find((p) => p.ref === review.anchor.ref);
    const briefProjected = brief
      ? projectBriefForAnchor(brief, review.anchor.ref, review.moves.map((m) => m.ref), anchorBody?.pins)
      : null;
    const relevantRefs = new Set([
      review.anchor.ref.toUpperCase(),
      ...review.moves.map((m) => m.ref.toUpperCase()),
    ]);
    const persistedConstraints = constraints
      ? {
          lockedRefs: constraints.locked_refs.filter((l) => relevantRefs.has(l.ref.toUpperCase())),
          protectedExits: constraints.protected_exits.filter(
            (e) => relevantRefs.has(e.ref.toUpperCase()),
          ),
          priorityTargets: constraints.priority_targets.filter(
            (p) => relevantRefs.has(p.ref.toUpperCase()) || p.target_ic.toUpperCase() === review.anchor.ref.toUpperCase(),
          ),
        }
      : null;
    const hasPersisted =
      persistedConstraints &&
      (persistedConstraints.lockedRefs.length > 0 ||
        persistedConstraints.protectedExits.length > 0 ||
        persistedConstraints.priorityTargets.length > 0);
    return {review, ...(scope ? {scope,editDepth:0} : {}), ...(translation ? {translation:drawing(scene,translation)} : {}),
      ...(pair?.relief && before ? {relief:{...pair.relief,before:drawing(scene,before,pair)}} : {}),
      ...(briefProjected?.evidence.length ? {briefEvidence:briefProjected.evidence} : {}),
      ...(hasPersisted ? {persistedConstraints} : {}),
      ...(compare ? { layoutMode: effectiveMode } : {}),
      ...(relaxedMetrics ? { relaxedMetrics } : {}),
      ticket:id,expires,pcb:scene.target.pcb.slice(-8)};
  }
  const handler = async (body: Record<string, unknown>) => {
    const { action, session, ticket, tab } = body;
    function keys(...allowed: string[]) {
      requireState(Object.keys(body).every(k => k === 'action' || allowed.includes(k)), '不接受额外参数或外部位移');
    }
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    if (action === 'sessions') { keys(); return { sessions: await sessions() }; }
    if (action === 'preview') {
      keys('session','tab','compare','discover','layoutMode');
      requireState(body.discover === undefined || (body.discover === true && body.compare === true), '连接遍历请求无效');
      requireState(body.compare === undefined || body.compare === true, '方案请求无效');
      requireState(
        body.layoutMode === undefined || body.layoutMode === 'relaxed' || body.layoutMode === 'compact',
        '布局风格参数无效',
      );
      requireState(typeof session === 'string' && session && (tab === undefined || typeof tab === 'string'), '请选择嘉立创窗口');
      const reqMode: LayoutMode = body.layoutMode === 'relaxed' ? 'relaxed' : 'compact';
      // Revoke synchronously, even while queued behind another canvas operation.
      for (const [id, t] of pending) if (t.session === session) retire(id);
      const generation = Symbol();
      previews.set(session, generation);
      const checkLatest = () => requireState(previews.get(session) === generation, '已有更新的预览请求');
      try {
        const { scene, stamp } = await lock(() => {
          checkLatest();
          return snap(session, tab === undefined ? undefined : { launchTab: tab });
        });
        checkLatest();
        requireState(tab === undefined || tab === scene.target.tab, '触发预览的 PCB 已切换');
        const brief = resolveBrief?.(scene) ?? null;
        const constraints = resolveConstraints?.(scene) ?? null;
        const decoupling = resolveVerifiedDecouplingForScene(scene, brief);
        const assembly = resolveAssemblyForScene(scene, constraints);
        const enrichedScene: Scene = {
          ...scene,
          ...(decoupling.length ? { decoupling } : {}),
          ...(assembly.length ? { assembly } : {}),
        };
        return await issue(session,enrichedScene,stamp,body.compare === true,body.discover ? [] : undefined,undefined,undefined,reqMode);
      } finally {
        if (previews.get(session) === generation) previews.delete(session);
      }
    }
    if (action === 'setLayoutMode') {
      keys('ticket', 'layoutMode');
      requireState(typeof ticket === 'string', '请选择当前预览');
      requireState(body.layoutMode === 'relaxed' || body.layoutMode === 'compact', '布局风格须为 relaxed 或 compact');
      const current = pending.get(ticket);
      const cache = current?.discovery;
      requireState(current && cache, '预览已过期或不支持切换布局风格，请重新读取');
      const generation = Symbol();
      previews.set(current.session, generation);
      retire(ticket);
      try {
        return await issue(
          current.session,
          cache.scene,
          current.stamp,
          true,
          cache.toggled,
          current.expires,
          undefined,
          body.layoutMode,
        );
      } finally {
        if (previews.get(current.session) === generation) previews.delete(current.session);
      }
    }
    if(action==='copper') {
      keys('ticket','choice');
      requireState(typeof ticket==='string','请选择当前预览');
      for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'补线预览已过期或需重新读取选区');
      const plan=body.choice==='best'?current.plan:body.choice==='translation'?current.translation:
        body.choice==='before' && !cache.history.length?current.before:undefined;
      requireState(plan?.moves.length,'没有对应的拟放方案');
      const valid=()=>requireState(pending.get(ticket)===current && Date.now()<current.expires,'预览已变化，补线结果失效');
      const evidence=await lock(async()=>{
        valid();
        return await invoke(current.session,'copper',{target:current.target,stamp:current.stamp,
          ids:[plan.anchor,...plan.moves.map(m=>m.id)]}) as CopperEvidence;
      });
      valid();
      requireState(evidence?.stamp===current.stamp,'画布或选区变化，补线预览已失效');
      const {scene,root,history}=cache;
      const guides=body.choice==='translation'?undefined:
        history.length?inspectEdit(scene,plan,root.priorities,root.feeds):root;
      const preview = await previewCopperMaterialized(
        scene,
        plan,
        drawing(scene, plan, guides),
        evidence,
        { hints: current.routeHints },
      );
      valid();
      const copperChoice = body.choice as 'best' | 'translation' | 'before';
      const strokes = flattenProposedCopper3D(preview.segments);
      const vias = flattenApprovedVias(preview.vias);
      const planJson = JSON.stringify(plan);
      const copperDigest = createHash('sha256')
        .update(JSON.stringify([current.stamp, copperChoice, planJson, strokes, ...(vias.length ? [vias] : [])]))
        .digest('hex');
      current.copper = {
        choice: copperChoice,
        planJson,
        strokes,
        vias,
        proposedSegments: preview.segments.filter((s) => s.status === 'proposed').length,
        copperDigest,
      };
      return { ...preview, copperDigest };
    }
    if(action==='agentStatus' || action==='agentStop') {
      keys('ticket','job');
      requireState(typeof ticket==='string','请选择当前预览');
      const trial=trials.get(ticket);
      requireState(trial && trial.id===body.job && pending.has(ticket),'试排已失效或已停止');
      if(action==='agentStatus') return trial.status;
      trials.delete(ticket);
      jobs.get(ticket)?.abort();
      jobs.delete(ticket);
      return {stopped:true};
    }
    if(action==='agent') {
      keys('ticket','prior','provider','modelId','locked','background');
      requireState(body.background===undefined || body.background===true,'试排方式无效');
      requireState(agent,'当前服务未配置 PCB Agent');
      const {provider,modelId}=body;
      requireState(typeof provider==='string' && !!provider && typeof modelId==='string' && !!modelId,'请配置 PCB 局部布局 (pcb_layout) 角色模型');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache?.root.scope,'预览已过期或不支持试排');
      const scope=cache.root.scope;
      requireState(body.prior===undefined || (body.prior==='before' && !cache.history.length && current.before),'无对应的让位前方案');
      const {scene,root,history,toggled}=cache;
      const plan=body.prior==='before'?current.before!:current.plan;
      const marked=body.locked===undefined?[]:body.locked;
      requireState(Array.isArray(marked) && marked.length<=plan.moves.length &&
        new Set(marked).size===marked.length && marked.every(ref=>plan.moves.some(m=>m.ref===ref)),
        '保护位号须为当前拟放器件且不能重复');
      requireState(plan.moves.length && history.length<64,'没有可试排的器件或调整次数已满');
      requireState(!jobs.has(ticket),'此预览正在试排');
      if(body.background) current.expires=renew(current.expires);
      const remaining=current.expires-Date.now();
      const abort=new AbortController();
      const timeout=setTimeout(()=>abort.abort(),Math.min(remaining,6*60_000));
      trials.delete(ticket);
      jobs.set(ticket,abort);
      const execute=async()=>{
        const locked=[...new Set([...historyLocks(history),...marked])];
        const inspect=(p:Proposal)=>drawing(scene,p,inspectEdit(scene,p,root.priorities,root.feeds));
        const baseline=history.length?inspect(plan):drawing(scene,plan,root);
        const input=localEvidence(scene,baseline,scope,locked,schematic,resolveBrief?.(scene),resolveConstraints?.(scene));
        const result=await runAgent(agent,{provider,modelId},input,baseline,
          edit=>inspect(snapEdit(scene,plan,toggled,edit)),abort.signal);
        requireState(pending.get(ticket)===current && Date.now()<current.expires && !abort.signal.aborted,'预览已更新，建议失效');
        return result;
      };
      const task=execute().finally(()=>{
        clearTimeout(timeout);
        if(jobs.get(ticket)===abort) jobs.delete(ticket);
      });
      if(!body.background) return task;
      const trial:{id:string;status:TrialStatus}={id:randomUUID(),status:{state:'running'}};
      trials.set(ticket,trial);
      void task.then(report=>{trial.status={state:'done',report};},error=>{
        trial.status={state:'failed',error:error instanceof Error?error.message:'试排失败，保留原案'};
      });
      return {job:trial.id,expires:current.expires};
    }
    if(action==='adjust') {
      keys('ticket','edit','stage','prior');
      requireState(typeof ticket==='string' && typeof body.stage==='boolean','请指定调整预览或暂存');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'预览已过期或不支持调整，请重新读取');
      const {scene,toggled,root}=cache;
      const edit=readEdit(body.edit);
      requireState(body.prior===undefined || (body.prior==='before' && !cache.history.length && !!current.before),'无对应的让位前方案');
      const fromBefore=cache.fromBefore || body.prior==='before';
      const history=cache.history.slice();
      if('ref' in edit || edit.kind==='batch') {
        requireState(history.length<64,'本次调整已达 64 步，请撤销或重置');
        const start=history.at(-1)?.plan ?? (fromBefore?current.before!:root.best);
        history.push({edit,plan:snapEdit(scene,start,toggled,edit)});
      } else {
        requireState(history.length,'没有可撤销的调整');
        history.length=edit.kind==='reset'?0:history.length-1;
      }
      const plan=history.at(-1)?.plan??root.best;
      const guides=history.length?inspectEdit(scene,plan,root.priorities,root.feeds):root;
      const review=drawing(scene,plan,guides);
      requireState(Date.now()<current.expires,'预览已过期，请重新读取');
      // A hover is never a new approval. Return only the tentative projection.
      if(!body.stage) return {ticket,trial:true,editDepth:cache.history.length,expires:current.expires,
        pcb:current.target.pcb.slice(-8),review:!history.length && fromBefore?drawing(scene,current.before!,root):review};
      current.expires=renew(current.expires);
      const id=randomUUID();
      const result={ticket:id,expires:current.expires,pcb:current.target.pcb.slice(-8),review,scope:root.scope,
        editDepth:history.length,historyLocks:historyLocks(history),...(!history.length && fromBefore?{restoredBefore:true}:{}),
        ...(current.translation?{translation:drawing(scene,current.translation)}:{}),
        ...(!history.length && root.relief?{relief:{...root.relief,before:drawing(scene,root.relief.before,root)}}:{})};
      retire(ticket);
      pending.set(id,{...current,restore:undefined,plan,discovery:{...cache,history,fromBefore:!!history.length && fromBefore}});
      return result;
    }
    if(action==='restoreClearance') {
      keys('ticket');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),prior=current?.restore,cache=prior?.discovery;
      requireState(current && prior && cache && !cache.history.length,'预览已过期或恢复点失效');
      prior.expires=renew(current.expires);
      const {scene,root}=cache;
      const id=randomUUID();
      const result={ticket:id,expires:prior.expires,pcb:prior.target.pcb.slice(-8),editDepth:0,
        review:drawing(scene,prior.plan,root),scope:root.scope,
        ...(prior.translation?{translation:drawing(scene,prior.translation)}:{}),
        ...(root.relief && prior.before?{relief:{...root.relief,before:drawing(scene,prior.before,root)}}:{})};
      retire(ticket);
      pending.set(id,prior);
      return result;
    }
    if(action==='clearance') {
      keys('ticket','ref','edges');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'预览已过期或不支持留空，请重新读取');
      requireState(!cache.history.length,'请先撤销或重置微调，再修改装配留空');
      const {ref}=body,{scene,toggled}=cache;
      const part=scene.parts.find(c=>c.ref===ref);
      const move=current.plan.moves.find(m=>m.ref===ref);
      requireState(part && (part.id===current.plan.anchor || move || scene.assembly?.some(r=>r.ref===ref)),
        '位号不在主件或本次拟放范围');
      const edges=rotateEdges(body.edges,-(part.rotation+(move?.turn??0)));
      const assembly=(scene.assembly??[]).filter(r=>r.ref!==ref);
      if(edges.some(Boolean)) assembly.push({ref:part.ref,edges});
      const generation=Symbol();
      previews.set(current.session,generation);
      retire(ticket);
      try {
        const next=await issue(current.session,{...scene,assembly},current.stamp,true,toggled,current.expires,
          part.id===current.plan.anchor?current.plan:undefined,current.layoutMode ?? 'compact');
        const live=next.ticket && pending.get(next.ticket);
        requireState(live,'留空预览已失效，请重新读取');
        // Only one recovery point, no chain of superseded tickets. Restoring
        // never revives an old capability or extends the capture deadline.
        delete current.restore;
        live.restore=current;
        const before=drawing(scene,current.plan,cache.root);
        const lost=before.moves.filter(m=>!next.review.moves.some(n=>n.ref===m.ref));
        const channels=before.channels?.filter(c=>!next.review.channels?.some(d=>
          c.lanes.every((l,i)=>l.ref===d.lanes[i]?.ref)))??[];
        const missed=before.routes.filter(r=>!r.reason && !next.review.routes.some(q=>
          !q.reason && q.ref===r.ref && q.pin===r.pin && q.net===r.net && q.kind===r.kind));
        const warning=[lost.length && '少放 '+lost.length+' 件：'+lost.map(m=>m.ref).join('、'),
          channels.length && '丢失 '+channels.length+' 组成对通道',
          missed.length && '原有 '+missed.length+' 条引线未保留'].filter(Boolean).join('；');
        return {...next,clearanceChange:{warning}};
      } finally {
        if(previews.get(current.session)===generation) previews.delete(current.session);
      }
    }
    if (action === 'rebindProposal') {
      keys('ticket', 'choice');
      requireState(typeof ticket === 'string', '请选择当前预览');
      const current = pending.get(ticket);
      requireState(current, '预览已过期或已使用，请重新读取');
      requireState(!inFlightConfirms.has(ticket), '该方案正在写入，请勿重复操作');
      const reqChoice = body.choice;
      const chosenPlan =
        reqChoice === 'translation' && current.translation
          ? current.translation
          : reqChoice === 'before' && !current.discovery?.history.length && current.before
            ? current.before
            : current.plan;
      requireState(chosenPlan.moves.length, '没有可重新核验的摆件方案');
      return lock(async () => {
        const live = await snap(current.session, current.target, true);
        const oldScene = current.discovery?.scene;
        const oldAnchor = oldScene?.parts.find((p) => p.id === chosenPlan.anchor);
        const liveAnchor = live.scene.parts.find((p) => p.id === chosenPlan.anchor);
        requireState(liveAnchor, '目标主件在当前画布中已不存在，请重新读取选区');
        const anchorDx = oldAnchor ? liveAnchor.xNm - oldAnchor.xNm : 0;
        const anchorDy = oldAnchor ? liveAnchor.yNm - oldAnchor.yNm : 0;
        const oldPartsById = new Map((oldScene?.parts ?? []).map((p) => [p.id, p]));
        const livePartsById = new Map(live.scene.parts.map((p) => [p.id, p]));
        const snapGridNm = (v: number) => Math.round(v / GRID) * GRID;
        const reprojectedMoves = chosenPlan.moves
          .map((m) => {
            const livePart = livePartsById.get(m.id);
            requireState(livePart, `器件 ${m.ref} 在当前画布中已不存在，请重新读取`);
            const oldPart = oldPartsById.get(m.id);
            if (!oldPart) return m;
            const targetX = oldPart.xNm + m.dxNm + anchorDx;
            const targetY = oldPart.yNm + m.dyNm + anchorDy;
            const targetRot = (oldPart.rotation + (m.turn ?? 0) + 360) % 360;
            const turn = ((targetRot - livePart.rotation) % 360 + 360) % 360;
            return {
              ...m,
              dxNm: snapGridNm(targetX - livePart.xNm),
              dyNm: snapGridNm(targetY - livePart.yNm),
              ...(turn === 90 || turn === 180 || turn === 270
                ? { turn: turn as 90 | 180 | 270 }
                : { turn: undefined }),
            };
          })
          .filter((m) => m.dxNm !== 0 || m.dyNm !== 0 || Boolean(m.turn));
        requireState(reprojectedMoves.length > 0, '当前画布中所有器件已处于目标位置，无需写入');
        const liveBrief = resolveBrief?.(live.scene) ?? null;
        const liveDecoupling = chosenPlan.decoupling?.length
          ? chosenPlan.decoupling
          : resolveVerifiedDecouplingForScene(live.scene, liveBrief);
        const liveAssembly = current.discovery?.scene.assembly?.length
          ? current.discovery.scene.assembly
          : chosenPlan.assembly;
        const enrichedLive: Scene = {
          ...live.scene,
          selected: current.selected.slice(),
          ...(liveDecoupling.length ? { decoupling: liveDecoupling } : {}),
          ...(liveAssembly?.length ? { assembly: liveAssembly } : {}),
        };
        const toggled = current.discovery?.toggled;
        const candidatePlan: Proposal = {
          ...chosenPlan,
          moves: reprojectedMoves,
          ...(liveAssembly?.length ? { assembly: liveAssembly } : {}),
          ...(liveDecoupling.length ? { decoupling: liveDecoupling } : {}),
        };
        const conflicts = auditPlanClearance(enrichedLive, candidatePlan, toggled);
        requireState(
          conflicts.length === 0,
          `当前画布变动后与方案存在 ${conflicts.length} 处冲突（${conflicts.map((c) => c.ref).slice(0, 4).join('、')}），请重新读取选区`,
        );
        const verifiedPlan = placementPolicy(enrichedLive, toggled).checkEdits(reprojectedMoves);
        const root = comparePeripherals(enrichedLive, toggled, current.discovery?.previous, current.advice);
        const scope = root.scope;
        const groupChanges = new Map<string, string[]>();
        if (scope) {
          const included = new Set(scope.links.filter((l) => l.active).map((l) => l.ref));
          for (const { refs } of scope.groups) {
            const missing = refs.filter((r) => !included.has(r));
            for (const ref of refs) groupChanges.set(ref, missing.length ? missing : refs.slice());
          }
        }
        const fallbackRef = verifiedPlan.moves[0]?.ref ?? '';
        const history: History = [
          {
            edit: { kind: 'move', ref: fallbackRef, rightMm: 0, upMm: 0 },
            plan: verifiedPlan,
            adopted: true,
          },
        ];
        const guides = inspectEdit(enrichedLive, verifiedPlan, root.priorities, root.feeds);
        const review = drawing(enrichedLive, verifiedPlan, guides);
        const nextExpires = Date.now() + lifetime;
        const nextId = randomUUID();
        retire(ticket);
        pending.set(nextId, {
          session: current.session,
          target: enrichedLive.target,
          selected: current.selected.slice(),
          stamp: live.stamp,
          expires: nextExpires,
          plan: verifiedPlan,
          translation: root.best !== root.base ? root.base : undefined,
          advice: current.advice,
          before: root.relief?.before,
          copper: undefined,
          discovery: scope && toggled
            ? {
                scene: enrichedLive,
                toggled,
                allowed: new Set(scope.links.map((l) => l.ref)),
                groupChanges,
                previous: current.discovery?.previous,
                root,
                history,
                fromBefore: false,
              }
            : undefined,
        });
        return {
          ticket: nextId,
          expires: nextExpires,
          pcb: enrichedLive.target.pcb.slice(-8),
          review,
          ...(scope ? { scope } : {}),
          editDepth: history.length,
          historyLocks: historyLocks(history),
          ...(root.best !== root.base ? { translation: drawing(enrichedLive, root.base) } : {}),
        };
      });
    }
    if (action === 'confirm') keys('ticket','choice');
    else if (action === 'confirmCombined') keys('ticket','choice','copperDigest');
    else if (action === 'toggle') keys('ticket','ref','group','prior');
    else keys('ticket');
    requireState(
      typeof ticket === 'string' &&
        (action === 'cancel' || action === 'confirm' || action === 'confirmCombined' || action === 'toggle'),
      '请求无效',
    );
    const approval = pending.get(ticket);
    if (action === 'cancel' || action === 'toggle') {
      retire(ticket); // consume synchronously before any await
    }
    if (action === 'cancel') return { cancelled: true };
    requireState(approval, '预览已过期或已使用，请重新读取');
    const toggled = approval.discovery?.toggled;
    if (action === 'toggle') {
      const {ref} = body, cached = approval.discovery;
      requireState(body.prior===undefined || (body.prior==='before' && !cached?.history.length && !!approval.before),'无对应的让位前方案');
      const previous=body.prior==='before'?approval.before:approval.plan;
      requireState(cached && typeof ref === 'string' && cached.allowed.has(ref), '器件不在可选归属内');
      const changes=body.group===undefined ? [ref] : body.group===true && cached.groupChanges.get(ref);
      requireState(changes,'器件不在可批量纳入的信号组内');
      const next = new Set(cached.toggled);
      for (const item of changes) if (!next.delete(item)) next.add(item);
      const generation=Symbol();
      previews.set(approval.session,generation);
      try {
        return await issue(approval.session,cached.scene,approval.stamp,true,[...next].sort(),approval.expires,previous,approval.layoutMode ?? 'compact');
      } finally {
        if(previews.get(approval.session)===generation) previews.delete(approval.session);
      }
    }
    requireState(!inFlightConfirms.has(ticket), '该方案已使用或正在写入，请勿重复提交');
    const { choice } = body;
    const isCombined = action === 'confirmCombined';
    try {
      if (isCombined) {
        requireState(
          (choice === 'best' || choice === 'translation' ||
            (choice === 'before' && !approval.discovery?.history.length && !!approval.before)) &&
            typeof body.copperDigest === 'string' && /^[0-9a-f]{64}$/.test(body.copperDigest),
          '请先完成当前方案的补线预览后再确认组合写入',
        );
      } else {
        requireState(approval.translation ? choice === 'best' || choice === 'translation' ||
          (choice === 'before' && !approval.discovery?.history.length && !!approval.before) : choice === undefined, '请选择预览中的方案');
      }
    } catch (err) {
      retire(ticket);
      throw err;
    }
    const plan = choice === 'translation' ? approval.translation! : choice === 'before' ? approval.before! : approval.plan;
    requireState(plan.moves.length, '该方案没有变更');
    const copperSnap = isCombined ? approval.copper : undefined;
    if (isCombined) {
      requireState(
        copperSnap &&
          copperSnap.choice === choice &&
          copperSnap.copperDigest === body.copperDigest &&
          copperSnap.planJson === JSON.stringify(plan) &&
          copperSnap.strokes.length > 0,
        '补线预览已过期或与当前摆放方案不匹配，请重新生成补线预览',
      );
    }
    inFlightConfirms.add(ticket);
    return lock(async () => {
      try {
        requireState(pending.get(ticket) === approval, '预览已过期或已使用，请重新读取');
        const { target, session, stamp, selected } = approval;
        // A long editing session must not become a long-lived write permit.
        const expires = Math.min(approval.expires, Date.now() + 60_000);
        if (Date.now() >= expires) {
          retire(ticket);
          throw new Error('预览已过期，未写入');
        }
        const live = await snap(session, target, true);
        requireState(
          Date.now() < expires,
          '预览已过期，未写入',
        );
        requireState(
          live.stamp === stamp,
          '画布器件或走线在预览后发生了真实变动，预览已失效，未写入。可点击「按当前画布重新核验」保留当前方案继续写入。',
        );
        live.scene = {
          ...live.scene,
          selected: selected.slice(),
          ...(approval.discovery?.scene.assembly?.length ? { assembly: approval.discovery.scene.assembly } : {}),
        };
        const verifiedDecoupling = approval.plan.decoupling?.length
          ? approval.plan.decoupling
          : approval.discovery?.scene.decoupling;
        if (verifiedDecoupling?.length) {
          live.scene = { ...live.scene, decoupling: verifiedDecoupling };
        }
        const cached = approval.discovery;
        const hasAdoptedHistory = Boolean(cached?.history.some((step) => step.adopted));
        const isRelaxedDirect = approval.layoutMode === 'relaxed' && choice !== 'translation';
        if ((cached?.history.length && choice !== 'translation' && hasAdoptedHistory) || isRelaxedDirect) {
          // Multi-step adopted proposals & Rust relaxed SA plans are verified directly against live board
          // geometry & placementPolicy rather than replaying legacy compact heuristics.
          const verified = placementPolicy(live.scene, cached?.toggled ?? toggled).checkEdits(plan.moves);
          requireState(JSON.stringify(verified) === JSON.stringify(plan), '调整结果与当前画布不符，未写入');
        } else {
          const pair = toggled || choice === 'best' || choice === 'before'
            ? comparePeripherals(live.scene, toggled, approval.discovery?.previous, approval.advice) : undefined;
          let fresh = choice === 'before' ? pair?.relief?.before :
            pair ? (choice === 'translation' ? pair.base : pair.best) : planPeripherals(live.scene);
          if (cached?.history.length && choice !== 'translation') {
            fresh = cached.fromBefore ? pair?.relief?.before : pair?.best;
            requireState(fresh, '调整基线已失效，未写入');
            for (const step of cached.history) {
              fresh = snapEdit(live.scene, fresh, cached.toggled, step.edit);
              requireState(JSON.stringify(fresh) === JSON.stringify(step.plan), '调整结果已变化，未写入');
            }
          }
          requireState(JSON.stringify(fresh) === JSON.stringify(plan), '画布几何与预览不符，未写入');
        }
        try {
          // Bind the exact chosen poses (and approved copper strokes for M4c) + initial selection to this snapshot.
          const edited = (!!cached?.history.length || approval.layoutMode === 'relaxed') && choice !== 'translation';
          if (isCombined && copperSnap) {
            const strokes = copperSnap.strokes;
            const vias = copperSnap.vias ?? [];
            const digest = createHash('sha256')
              .update(
                JSON.stringify([
                  stamp,
                  expires,
                  plan,
                  strokes,
                  ...(vias.length ? [vias] : []),
                  toggled,
                  ...(edited ? [true] : []),
                  selected,
                ]),
              )
              .digest('hex');
            const receipt = (await invoke(session, 'applyCombined', {
              target,
              plan,
              strokes,
              ...(vias.length ? { vias } : {}),
              stamp,
              expires,
              digest,
              toggled,
              ...(edited ? { edited: true } : {}),
              selected,
            })) as { moved: number; addedTracks: number; addedVias?: number };
            requireState(
              receipt?.moved === plan.moves.length &&
                receipt?.addedTracks === strokes.length &&
                (receipt?.addedVias ?? 0) === vias.length,
              '组合提交回执不一致',
            );
            retire(ticket);
            return {
              count: receipt.moved,
              addedTracks: receipt.addedTracks,
              addedVias: receipt.addedVias ?? 0,
              proposedSegments: copperSnap.proposedSegments,
            };
          }
          const digest = createHash('sha256')
            .update(
              JSON.stringify([
                stamp,
                expires,
                plan,
                toggled,
                ...(edited ? [true] : []),
                selected,
              ]),
            )
            .digest('hex');
          const count = await invoke(session, 'apply', {
            target,
            plan,
            stamp,
            expires,
            digest,
            toggled,
            ...(edited ? { edited: true } : {}),
            selected,
          });
          requireState(count === plan.moves.length, '提交回执不一致');
          retire(ticket);
          return { count };
        } catch (error) {
          const msg = String(error);
          if (msg.includes('方案摘要不符') || msg.includes('候选授权不匹配')) {
            retire(ticket);
            throw error;
          }
          if (msg.includes('已整组回滚并核验') || msg.includes('未写入')) {
            throw error;
          }
          // Uncertain commit state: must retire ticket so caller cannot accidentally double-write.
          retire(ticket);
          throw new Error(`提交状态未确认，请先检查画布，不要重试。${error}`);
        }
      } finally {
        inFlightConfirms.delete(ticket);
      }
    });
  };

  function getTicketContext(ticket: string) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    const scope = cache?.root.scope;
    if (!current || !cache || !scope) return null;
    const { scene, root, history } = cache;
    const review = history.length
      ? drawing(scene, current.plan, inspectEdit(scene, current.plan, root.priorities, root.feeds))
      : drawing(scene, current.plan, root);
    const anchorPart = scene.parts.find((p) => p.id === current.plan.anchor);
    const brief = resolveBrief?.(scene) ?? null;
    const constraints = resolveConstraints?.(scene) ?? null;
    return {
      session: current.session,
      target: current.target,
      stamp: current.stamp,
      expires: current.expires,
      scene,
      plan: current.plan,
      review,
      scope,
      anchorLayer: anchorPart?.layer ?? 1,
      brief,
      constraints,
      locked: [
        ...new Set([
          ...historyLocks(history),
          ...(constraints?.locked_refs.map((l) => l.ref) ?? []),
        ]),
      ],
    };
  }

  async function renderTicketPreviewPng(ticket: string, reviewOverride?: ReturnType<typeof drawing>) {
    const ctx = getTicketContext(ticket);
    if (!ctx) return undefined;
    try {
      const ev = localEvidence(
        ctx.scene,
        reviewOverride ?? ctx.review,
        ctx.scope,
        ctx.locked,
        schematic,
        ctx.brief,
        ctx.constraints,
      );
      return await localImage(ev);
    } catch {
      return undefined;
    }
  }

  function renewTicket(ticket: string): boolean {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    if (!current) return false;
    current.expires = renew(current.expires);
    return true;
  }

  function getLatestTicketForSession(session?: string): string | null {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    let bestId: string | null = null;
    let bestExpires = -1;
    for (const [id, t] of pending) {
      if (session && t.session !== session) continue;
      if (t.expires > bestExpires) {
        bestExpires = t.expires;
        bestId = id;
      }
    }
    return bestId;
  }

  async function simulateTicketEdit(
    ticket: string,
    rawEdit: unknown,
    prior?: 'before',
    basePlanOverride?: Proposal,
  ) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache?.root.scope, '预览票据已过期或不支持试排，请先调用 eda_pcb_inspect_selection');
    current.expires = renew(current.expires);
    const rawParsed = readEdit(rawEdit);
    if (
      rawParsed.kind !== 'move' &&
      rawParsed.kind !== 'rotate' &&
      rawParsed.kind !== 'swap' &&
      rawParsed.kind !== 'batch'
    ) {
      throw new Error('沙盒试排仅支持 move / rotate / swap / batch 编辑操作');
    }
    const edit: Edit = rawParsed;
    const { scene, root, history, toggled } = cache;
    const ticketBasePlan = prior === 'before' && !history.length && current.before ? current.before : current.plan;
    const stepBasePlan = basePlanOverride ?? ticketBasePlan;
    const inspect = (p: Proposal) => drawing(scene, p, inspectEdit(scene, p, root.priorities, root.feeds));
    const ticketBaselineReview =
      history.length || prior === 'before' ? inspect(ticketBasePlan) : drawing(scene, ticketBasePlan, root);
    const beforeReview = basePlanOverride ? inspect(basePlanOverride) : ticketBaselineReview;
    const { plan: nextPlan, pendingCollisions } = applySandboxEdit(scene, stepBasePlan, toggled, edit);
    const afterReview = inspect(nextPlan);
    const warning = compareTrial(beforeReview, afterReview);
    const brief = resolveBrief?.(scene) ?? null;
    const constraints = resolveConstraints?.(scene) ?? null;
    const previewPngBase64 = await renderTicketPreviewPng(ticket, afterReview);
    return {
      session: current.session,
      ticket,
      anchorRef: afterReview.anchor.ref,
      edit,
      plan: nextPlan,
      pendingCollisions,
      readyToAdopt: pendingCollisions.length === 0,
      scene,
      ticketBaselineReview,
      beforeReview,
      afterReview,
      warning,
      brief,
      constraints,
      previewPngBase64,
    };
  }

  /**
   * Atomically stage a daemon-owned multi-step proposal's final collision-free pose
   * into the live workbench ticket as a single undoable history step.
   */
  function adoptProposalPlan(ticket: string, rawPlan: Proposal, representativeEdit?: Edit) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache, '预览已过期或不支持采纳，请先重新读取选区');
    const { scene, toggled, root } = cache;
    const conflicts = auditPlanClearance(scene, rawPlan, toggled);
    requireState(
      conflicts.length === 0,
      `方案仍有 ${conflicts.length} 处重叠或间距冲突（${conflicts.map((c) => c.ref).slice(0, 4).join('、')}），请先收尾消碰后再采纳`,
    );
    const verifiedPlan = placementPolicy(scene, toggled).checkEdits(rawPlan.moves);
    const history = cache.history.slice();
    requireState(history.length < 64, '本次调整已达 64 步，请撤销或重置');
    const fallbackRef = verifiedPlan.moves[0]?.ref ?? '';
    const recordEdit: Edit =
      representativeEdit ?? { kind: 'move', ref: fallbackRef, rightMm: 0, upMm: 0 };
    history.push({ edit: recordEdit, plan: verifiedPlan, adopted: true });
    const guides = inspectEdit(scene, verifiedPlan, root.priorities, root.feeds);
    const review = drawing(scene, verifiedPlan, guides);
    current.expires = renew(current.expires);
    const id = randomUUID();
    const result = {
      ticket: id,
      expires: current.expires,
      pcb: current.target.pcb.slice(-8),
      review,
      scope: root.scope,
      editDepth: history.length,
      historyLocks: historyLocks(history),
      ...(current.translation ? { translation: drawing(scene, current.translation) } : {}),
    };
    retire(ticket);
    pending.set(id, {
      ...current,
      restore: undefined,
      plan: verifiedPlan,
      copper: undefined,
      discovery: { ...cache, history, fromBefore: cache.fromBefore },
    });
    return result;
  }

  function auditProposalPlan(ticket: string, plan: Proposal): PlanClearanceConflict[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    if (!current || !cache) return [];
    return auditPlanClearance(cache.scene, plan, cache.toggled);
  }

  function setTicketRouteHints(
    ticket: string,
    hints: RouteHint3DInput[],
    mode: 'replace' | 'append' | 'clear' = 'append',
  ): RouteHint3DInput[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    requireState(current, '预览票据已过期，请重新读取选区');
    current.expires = renew(current.expires);
    const next =
      mode === 'clear'
        ? []
        : mode === 'replace'
          ? hints.slice()
          : [...(current.routeHints ?? []), ...hints];
    current.routeHints = next.slice(-64);
    current.copper = undefined; // force fresh copper digest with updated hints
    return current.routeHints;
  }

  function getTicketRouteHints(ticket: string): RouteHint3DInput[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    return pending.get(ticket)?.routeHints?.slice() ?? [];
  }

  async function previewCopperForPlan(
    ticket: string,
    planOverride?: Proposal,
    choice: 'best' | 'translation' | 'before' = 'best',
    options: PreviewCopper3DOptions = {},
  ) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache, '补线预览已过期或需重新读取选区');
    current.expires = renew(current.expires);
    const resolvedChoice: 'best' | 'translation' | 'before' = planOverride
      ? 'best'
      : choice === 'translation' && current.translation
        ? 'translation'
        : choice === 'before' && !cache.history.length && current.before
          ? 'before'
          : 'best';
    const plan =
      planOverride ??
      (resolvedChoice === 'translation'
        ? current.translation!
        : resolvedChoice === 'before'
          ? current.before!
          : current.plan);
    requireState(plan.moves.length, '没有对应的拟放方案');
    const valid = () =>
      requireState(pending.get(ticket) === current && Date.now() < current.expires, '预览已变化，补线结果失效');
    const evidence = await lock(async () => {
      valid();
      return (await invoke(current.session, 'copper', {
        target: current.target,
        stamp: current.stamp,
        ids: [plan.anchor, ...plan.moves.map((m) => m.id)],
      })) as CopperEvidence;
    });
    valid();
    requireState(evidence?.stamp === current.stamp, '画布或选区变化，补线预览已失效');
    const { scene, root, history } = cache;
    const guides =
      planOverride || history.length || resolvedChoice === 'before'
        ? inspectEdit(scene, plan, root.priorities, root.feeds)
        : resolvedChoice === 'translation'
          ? undefined
          : root;
    const effectiveHints = options.hints ?? current.routeHints;
    const preview = await previewCopperMaterialized(
      scene,
      plan,
      drawing(scene, plan, guides),
      evidence,
      {
        ...options,
        ...(effectiveHints?.length ? { hints: effectiveHints } : {}),
      },
    );
    valid();
    return { ...preview, effectiveChoice: resolvedChoice };
  }

  return Object.assign(handler, {
    getTicketContext,
    renewTicket,
    getLatestTicketForSession,
    simulateTicketEdit,
    adoptProposalPlan,
    auditProposalPlan,
    setTicketRouteHints,
    getTicketRouteHints,
    previewCopperForPlan,
    renderTicketPreviewPng,
  });
}
