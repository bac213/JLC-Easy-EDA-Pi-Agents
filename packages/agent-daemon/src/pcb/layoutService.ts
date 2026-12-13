import { pose } from './pose.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CliSessionInfo } from '../bridge/cliTransport.js';
import { comparePeripherals, planPeripherals, type Proposal } from './peripheralPlan.js';
import { clear, expand, EDGE, GAP, requireState, type Scene } from './scene.js';

interface Cli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}
type Lock = <T>(fn: () => Promise<T>) => Promise<T>;
type Ticket = { session: string; target: Scene['target']; stamp: string; expires: number; plan: Proposal; translation?: Proposal;
  discovery?: {scene: Scene; toggled: string[]; allowed: Set<string>} };
const scripts = new URL('../../dist/pcb/', import.meta.url);
const lifetime = 120_000;

// A structured local drawing, not injected HTML. No full netlist, source text,
// movement vectors or executable command is exposed to the browser.
export function drawing(scene: Scene, plan: Proposal) {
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
    return { ref: c.ref, net: m.net, pin: m.pin, target: m.target, bounds,
      ...(m.turn ? { from: source.rotation, to: c.rotation } : {}),
      frame: c.frame, pads: c.pins.map(p => p.bounds),
      x, y, tx: t.xNm, ty: t.yNm, mm: Math.hypot(x - t.xNm, y - t.yNm) / 1e6 };
  });
  // Keep the review in pin order instead of random primitive UUID order.
  moves.sort((a,b)=>a.target.localeCompare(b.target,'en',{numeric:true}) || a.ref.localeCompare(b.ref,'en',{numeric:true}));
  crop = expand(crop, Math.max(crop.maxXNm - crop.minXNm, crop.maxYNm - crop.minYNm) * 0.09);
  const obstacles = [...scene.parts.filter(c => c !== anchor && !plan.moves.some(m => m.id === c.id)), ...scene.obstacles]
    .map(p => p.bounds).filter(b => !clear(crop, b, 0));
  return { crop, board: scene.board, obstacles, silkDeferred: Array.isArray(scene.silk), anchor: { ref: anchor.ref, name: anchor.name, bounds: anchor.bounds, frame: anchor.frame,
    pads: anchor.pins.map(p => p.bounds) }, moves, skipped: plan.skipped, gap: GAP / 1e6, edge: EDGE / 1e6 };
}

export function createPcbLayout(cli: Cli, lock: Lock) {
  const pending = new Map<string, Ticket>();
  const previews = new Map<string, symbol>();
  async function sessions() {
    const list = await cli.callCliCommand('session.list', {}, 6000) as CliSessionInfo[];
    return list.filter(s => s.status === 'alive' && s.headless === false && s.sessionId)
      .map(s => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
  }
  async function invoke(session: string, method: 'capture' | 'apply', args?: object) {
    const script = await readFile(new URL(method + '.iife.js', scripts), 'utf8');
    const code = script + `\nreturn await piLayout.${method}(eda, __CLI__.args);`;
    const alive = await sessions();
    requireState(alive.some(s => s.id === session), '原窗口已关闭，未切换到其他窗口');
    // The generic evalScript can retry on another window. A placement must never do that.
    const timeout = method === 'capture' ? 20000 : 45000;
    return cli.callCliCommand('invoke', { session, code, timeout, ...(args ? { args } : {}) }, timeout);
  }
  async function snap(session: string, expected?: Scene['target'] | { launchTab: string }) {
    const data = await invoke(session, 'capture', expected) as { scene: Scene; stamp: string };
    requireState(data?.scene?.target?.tab && /^[0-9a-f]{64}$/.test(data.stamp), '画布快照不完整');
    return data;
  }
  // Ownership decisions operate only on the snapshot behind a live ticket.
  // Replacing the ticket never extends its TTL or changes the actual selection.
  function issue(session: string, scene: Scene, stamp: string, compare: boolean, toggled?: string[], deadline?: number) {
    const pair = compare ? comparePeripherals(scene,toggled) : undefined;
    const plan = pair?.best ?? planPeripherals(scene), review = drawing(scene, plan);
    const translation = pair && pair.best !== pair.base ? pair.base : undefined;
    const scope = pair?.scope;
    const discovery = scope && toggled ? {scene,toggled,allowed:new Set(scope.links.map(l=>l.ref))} : undefined;
    const expires = deadline ?? Date.now()+lifetime;
    const id = plan.moves.length || discovery?.allowed.size ? randomUUID() : null;
    if (id) pending.set(id, {session,target:scene.target,stamp,expires,plan,translation,discovery});
    return {review, ...(scope ? {scope} : {}), ...(translation ? {translation:drawing(scene,translation)} : {}),
      ticket:id,expires,pcb:scene.target.pcb.slice(-8)};
  }
  return async (body: Record<string, unknown>) => {
    const { action, session, ticket, tab } = body;
    function keys(...allowed: string[]) {
      requireState(Object.keys(body).every(k => k === 'action' || allowed.includes(k)), '不接受额外参数或外部位移');
    }
    for (const [id, t] of pending) if (t.expires <= Date.now()) pending.delete(id);
    if (action === 'sessions') { keys(); return { sessions: await sessions() }; }
    if (action === 'preview') {
      keys('session','tab','compare','discover');
      requireState(body.discover === undefined || (body.discover === true && body.compare === true), '连接遍历请求无效');
      requireState(body.compare === undefined || body.compare === true, '方案请求无效');
      requireState(typeof session === 'string' && session && (tab === undefined || typeof tab === 'string'), '请选择嘉立创窗口');
      // Revoke synchronously, even while queued behind another canvas operation.
      for (const [id, t] of pending) if (t.session === session) pending.delete(id);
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
        return issue(session,scene,stamp,body.compare === true,body.discover ? [] : undefined);
      } finally {
        if (previews.get(session) === generation) previews.delete(session);
      }
    }
    if (action === 'confirm') keys('ticket','choice');
    else if (action === 'toggle') keys('ticket','ref');
    else keys('ticket');
    requireState(typeof ticket === 'string' && (action === 'cancel' || action === 'confirm' || action === 'toggle'), '请求无效');
    const approval = pending.get(ticket);
    pending.delete(ticket); // consume synchronously before any await, even on failure
    if (action === 'cancel') return { cancelled: true };
    requireState(approval, '预览已过期或已使用，请重新读取');
    const toggled = approval.discovery?.toggled;
    if (action === 'toggle') {
      const {ref} = body, cached = approval.discovery;
      requireState(cached && typeof ref === 'string' && cached.allowed.has(ref), '器件不在可选归属内');
      const next = new Set(cached.toggled);
      if (!next.delete(ref)) next.add(ref);
      return issue(approval.session,cached.scene,approval.stamp,true,[...next].sort(),approval.expires);
    }
    const { choice } = body;
    requireState(approval.translation ? choice === 'best' || choice === 'translation' : choice === undefined, '请选择预览中的方案');
    const plan = choice === 'translation' ? approval.translation! : approval.plan;
    requireState(plan.moves.length, '该方案没有变更');
    return lock(async () => {
      const { target, session, stamp, expires } = approval;
      const live = await snap(session, target);
      requireState(live.stamp === stamp && Date.now() < expires, '画布或选区变化，预览已失效，未写入');
      const pair = toggled || choice === 'best' ? comparePeripherals(live.scene,toggled) : undefined;
      const fresh = pair ? (choice === 'translation' ? pair.base : pair.best) : planPeripherals(live.scene);
      requireState(JSON.stringify(fresh) === JSON.stringify(plan), '画布或选区变化，预览已失效，未写入');
      try {
        // Bind the exact chosen poses to this snapshot across CLI serialization.
        const digest = createHash('sha256').update(JSON.stringify([stamp, expires, plan, toggled])).digest('hex');
        const count = await invoke(session, 'apply', { target, plan, stamp, expires, digest, toggled });
        requireState(count === plan.moves.length, '提交回执不一致');
        return { count };
      } catch (error) {
        if (String(error).includes('已整组回滚并核验') || String(error).includes('未写入')) throw error;
        throw new Error(`提交状态未确认，请先检查画布，不要重试。${error}`);
      }
    });
  };
}
