import { isGndNetName } from '../localStageService.js';
import { runLocalPatchDifftest, type LocalDifftestInput } from '../localDifftest.js';
import type { ModuleBlock, PlacedModuleBlock } from '../moduleBlock.js';
import { normalizeRefKey, type PcbPatch } from '../pcbPatch.js';
import type { Scene } from '../scene.js';
import { digest, measureCandidate, measureRouting, routingStamp } from './routingMetrics.js';

// One group is a promise that all these physical terminals share one copper island.
// Unlisted branches of a multi-drop net can still be tasks for the next stage.
export type PackConnection = { net: string; pins: string[] };
type Dropped = { blockId: string; net: string; reason: string };
export type PackGuard = {
  stamp: string;
  control_id?: string;
  joint_netlist?: string;
  plan_epoch?: string;
  block_ids: string[];
  required_connections: PackConnection[];
  dropped: Dropped[];
};
type Rules = Pick<LocalDifftestInput, 'constraints' | 'protectedNets' | 'protectedPrimitiveIds'>;

export function parsePackConnections(value: unknown): PackConnection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('required_connections 必须是数组');
  const used = new Set<string>();
  return value.map(group => {
    const net = typeof group?.net === 'string' ? group.net.trim() : '';
    if (!net || isGndNetName(net) || !Array.isArray(group.pins) || group.pins.length < 2) {
      throw new Error('每组应有非地网名 net 和至少两个真实焊盘 pins');
    }
    const pins = group.pins.map((raw: unknown) => {
      const key = typeof raw === 'string' ? raw.trim() : '';
      const dot = key.lastIndexOf('.');
      if (dot < 1 || dot === key.length - 1 || /\s/.test(key) || /^__escape_/i.test(key)) {
        throw new Error('无效的真实焊盘编号，请使用 U1.2 格式');
      }
      const id = normalizeRefKey(key.slice(0, dot)) + key.slice(dot);
      if (used.has(id)) throw new Error('重复的焊盘，请合并重叠的端点组 ' + id);
      used.add(id);
      return id;
    });
    return { net, pins };
  });
}

// Include exact geometry, not just counts. Re-read the selected blocks before
// committing so a new member list or variant invalidates an old staged pack.
export function packStamp(
  scene: Scene, blocks: ModuleBlock[], locks: string[], rules: Rules, patch: PcbPatch,
  required: PackConnection[], placed: PlacedModuleBlock[], brief: unknown,
) {
  const sortRows = (items: unknown[]) => items.map(v => JSON.stringify(v)).sort();
  return digest([
    routingStamp(scene, true), scene.outlineMissing,
    scene.parts.map(p => [
      p.id,
      p.bounds,
      sortRows(p.holes ?? []),
      sortRows(p.pins.map(pin => [pin.id, pin.number, pin.layer, pin.holeWidthNm, pin.holeHeightNm, pin.metallized])),
    ]).sort((a,b) => String(a[0]).localeCompare(String(b[0]))),
    [...locks].sort(), rules, blocks, patch, required, placed, brief,
  ]);
}

type Issue = {
  net: string;
  source: 'live' | 'required';
  blocks: string[];
  islands: string[][];
  missing: string[];
  ambiguous: string[];
};

export function checkPackConnectivity(input: {
  scene: Scene; patch: PcbPatch; placed: PlacedModuleBlock[];
  required?: PackConnection[]; dropped?: Dropped[]; rules?: Rules; virtual?: boolean;
}) {
  const { scene, patch, placed, dropped = [], rules = {} } = input;
  const required = parsePackConnections(input.required);
  const candidate = measureCandidate(scene, patch, measureRouting(scene, true));
  const after = candidate.after;
  const owners = new Map<string, string>();
  for (const b of placed) for (const p of b.partsWorld) owners.set(normalizeRefKey(p.ref), b.blockId);

  // Ref.pin identifiers must be unique on the physical board. Missing,
  // ambiguous, wrong-net and out-of-board DNP terminals never count as closed.
  const counts = new Map<string, number>();
  for (const p of after.scene.parts) for (const pin of p.pins) {
    const id = normalizeRefKey(p.ref) + '.' + pin.number;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  // Some connectors have several physical pads with one pin number.
  // A declared ref.pin is ambiguous in that case, but the original copper
  // can still be checked using the individual pad IDs across a rigid move.
  const liveKey = (p: {name: string; id: string}) => JSON.stringify([p.name, p.id]);
  const indices = new Map<string, { byName: Map<string, number>; byPad: Map<string, number> }>();
  for (const [net, groups] of after.padIslands!) {
    const byName = new Map<string, number>();
    const byPad = new Map<string, number>();
    groups.forEach((group, i) => group.forEach(p => {
      byName.set(p.name, i);
      const key = liveKey(p);
      byPad.set(key, byPad.has(key) ? -1 : i);
    }));
    indices.set(net, { byName, byPad });
  }
  const issues: Issue[] = [];
  let preserved = 0;
  let live = 0;
  let promised = 0;
  let retained = 0;
  const compare = (net: string, pins: {name: string; id: string}[], source: Issue['source']) => {
    const islands = new Map<number, string[]>();
    const missing: string[] = [];
    const ambiguous: string[] = [];
    const blocks = new Set<string>();
    for (const pin of pins) {
      const name = pin.name;
      const duplicate = (counts.get(name) ?? 0) > 1;
      const id = source === 'live' && duplicate ? name + '#' + pin.id : name;
      const owner = owners.get(name.slice(0, name.lastIndexOf('.')));
      if (owner) blocks.add(owner);
      const index = indices.get(net);
      const island = source === 'live' ? index?.byPad.get(liveKey(pin)) : index?.byName.get(name);
      if (island === -1 || (source === 'required' && duplicate)) ambiguous.push(id);
      else if (island === undefined) missing.push(id);
      else {
        const list = islands.get(island) ?? [];
        list.push(id);
        islands.set(island, list);
      }
    }
    const connected = pins.length - missing.length - ambiguous.length - islands.size;
    if (source === 'required') { promised += pins.length - 1; retained += connected; }
    if (islands.size === 1 && !missing.length && !ambiguous.length) return true;
    issues.push({ net, source, blocks: [...blocks], islands: [...islands.values()], missing, ambiguous });
    return false;
  };
  for (const group of required) compare(group.net, group.pins.map(name => ({name, id: ''})), 'required');
  for (const [net, groups] of candidate.before.padIslands!) for (const pins of groups) {
    if (pins.length < 2) continue;
    live++;
    if (compare(net, pins, 'live')) preserved++;
  }
  const diff = runLocalPatchDifftest({ scene, patch, ...rules, defaultClearanceMm: 0.15,
    // On legacy geometry drafts report escape hints without certifying the interface.
    skipD2HardBlock: !required.length });
  const blocked = issues.length > 0 || !diff.ok;
  const failedNets = [...new Set(issues.map(i => i.net))];
  const errors: string[] = [];
  if (issues.length) errors.push('拼板后端点断开或无法确认 ' + failedNets.slice(0, 12).join(', '));
  if (!diff.ok) errors.push(diff.summary);
  const report = {
    status: blocked ? 'blocked' : required.length ? 'verified' : 'unverified',
    scope: 'non_ground', virtual: !!input.virtual,
    before: candidate.diff.before, after: candidate.diff.after,
    required_groups: required.length, required_connections: promised, retained_connections: retained,
    live_groups: live, preserved_live_groups: preserved,
    failed_nets: failedNets, issues,
    dropped, shorts: diff.d1NewShorts.length, sealed: diff.d2SelfSealing.length,
    warnings: diff.d2Warnings?.length ?? 0, protected_hits: diff.d3ProtectedViolations.length,
    conflicts: [...diff.d1NewShorts, ...diff.d3ProtectedViolations, ...diff.d2SelfSealing].slice(0, 6),
    followup: !diff.ok ? diff.recommendedAction : issues.some(i => i.missing.length || i.ambiguous.length)
      ? '核对位号、网名、焊盘及分组版本'
      : issues.length ? '检查继承丢网和双方相对位置，重接接口后再拼板'
      : required.length ? '已核验指定端点，剩余网络按整板任务处理' : '未提供约定端点，不能认定跨块接口已接通',
  };
  return { candidate, report, errors };
}
export type PackConnectivity = ReturnType<typeof checkPackConnectivity>['report'];
