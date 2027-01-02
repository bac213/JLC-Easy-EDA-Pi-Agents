import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Row = Record<string, unknown>;
type Part = Row & { ref: string };
type Net = { name: string; pins: string[] };
type Work = Net & { kind: "nets" | "flags" | "ports"; dir?: string };
type Batch = { refs: string[]; work: Work[]; deferred: string[]; logicalBlockId?: unknown };
export type Schedule = {
  parts: Part[];
  batches: Batch[];
  hash?: string;
  task?: string;
  shortRefs?: string[];
  aliasGroups?: string[][];
  autoDecoupledNets?: string[];
  directNets?: string[];
};
export type Progress = { index: number; placed: string[]; touched: string[]; review?: string; issues?: string[]; recheck?: boolean };
export type Queue = { plan: Schedule; progress: Progress };
const rows = (n: unknown): Row[] => Array.isArray(n) ? n.filter(x => x && typeof x === "object") : [];
const strings = (n: unknown): string[] => Array.isArray(n) ? n.filter(x => typeof x === "string") : [];
const key = (s: string) => s.trim().toUpperCase();
const refOf = (pin: string) => key(pin.split(".")[0]);
const basePin = (pin: string) => {
  const p = key(pin);
  const m = /^([^.:]+)\.[^.:]+:([^.:]+)$/.exec(p);
  return m ? `${m[1]}.${m[2]}` : p;
};

export function isShortFlagPart(p: Row | undefined): boolean {
  if (!p) return false;
  if (p.short_flag === true) return true;
  const lcsc = typeof p.lcsc === "string" ? p.lcsc.trim().toUpperCase() : "";
  const uuid = typeof p.eda_device_uuid === "string" ? p.eda_device_uuid.trim().toUpperCase() : "";
  return lcsc === "SHORT_FLAG" || uuid === "SHORT_CIRCUIT_FLAG";
}

function buildAliasGroups(
  sources: Array<{ parts?: Row[]; nets?: Net[]; netAliases?: unknown }>,
): string[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const k = key(x);
    if (!k) return "";
    let cur = k;
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur)!;
    parent.set(k, cur);
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra && rb && ra !== rb) parent.set(rb, ra);
  };
  for (const src of sources) {
    const shortSet = new Set(rows(src.parts).filter(isShortFlagPart).map(p => key(String(p.ref ?? ""))));
    if (shortSet.size > 0 && Array.isArray(src.nets)) {
      const byShortRef = new Map<string, string[]>();
      for (const n of src.nets) {
        const netKey = key(n.name);
        if (!netKey) continue;
        for (const pin of n.pins) {
          const r = refOf(pin);
          if (!r || !shortSet.has(r)) continue;
          const arr = byShortRef.get(r) ?? [];
          if (!arr.includes(netKey)) arr.push(netKey);
          byShortRef.set(r, arr);
        }
      }
      for (const linked of byShortRef.values()) {
        for (let i = 1; i < linked.length; i++) union(linked[0], linked[i]);
      }
    }
    if (src.netAliases && typeof src.netAliases === "object" && !Array.isArray(src.netAliases)) {
      for (const [primary, rawList] of Object.entries(src.netAliases as Record<string, unknown>)) {
        const list = typeof rawList === "string" ? [rawList] : strings(rawList);
        for (const alias of list) {
          if (alias.trim()) union(primary, alias);
        }
      }
    }
  }
  const byRoot = new Map<string, Set<string>>();
  for (const node of parent.keys()) {
    const root = find(node);
    const set = byRoot.get(root) ?? new Set<string>();
    set.add(node);
    byRoot.set(root, set);
  }
  return [...byRoot.values()]
    .filter(set => set.size >= 2)
    .map(set => [...set].sort())
    .sort((a, b) => a[0].localeCompare(b[0]));
}

function buildAliasCanonicalMap(groups: string[][] | undefined): (net: string) => string {
  const map = new Map<string, string>();
  for (const g of groups ?? []) {
    if (g.length < 2) continue;
    const canon = key(g[0]);
    for (const item of g) map.set(key(item), canon);
  }
  return (net: string) => {
    const k = key(net);
    return map.get(k) ?? k;
  };
}

/** The extension runs from monorepo packages/agent-assets, portable release/agent/pi-home,
 * packaged runtime/pi-assets, or userData pi-home. Resolve the bundled YAML parser from the
 * agent runtime paths, never from a user workspace. */
function loadYamlParser(): { parse(source: string, opts?: Record<string, unknown>): unknown } {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const local = createRequire(import.meta.url);
  const searchPaths = [
    dir,
    path.resolve(dir, "../../../agent-daemon"),
    path.resolve(dir, "../../../agent"),
    ...(process.env.EDA_AGENT_DIR?.trim() ? [process.env.EDA_AGENT_DIR.trim()] : []),
    ...(process.env.PI_BINARY?.trim() ? [path.dirname(process.env.PI_BINARY.trim())] : []),
    ...(process.argv[1] ? [path.dirname(path.resolve(process.argv[1]))] : []),
    ...(process.execPath ? [path.resolve(path.dirname(process.execPath), "../agent")] : []),
  ];
  return local(local.resolve("yaml", { paths: searchPaths }));
}

export function lockedInput(cwd: string, task: string) {
  if (!task || /[\\/:]|\.\./.test(task)) throw Error("缺少绑定任务，请显式传入 components、draft_nets 预览。");
  const yaml = loadYamlParser();
  const source = readFileSync(path.join(cwd, ".eda-agent", "modules", task, "circuit.yaml"), "utf8");
  const parsed = yaml.parse(source, { maxAliasCount: 50 }) as Row;
  if (parsed.task_id !== task || !Array.isArray(parsed.components) || !parsed.nets) {
    throw Error("锁定蓝图与绑定任务不符或不完整，请检查 circuit.yaml。");
  }
  const components = rows(parsed.components).map(rawComp => {
    const { ref, lcsc, eda_device_uuid, library_uuid, sub_part, dnp, value } = rawComp;
    const shortFlag = isShortFlagPart(rawComp);
    if (typeof ref !== "string" || (!shortFlag && !(lcsc || eda_device_uuid))) {
      throw Error("蓝图缺少位号或器件标识，请先核对物料。");
    }
    return {
      ref,
      ...(shortFlag ? { short_flag: true } : {}),
      ...(lcsc !== undefined ? { lcsc } : {}),
      ...(eda_device_uuid !== undefined ? { eda_device_uuid } : {}),
      ...(library_uuid !== undefined ? { library_uuid } : {}),
      ...(sub_part !== undefined ? { sub_part } : {}),
      ...(typeof value === "string" && value.trim() ? { value: value.trim() } : {}),
      dnp,
    };
  });
  const draft_nets = Object.entries(parsed.nets).map(([name, pins]) => ({
    name, pins: typeof pins === "string" ? [pins] : strings(pins),
  }));
  const ports = new Map(rows(parsed.ports).map(p => [key(String(p.name)), String(p.dir)]));
  const shortRefs = components.filter(c => isShortFlagPart(c)).map(c => key(c.ref));

  // Collect project-wide net alias equivalence groups (current module + sibling modules' short_flag/net_aliases)
  // so downstream pages (e.g. T2/T21) automatically recognize merged aliases bridged by a short_flag on T1!
  const aliasSources: Array<{ parts?: Row[]; nets?: Net[]; netAliases?: unknown }> = [
    { parts: components, nets: draft_nets, netAliases: parsed.net_aliases },
  ];
  const modulesDir = path.join(cwd, ".eda-agent", "modules");
  if (existsSync(modulesDir)) {
    try {
      for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === task) continue;
        const sibPath = path.join(modulesDir, entry.name, "circuit.yaml");
        if (!existsSync(sibPath)) continue;
        try {
          const sib = yaml.parse(readFileSync(sibPath, "utf8"), { maxAliasCount: 50 }) as Row;
          const sibComps = rows(sib?.components);
          const sibNets =
            sib?.nets && typeof sib.nets === "object"
              ? Object.entries(sib.nets as Record<string, unknown>).map(([name, pins]) => ({
                  name,
                  pins: typeof pins === "string" ? [pins] : strings(pins),
                }))
              : [];
          if (sibComps.some(isShortFlagPart) || sib?.net_aliases) {
            aliasSources.push({ parts: sibComps, nets: sibNets, netAliases: sib?.net_aliases });
          }
        } catch {
          // Non-fatal: ignore malformed sibling draft
        }
      }
    } catch {
      // Non-fatal
    }
  }
  const aliasGroups = buildAliasGroups(aliasSources);
  return { task, hash: createHash("sha256").update(source).digest("hex"), components, draft_nets, ports, shortRefs, aliasGroups };
}

/** A page plan is private to the extension. Only describe() is sent to the model.
 * Never arm a write queue for incomplete plans, existing drawings or ambiguous refs. */
export function schedule(result: Row, parts: Part[], nets: Net[], direct: string[] = [],
  locked?: ReturnType<typeof lockedInput>): Queue | undefined {
  const draft = result.draft_plan as Row | undefined;
  const micro = rows(draft?.micro_blocks);
  if (!result.preview_only || result.ok !== true || result.canvas_occupancy || rows(result.errors).length ||
      strings(result.errors).length || !micro.length || !parts.length || !nets.length) return;
  const refs = new Set(parts.map(p => key(p.ref)));
  if (refs.size !== parts.length || refs.has("")) return;
  const MAX_BATCH_PARTS = 14;
  const owner = new Map<string, number>();
  const batches: Batch[] = [];
  let lastLogical: unknown;
  for (const block of micro) {
    const members = strings(block.refs).map(key);
    if (!members.length || members.length > MAX_BATCH_PARTS) return;
    // Rejoin a small tail (e.g. the last bypass capacitor or split segment resistor bank) with its own logical block.
    const prev = batches.at(-1);
    if (!prev || block.logical_block_id == null || lastLogical !== block.logical_block_id ||
        prev.refs.length + members.length > MAX_BATCH_PARTS) {
      batches.push({ refs: [], work: [], deferred: [], logicalBlockId: block.logical_block_id });
    }
    lastLogical = block.logical_block_id;
    for (const ref of members) {
      if (!refs.has(ref) || owner.has(ref)) return;
      batches.at(-1)!.refs.push(ref);
      owner.set(ref, batches.length - 1);
    }
  }
  if (owner.size !== refs.size) return;
  const guide = draft?.wiring_guide as Row | undefined;
  const flags = new Set(rows(guide?.power_flags).map(n => key(String(n.net))));
  const ports = new Set(rows(guide?.net_ports).map(n => key(String(n.net))));
  const physical = new Set(direct.map(key));
  const autoDecoupledNets: string[] = [];
  const isPowerLikeName = (netName: string): boolean =>
    /^(?:GND|AGND|DGND|PGND|CGND|SGND|GNDA|GNDD|GND_?[A-Z0-9_]+|[A-Z0-9_]+_GND|VSS[A-Z0-9_]*|VEE[A-Z0-9_]*|VCC[A-Z0-9_]*|VDD[A-Z0-9_]*|VBUS[A-Z0-9_]*|VBAT[A-Z0-9_]*|VIN[A-Z0-9_]*|VOUT[A-Z0-9_]*|VSYS[A-Z0-9_]*|VREF[A-Z0-9_]*|AVDD[A-Z0-9_]*|DVDD[A-Z0-9_]*|PVDD[A-Z0-9_]*|V[0-9]V[0-9][A-Z0-9_]*|[+-]?\d+(?:\.\d+)?V[A-Z0-9_]*)$/i.test(
      netName.trim(),
    );
  for (const { name, pins } of nets) {
    const net = key(name);
    const byBatch = new Map<number, string[]>();
    for (const pin of pins) {
      const i = owner.get(refOf(pin));
      if (i == null || !pin.includes(".")) return;
      if (!byBatch.has(i)) byBatch.set(i, []);
      byBatch.get(i)!.push(pin);
    }
    if (!byBatch.size) continue;

    // Detect whether this net crosses DIFFERENT logical modules (distinct blue dashed frames).
    // Sub-batches split from the SAME logical block (e.g. a huge MCU + its own crystal sub-batch
    // sharing identical `logicalBlockId`) still allow tight intra-module physical wiring.
    const batchIndices = [...byBatch.keys()];
    const distinctLogicalIds = new Set(
      batchIndices.map((idx) =>
        batches[idx].logicalBlockId != null ? `L:${String(batches[idx].logicalBlockId)}` : `B:${idx}`,
      ),
    );
    const crossesLogicalModules = distinctLogicalIds.size > 1;

    const direction = locked?.ports.get(net);
    const dir = direction === "in" ? "IN" : direction === "out" ? "OUT" : direction === "inout" ? "BI" : undefined;
    // Hard cross-module isolation: NEVER draw physical fly-wires across distinct logical modules,
    // even if a net was passed in `direct_nets` before block partitioning! Power/GND rails stay
    // local `flags` (e.g. GND_BAT, VBAT_1S), and cross-module signals automatically use `ports`.
    let kind: Work["kind"];
    if (crossesLogicalModules) {
      kind = flags.has(net) || isPowerLikeName(name) ? "flags" : "ports";
      if (physical.has(net)) autoDecoupledNets.push(name);
    } else {
      // Power rails always stay flags unless explicitly listed in direct_nets within the same module.
      kind = physical.has(net) ? "nets" : flags.has(net) ? "flags" : dir || ports.has(net) ? "ports" : "nets";
    }

    // Physical ties are emitted once, when all endpoints exist. Power symbols and
    // ports can be placed locally. Never leave a speculative dangling wire.
    const last = Math.max(...batchIndices);
    for (const [i, local] of byBatch) {
      if (kind === "nets" && i !== last) batches[i].deferred.push(name);
      else if (kind !== "nets" || pins.length > 1) {
        batches[i].work.push({ name, kind, pins: kind === "nets" ? pins : local, ...(dir ? { dir } : {}) });
      }
    }
  }
  const shortRefs = Array.from(
    new Set([...(locked?.shortRefs ?? []), ...parts.filter(isShortFlagPart).map(p => key(p.ref))]),
  );
  const localAliasSources: Array<{ parts?: Row[]; nets?: Net[]; netAliases?: unknown }> = [
    { parts, nets },
  ];
  if (locked?.aliasGroups?.length) {
    const seed: Record<string, string[]> = {};
    for (const grp of locked.aliasGroups) {
      if (grp.length >= 2) seed[grp[0]] = grp.slice(1);
    }
    localAliasSources.push({ netAliases: seed });
  }
  const aliasGroups = buildAliasGroups(localAliasSources);
  return {
    plan: {
      parts,
      batches,
      task: locked?.task,
      hash: locked?.hash,
      ...(shortRefs.length ? { shortRefs } : {}),
      ...(aliasGroups.length ? { aliasGroups } : {}),
      ...(autoDecoupledNets.length ? { autoDecoupledNets } : {}),
      ...(physical.size ? { directNets: [...physical].sort() } : {}),
    },
    progress: { index: 0, placed: [], touched: [] },
  };
}

export function current(q: Queue) { return q.plan.batches[q.progress.index]; }
export function pending(q: Queue) {
  return current(q)?.refs.filter(r => !q.progress.placed.includes(r)) ?? [];
}
export function nextParts(q: Queue) {
  const remaining = pending(q);
  return q.plan.parts.filter(p => remaining.includes(key(p.ref)));
}
function uncovered(q: Queue) {
  return current(q)?.work.filter(w => w.pins.some(p => !q.progress.touched.includes(key(p)))) ?? [];
}
export function describe(q: Queue) {
  const b = current(q);
  const total = q.plan.batches.length;
  if (!b) {
    return {
      total,
      phase: "verify",
      next: '逐块落盘与电气核验已完成（每块均已附模块虚线框与说明）。若全页均已在图框内且居中美观，直接做整页网表、DRC 与渲染验收；若需整体居中收紧或调图幅，可调 eda_sch_tidy(operations=["reflow_modules","sync_frames"], auto_enlarge_sheet=true, verify_netlist=true)。',
    };
  }
  const left = pending(q);
  const phase = q.progress.recheck ? "review" : left.length ? "place" : q.progress.review ? "review" : "connect";
  // A net is the verification unit. Only propose local symbol groups to the model.
  const work = uncovered(q).flatMap(w => {
    if (w.kind === "nets") return [w];
    const groups = new Map<string, string[]>();
    for (const pin of w.pins) {
      if (q.progress.touched.includes(key(pin))) continue;
      const ref = refOf(pin);
      if (!groups.has(ref)) groups.set(ref, []);
      groups.get(ref)!.push(pin);
    }
    return [...groups.values()].map(pins => ({ ...w, pins }));
  });
  return {
    total, block_id: q.progress.index + 1, phase, refs: b.refs, remaining: left,
    deferred_nets: b.deferred,
    ...(q.plan.autoDecoupledNets?.length ? { auto_decoupled_cross_block_nets: q.plan.autoDecoupledNets } : {}),
    ...(!left.length ? { wiring: work.map(({ name, kind, pins, dir }) => ({
      kind, net: name, pins, dir, already_touched: pins.filter(p => q.progress.touched.includes(key(p))),
    })) } : {}),
    ...(q.progress.review ? { review: q.progress.review } : {}),
    ...(q.progress.issues?.length ? { electrical_issues: q.progress.issues } : {}),
    next: phase === "place" ? '先调 eda_sch_place(block_action="sandbox", block_id=' + (q.progress.index + 1) + ') 在内存沙盒预演真实走线并看局部图；0 冲突且目视美观即调 block_action="commit" 并附上简洁中文 block_title 与 block_description（一次落盘并自动画模块虚线框+功能说明）。'
      : phase === "review" ? "检查 electrical_issues 和实际图面，仅修复问题端点。不要整组重画。用 block_action=reviewed 加当前编号重新验收。"
      : "只连接 wiring 里的待接引脚，跳过 deferred_nets。按锁定蓝图处理端口和 NC，勿重复已接引脚。",
  };
}

export function blockWork(q: Queue): Work[] {
  return current(q)?.work ?? [];
}

/**
 * Promote intra-block nets specified via `direct_nets` during `block_action="sandbox"` / `"commit"`
 * from `ports` (or `flags`) to physical direct `nets` wires WITHOUT allowing cross-logical-module
 * fly-wires or 1-pin external cross-page ports to be misclassified.
 */
export function applyDirectNetsToCurrentBlock(
  q: Queue,
  directNets: string[] | undefined,
): { promoted: string[]; rejectedCrossBlock: string[] } {
  const promoted: string[] = [];
  const rejectedCrossBlock: string[] = [];
  const b = current(q);
  if (!b || !Array.isArray(directNets) || directNets.length === 0) {
    return { promoted, rejectedCrossBlock };
  }
  const wanted = new Set(directNets.map(key).filter(Boolean));
  if (wanted.size === 0) return { promoted, rejectedCrossBlock };

  for (const netUp of wanted) {
    // Gather all batches mentioning this net to guard cross-logical-module decoupling
    const matchedBatchIndices: number[] = [];
    for (let i = 0; i < q.plan.batches.length; i++) {
      if (q.plan.batches[i].work.some(w => key(w.name) === netUp)) {
        matchedBatchIndices.push(i);
      }
    }
    if (matchedBatchIndices.length === 0) continue;

    const distinctLogicalIds = new Set(
      matchedBatchIndices.map((idx) =>
        q.plan.batches[idx].logicalBlockId != null ? `L:${String(q.plan.batches[idx].logicalBlockId)}` : `B:${idx}`,
      ),
    );
    if (distinctLogicalIds.size > 1) {
      rejectedCrossBlock.push(netUp);
      continue;
    }

    const workItem = b.work.find(w => key(w.name) === netUp);
    if (!workItem) continue;
    if (workItem.kind === "nets") continue;

    // Collect all same-logical-block pins for this net (only promote when >= 2 local pins exist;
    // single-pin cross-page external ports must stay `ports`!).
    const allSameBlockPins: string[] = [];
    const seenPin = new Set<string>();
    for (const bi of matchedBatchIndices) {
      if (bi > q.progress.index) continue;
      for (const w of q.plan.batches[bi].work) {
        if (key(w.name) !== netUp) continue;
        for (const pin of w.pins) {
          const pk = key(pin);
          if (!seenPin.has(pk)) {
            seenPin.add(pk);
            allSameBlockPins.push(pin);
          }
        }
      }
    }
    if (allSameBlockPins.length < 2) continue;

    workItem.kind = "nets";
    workItem.pins = allSameBlockPins;
    delete workItem.dir;
    promoted.push(workItem.name);
  }
  return { promoted, rejectedCrossBlock };
}

export function guardSandbox(q: Queue, parts: Part[] | undefined, id?: number): string | undefined {
  if (id != null && id !== q.progress.index + 1) return "施工块已变化，请按最新 block_id 操作。";
  if (q.progress.recheck) return "现场已变更，先回读验收已施工部分。";
  if (!parts?.length) return undefined;
  const b = current(q);
  if (!b) return "无活动施工块。";
  const allowed = new Set(b.refs);
  const seen = new Set<string>();
  for (const item of parts) {
    const r = key(item.ref);
    if (!allowed.has(r) || seen.has(r)) return "沙盒微调只允许修改当前块内器件的坐标/旋转/镜像，请勿跨块或重复指定。";
    seen.add(r);
    const original = q.plan.parts.find(p => key(p.ref) === r);
    if (!original) return "器件不在锁定清单内。";
    for (const field of ["lcsc", "eda_device_uuid", "library_uuid", "sub_part", "dnp"]) {
      if (item[field] !== undefined && item[field] !== original[field]) return "器件标识与预览不符，只允许调整位置和朝向。";
    }
  }
}

export function recordCommit(q: Queue, result: Row) {
  const b = current(q);
  if (!b || result.ok !== true) return;
  for (const r of b.refs) {
    if (!q.progress.placed.includes(r)) q.progress.placed.push(r);
  }
  for (const w of b.work) {
    for (const p of w.pins) {
      const k = key(p);
      if (!q.progress.touched.includes(k)) q.progress.touched.push(k);
    }
  }
}

export function guardPlace(q: Queue, parts: Part[], id?: number): string | undefined {
  if (id != null && id !== q.progress.index + 1) return "施工块已变化，请按最新 block_id 操作。";
  if (q.progress.recheck) return "现场已变更，先回读验收已施工部分。";
  const refs = parts.map(p => key(p.ref));
  if (!refs.length || new Set(refs).size !== refs.length || refs.some(r => !pending(q).includes(r))) {
    return "只允许落当前块未放置的器件，请勿跨块或重复放置。";
  }
  for (const item of parts) {
    const original = q.plan.parts.find(p => key(p.ref) === key(item.ref))!;
    for (const field of ["lcsc", "eda_device_uuid", "library_uuid", "sub_part", "dnp"]) {
      if (item[field] !== undefined && item[field] !== original[field]) return "器件标识与预览不符，只允许调整位置和朝向。";
    }
  }
}

export function readyForCheck(q: Queue) {
  return !!current(q) && !pending(q).length && !uncovered(q).length;
}

// Reopen the last completed batch after editing a finished page. Keep the actual
// placement ledger, even when a previous block needs rewiring.
export function invalidate(q: Queue, reason: string) {
  if (!current(q)) {
    const index = q.plan.batches.length - 1;
    q.progress = { index, placed: [...q.plan.batches[index].refs], touched: [] };
  }
  q.progress.review = reason;
  q.progress.recheck = true;
}

export function recordPlace(q: Queue, result: Row) {
  if (!current(q) || result.ok !== true) return;
  for (const item of rows(result.placed)) {
    const r = key(String(item.ref));
    if (pending(q).includes(r)) q.progress.placed.push(r);
  }
  if (Array.isArray(result.errors) && result.errors.length) q.progress.review = "部分落件失败，仅重试 remaining。";
}

/** On resume a write may already have reached the editor before the last checkpoint. */
export function reconcilePlacement(q: Queue, snapshot: Row, page: string, uuid: string) {
  const live = snapshot.page as Row | undefined;
  if (!snapshot.ok || !Array.isArray(snapshot.parts) || snapshot.truncated ||
      Number((snapshot.counts as Row | undefined)?.parts_total) > snapshot.parts.length ||
      (uuid && live?.uuid ? live.uuid !== uuid : key(String(live?.name)) !== key(page))) {
    return "未能核实专属图页和完整器件清单，已阻止重复落件。";
  }
  const shortRefSet = new Set((q.plan.shortRefs ?? []).map(key));
  const liveShortCount = Number((snapshot.counts as Row | undefined)?.short_flags ?? 0);
  const parts = rows(snapshot.parts);
  const posted: string[] = [];
  for (const ref of current(q).refs) {
    if (shortRefSet.has(ref)) {
      if (liveShortCount > 0 || q.progress.placed.includes(ref)) posted.push(ref);
      continue;
    }
    const found = parts.filter(p => key(String(p.designator)) === ref);
    const spec = q.plan.parts.find(p => key(p.ref) === ref)!;
    const subParts = found.map(p => key(String(p.subPartName ?? p.sub_part ?? "")));
    const duplicatePart = found.length > 1 && (subParts.some(s => !s) || new Set(subParts).size !== found.length);
    if (duplicatePart || found.some(p => p.lcsc && spec.lcsc && p.lcsc !== spec.lcsc)) return ref + " 的现场物料或位号冲突，请先核实。";
    if (found.length) posted.push(ref);
    else if (q.progress.placed.includes(ref)) return ref + " 已从现场移除，请核实人工修改，不自动补画。";
  }
  if (posted.length > q.progress.placed.length) {
    q.progress.placed = posted;
    q.progress.review = "现场已存在部分器件，请核实图面后回读。";
  }
}

const isCoordSpec = (s: string) => /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(s.trim());
export function pinsIn(input: Row) {
  const pins = [...rows(input.nets), ...rows(input.flags), ...rows(input.ports)]
    .flatMap(x => [...strings(x.pins), ...(typeof x.pin === "string" ? [x.pin] : [])]);
  for (const wire of rows(input.wires)) pins.push(String(wire.from), String(wire.to));
  return pins.filter(p => !isCoordSpec(p)).map(key);
}
export function guardConnect(q: Queue, input: Row): string | undefined {
  if (pending(q).length && !q.progress.recheck) return "先完成本块放置，读取真实引脚再连线。";
  const future = new Set([...pending(q), ...q.plan.batches.slice(q.progress.index + 1).flatMap(b => b.refs)]);
  const allWork = q.plan.batches.flatMap(b => b.work);
  const required = new Set(allWork.flatMap(w => w.pins.flatMap(p => [key(p), basePin(p)])));
  if (strings(input.no_connect).some(p => required.has(key(p)) || required.has(basePin(p)))) return "蓝图要求连接的引脚不能标记 NC。";
  if ([...pinsIn(input), ...strings(input.no_connect)].some(p => future.has(refOf(p)))) return "引脚尚未落位，请延后跨块连线。";
  for (const item of [...rows(input.flags), ...rows(input.ports), ...rows(input.nets), ...rows(input.wires)]) {
    const pins = [...strings(item.pins), item.pin, item.from, item.to]
      .filter((p): p is string => typeof p === "string" && !isCoordSpec(p))
      .map(key);
    if (pins.length === 0) continue;
    const pinBases = new Set(pins.map(basePin));
    const targets = allWork.filter(w => w.pins.some(pin => pins.includes(key(pin)) || pinBases.has(basePin(pin))));
    if (new Set(targets.map(w => key(w.name))).size > 1 || targets.some(w => item.net && key(String(item.net)) !== key(w.name))) {
      return '本次端点与蓝图网络不一致，请核对 wiring。若确认是蓝图 circuit.yaml 本身引脚/网表写错，请勿弹 ask_user 找用户，直接调用 submit_artifact(task_id=当前任务ID, status="blocked", blocker_kind="blueprint_net_conflict", summary=..., suggested_fix=...) 自动上报主会话修正。';
    }
  }
}

export interface BlueprintResyncResult {
  ok: boolean;
  resetPlan?: boolean;
  changedNets?: string[];
  bomConflicts?: string[];
  affectedCompletedBlocks?: number[];
  error?: string;
}

/**
 * Re-synchronizes an active script Queue in-place after the Orchestrator patches
 * `circuit.yaml` (e.g. fixing an inverted pinout like D3.1 <-> D3.2 via
 * `eda_sync_module_blueprint`), breaking the stale-hash deadlock without losing
 * already-placed progress or bypassing BOM safety checks.
 */
export function resyncQueueWithBlueprint(
  q: Queue,
  locked: ReturnType<typeof lockedInput>,
): BlueprintResyncResult {
  const isPowerLikeName = (netName: string): boolean =>
    /^(?:GND|AGND|DGND|PGND|CGND|SGND|GNDA|GNDD|GND_?[A-Z0-9_]+|[A-Z0-9_]+_GND|VSS[A-Z0-9_]*|VEE[A-Z0-9_]*|VCC[A-Z0-9_]*|VDD[A-Z0-9_]*|VBUS[A-Z0-9_]*|VBAT[A-Z0-9_]*|VIN[A-Z0-9_]*|VOUT[A-Z0-9_]*|VSYS[A-Z0-9_]*|VREF[A-Z0-9_]*|AVDD[A-Z0-9_]*|DVDD[A-Z0-9_]*|PVDD[A-Z0-9_]*|V[0-9]V[0-9][A-Z0-9_]*|[+-]?\d+(?:\.\d+)?V[A-Z0-9_]*)$/i.test(
      netName.trim(),
    );

  const nothingPlacedYet = q.progress.index === 0 && q.progress.placed.length === 0;
  const oldPartsByRef = new Map(q.plan.parts.map((p) => [key(p.ref), p]));
  const newPartsByRef = new Map(locked.components.map((p) => [key(p.ref), p]));
  const placedRefs = new Set<string>([
    ...q.plan.batches.slice(0, q.progress.index).flatMap((b) => b.refs),
    ...q.progress.placed,
  ]);

  const bomConflicts: string[] = [];
  for (const ref of placedRefs) {
    const oldP = oldPartsByRef.get(ref);
    const newP = newPartsByRef.get(ref);
    if (!newP) {
      bomConflicts.push(`${ref} 已落盘但新蓝图已删除该器件`);
      continue;
    }
    if (
      oldP &&
      ((oldP.lcsc && newP.lcsc && String(oldP.lcsc) !== String(newP.lcsc)) ||
        (oldP.eda_device_uuid &&
          newP.eda_device_uuid &&
          String(oldP.eda_device_uuid) !== String(newP.eda_device_uuid)))
    ) {
      bomConflicts.push(
        `${ref} 已落盘但新蓝图更换了物料（${String(oldP.lcsc ?? oldP.eda_device_uuid)} -> ${String(newP.lcsc ?? newP.eda_device_uuid)}）`,
      );
    }
  }
  if (bomConflicts.length > 0) {
    return {
      ok: false,
      bomConflicts,
      error: `新蓝图变更了已落盘器件的 BOM（${bomConflicts.join("；")}），请先删除/替换画布上对应旧器件或请主会话以 rework=true 重开干净施工会话。`,
    };
  }

  // Check if ref set changed at all
  const sameRefSet =
    oldPartsByRef.size === newPartsByRef.size &&
    [...oldPartsByRef.keys()].every((r) => newPartsByRef.has(r));

  if (!sameRefSet && nothingPlacedYet) {
    return { ok: true, resetPlan: true };
  }

  // Snapshot old net->pins map per batch to detect exact changed nets & affected blocks
  const oldNetPins = new Map<string, string>();
  const oldKindByNet = new Map<string, Work["kind"]>();
  for (const b of q.plan.batches) {
    for (const w of b.work) {
      const nk = key(w.name);
      if (!oldKindByNet.has(nk)) oldKindByNet.set(nk, w.kind);
    }
  }
  for (const b of q.plan.batches) {
    for (const w of b.work) {
      const nk = key(w.name);
      const prev = oldNetPins.get(nk) ? oldNetPins.get(nk)!.split(",") : [];
      const merged = Array.from(new Set([...prev, ...w.pins.map(key)])).sort();
      oldNetPins.set(nk, merged.join(","));
    }
  }

  // Preserve batch partitioning for existing refs; prune deleted unplaced refs; append any new refs
  const nextBatches: Batch[] = [];
  const owner = new Map<string, number>();
  for (const oldBatch of q.plan.batches) {
    const keptRefs = oldBatch.refs.filter((r) => newPartsByRef.has(r));
    if (keptRefs.length === 0) continue;
    const idx = nextBatches.length;
    nextBatches.push({
      refs: keptRefs,
      work: [],
      deferred: [],
      logicalBlockId: oldBatch.logicalBlockId,
    });
    for (const r of keptRefs) owner.set(r, idx);
  }
  const addedRefs = [...newPartsByRef.keys()].filter((r) => !owner.has(r));
  if (addedRefs.length > 0) {
    const MAX_BATCH_PARTS = 14;
    for (let i = 0; i < addedRefs.length; i += MAX_BATCH_PARTS) {
      const slice = addedRefs.slice(i, i + MAX_BATCH_PARTS);
      const idx = nextBatches.length;
      nextBatches.push({ refs: slice, work: [], deferred: [] });
      for (const r of slice) owner.set(r, idx);
    }
  }
  if (nextBatches.length === 0) {
    return { ok: false, error: "新蓝图无有效器件清单，无法同步分块计划。" };
  }

  const physical = new Set((q.plan.directNets ?? []).map(key));
  const autoDecoupledNets: string[] = [];
  const newNetPins = new Map<string, string>();

  for (const { name, pins } of locked.draft_nets) {
    const net = key(name);
    const byBatch = new Map<number, string[]>();
    for (const pin of pins) {
      const i = owner.get(refOf(pin));
      if (i == null || !pin.includes(".")) {
        return {
          ok: false,
          error: `新蓝图网络 ${name} 含未定义或格式非法引脚 "${pin}"，请上报主会话修正 circuit.yaml。`,
        };
      }
      if (!byBatch.has(i)) byBatch.set(i, []);
      byBatch.get(i)!.push(pin);
    }
    if (!byBatch.size) continue;
    newNetPins.set(net, Array.from(new Set(pins.map(key))).sort().join(","));

    const batchIndices = [...byBatch.keys()];
    const distinctLogicalIds = new Set(
      batchIndices.map((idx) =>
        nextBatches[idx].logicalBlockId != null
          ? `L:${String(nextBatches[idx].logicalBlockId)}`
          : `B:${idx}`,
      ),
    );
    const crossesLogicalModules = distinctLogicalIds.size > 1;
    const prevKind = oldKindByNet.get(net);
    const isFlag = prevKind === "flags" || isPowerLikeName(name);
    const direction = locked.ports.get(net);
    const dir =
      direction === "in" ? "IN" : direction === "out" ? "OUT" : direction === "inout" ? "BI" : undefined;

    let kind: Work["kind"];
    if (crossesLogicalModules) {
      kind = isFlag ? "flags" : "ports";
      if (physical.has(net)) autoDecoupledNets.push(name);
    } else {
      kind = physical.has(net)
        ? "nets"
        : isFlag
          ? "flags"
          : dir || prevKind === "ports"
            ? "ports"
            : "nets";
    }

    const last = Math.max(...batchIndices);
    for (const [i, local] of byBatch) {
      if (kind === "nets" && i !== last) nextBatches[i].deferred.push(name);
      else if (kind !== "nets" || pins.length > 1) {
        nextBatches[i].work.push({
          name,
          kind,
          pins: kind === "nets" ? pins : local,
          ...(dir ? { dir } : {}),
        });
      }
    }
  }

  const changedNetsSet = new Set<string>();
  const allNetKeys = new Set([...oldNetPins.keys(), ...newNetPins.keys()]);
  for (const nk of allNetKeys) {
    if (oldNetPins.get(nk) !== newNetPins.get(nk)) changedNetsSet.add(nk);
  }
  const changedNets = [...changedNetsSet].sort();

  const affectedCompletedBlocks: number[] = [];
  for (let bi = 0; bi < Math.min(q.progress.index, nextBatches.length); bi++) {
    const touchedByChange = nextBatches[bi].work.some((w) => changedNetsSet.has(key(w.name)));
    if (touchedByChange) affectedCompletedBlocks.push(bi + 1);
  }

  // Update plan in-place
  q.plan.parts = locked.components;
  q.plan.batches = nextBatches;
  q.plan.hash = locked.hash;
  if (locked.shortRefs.length) q.plan.shortRefs = locked.shortRefs;
  else delete q.plan.shortRefs;
  if (locked.aliasGroups.length) q.plan.aliasGroups = locked.aliasGroups;
  else delete q.plan.aliasGroups;
  if (autoDecoupledNets.length) q.plan.autoDecoupledNets = autoDecoupledNets;
  else delete q.plan.autoDecoupledNets;

  // Clamp progress index and invalidate touched pins for any changed net in current block
  if (q.progress.index > nextBatches.length) {
    q.progress.index = nextBatches.length;
  }
  const curBatch = current(q);
  if (curBatch) {
    const curRefSet = new Set(curBatch.refs);
    q.progress.placed = q.progress.placed.filter((r) => curRefSet.has(r));
    const changedPinsInCur = new Set<string>();
    for (const w of curBatch.work) {
      if (changedNetsSet.has(key(w.name))) {
        for (const p of w.pins) changedPinsInCur.add(key(p));
      }
    }
    const validPinsInCur = new Set(curBatch.work.flatMap((w) => w.pins.map(key)));
    q.progress.touched = q.progress.touched.filter(
      (p) => validPinsInCur.has(p) && !changedPinsInCur.has(p),
    );
    delete q.progress.issues;
    if (affectedCompletedBlocks.length > 0) {
      q.progress.recheck = true;
      q.progress.review = `蓝图已同步更新（变更网络：${changedNets.join(", ")}），且影响已完工块 ${affectedCompletedBlocks.map((i) => `#${i}`).join("、")}，请修正受影响连线后用 reviewed 复验。`;
    } else if (changedNets.length > 0 && pending(q).length === 0) {
      delete q.progress.recheck;
      delete q.progress.review;
    }
  } else if (changedNets.length > 0) {
    invalidate(
      q,
      `蓝图已同步更新（变更网络：${changedNets.join(", ")}），请核对并修复受影响连线后用 reviewed 复验。`,
    );
  }

  return {
    ok: true,
    changedNets,
    ...(affectedCompletedBlocks.length > 0 ? { affectedCompletedBlocks } : {}),
  };
}
export function recordConnect(q: Queue, input: Row, result: Row) {
  if (!current(q) || result.ok !== true || pending(q).length) return;
  const created = result.created as Row | undefined;
  if (!created || !["wires", "flags", "ports"].some(k => Number(created[k]) > 0)) return;
  if (Array.isArray(result.errors) && result.errors.length) {
    q.progress.review = "连线部分成功，回读核对实际已接项，勿整批重放。";
    return;
  }
  const judge = result.draft_judge as Row | undefined;
  if (judge?.status === "needs_attention" || rows(judge?.alerts).length || strings(result.style_warnings).length) {
    q.progress.review = "本次连线有告警，请按回执修正并回读。";
  }
  const actual = new Set(pinsIn(input).flatMap(p => [p, basePin(p)]));
  for (const w of uncovered(q)) for (const p of w.pins) {
    if ((actual.has(key(p)) || actual.has(basePin(p))) && !q.progress.touched.includes(key(p))) q.progress.touched.push(key(p));
  }
}
export function reviewRefs(q: Queue) {
  return [...q.plan.batches.slice(0, q.progress.index).flatMap(b => b.refs), ...q.progress.placed];
}

/** Only a fresh, page-bound read can advance the checkpoint. Net labels should
 * join flags/ports logically. A direct net also needs one physical wire island. */
export type ReviewMode = "advance" | "prior" | "inspect";
export function reviewed(q: Queue, result: Row, page: string, uuid: string, mode: ReviewMode = "advance") {
  const priorOnly = mode === "prior";
  const refs = reviewRefs(q);
  const physical = result.physical as Row | undefined;
  const groups = physical?.groups as Row | undefined;
  const liveRefs = strings(physical?.refs).map(key);
  const liveName = key(String(physical?.name ?? ""));
  const problems = new Set<string>();
  function stop(reason: string) {
    invalidate(q, reason);
    q.progress.issues = [...problems].slice(0, 12);
    return false;
  }
  if (result.ok !== true) {
    const errText = typeof result.error === "string" ? result.error.trim() : "";
    if (errText) {
      const codeTag =
        typeof result.code === "string" && result.code.trim() && !errText.startsWith("[")
          ? `[${result.code.trim()}] `
          : "";
      return stop(`验收回读失败（${codeTag}${errText}），请稍候用 reviewed 重试，勿重放写入。`);
    }
  }
  if (result.ok !== true || result.netlist_source !== "schematic" || !Array.isArray(result.components) ||
      !physical || !groups || Array.isArray(groups) || typeof groups !== "object" || !liveName ||
      (uuid ? physical.uuid !== uuid : liveName !== key(page))) {
    return stop("无法确认专属原理图页、网表或线段回读，请检查图页后重新验收，勿重放写入。");
  }
  const shortRefSet = new Set((q.plan.shortRefs ?? []).map(key));
  const canonNet = buildAliasCanonicalMap(q.plan.aliasGroups);
  const areAliased = (a: string, b: string) => Boolean(a && b) && canonNet(a) === canonNet(b);
  const partRefs = refs.filter(r => !shortRefSet.has(r));
  const expectedShortCount = refs.filter(r => shortRefSet.has(r)).length;
  if (expectedShortCount > 0 && Number(physical.short_flags_count ?? 0) < expectedShortCount) {
    problems.add(`缺少短接标志(short_symbol)，预期至少 ${expectedShortCount} 个。`);
  }
  const actual = new Map<string, string>();
  const components = rows(result.components);
  for (const ref of partRefs) {
    const found = components.filter(c => key(String(c.designator)) === ref);
    const sheet = String(found[0]?.page ?? "");
    if (found.length !== 1 || liveRefs.filter(r => r === ref).length !== 1 ||
        !rows(found[0]?.pins).length || (key(sheet) !== liveName && !/^(UnknownSheet|Sheet#\$\d+)$/.test(sheet))) {
      problems.add(ref + " 缺件、重号或不在专属页，请核对图页和位号。");
      continue;
    }
    for (const pin of rows(found[0].pins)) {
      const p = key(ref + "." + pin.pin);
      const n = typeof pin.net === "string" ? key(pin.net) : "";
      actual.set(p, actual.has(p) && actual.get(p) !== n ? "" : n);
    }
  }
  const end = q.progress.index + (priorOnly ? 0 : 1);
  const work = q.plan.batches.slice(0, end).flatMap(b => b.work);
  const owners = new Map<string, { net: string; pin: string }>();
  const bad = new Set<string>();
  const reportedPairs = new Set<string>();
  const pinNet = (p: string) => actual.get(p) ?? actual.get(basePin(p));
  const pinGroup = (p: string) => groups[p] ?? groups[basePin(p)];
  // Even a deferred pin may already have been accidentally shorted to another net.
  for (const w of q.plan.batches.flatMap(b => b.work)) for (const pin of w.pins) {
    const p = key(pin), net = key(w.name);
    const r = refOf(p);
    if (!refs.includes(r) || shortRefSet.has(r)) continue;
    const n = pinNet(p);
    const g = pinGroup(p);
    const channels = [];
    if (n && n !== "(NC)") channels.push("网表 " + n);
    if (Number.isInteger(g) && Number(g) >= 0) channels.push("线段组 " + g);
    for (const channel of channels) {
      const other = owners.get(channel);
      if (other && other.net !== net && !areAliased(other.net, net)) {
        bad.add(other.net);
        bad.add(net);
        const pair = [other.net, net].sort().join("/");
        if (!reportedPairs.has(pair)) {
          problems.add(`短接 ${other.net}(${other.pin}) 与 ${net}(${p}) 共用${channel}`);
          reportedPairs.add(pair);
        }
      } else if (!other) {
        owners.set(channel, { net, pin: p });
      }
    }
  }
  const verified: string[] = [];
  for (const w of work) {
    const pins = w.pins.map(key);
    // Never fail an earlier block's review over pins belonging to components not yet placed in `refs`
    if (pins.some(p => !refs.includes(refOf(p)))) continue;
    const partPins = pins.filter(p => !shortRefSet.has(refOf(p)));
    // Pure short_flag bridge endpoint (e.g. VBUS_TYPEC: [SH1.1]): verified via short_flags_count above
    if (partPins.length === 0) {
      if (!bad.has(key(w.name))) verified.push(...pins);
      continue;
    }
    const names = new Set(partPins.map(p => pinNet(p)));
    const n = pinNet(partPins[0]);
    const named = n && n !== "(NC)" && names.size === 1 &&
      (n === key(w.name) || areAliased(n, w.name) || (w.kind === "nets" && /^\$\S+/.test(n)));
    const island = pinGroup(partPins[0]);
    const joined = w.kind !== "nets" || partPins.length < 2 || (Number.isInteger(island) && Number(island) >= 0 &&
      partPins.every(p => pinGroup(p) === island));
    if (!named || !joined) {
      const detail = partPins.map(p => p + "=" + (pinNet(p) || "缺脚") +
        (joined ? "" : "#" + (pinGroup(p) ?? "悬空"))).join(", ");
      problems.add(`${w.name} ${!joined ? "物理断路" : "错网或未接"} [${detail}]`);
    } else if (!bad.has(key(w.name))) verified.push(...pins);
  }
  if (!priorOnly && current(q)) {
    const relevant = new Set(current(q).work.flatMap(w => w.pins.map(key)));
    q.progress.touched = verified.filter(p => relevant.has(p));
  }
  if (problems.size) return stop("电气验收未通过，先修复已落件的网络。");
  if (priorOnly) {
    delete q.progress.recheck;
    delete q.progress.issues;
    if (pending(q).length) delete q.progress.review;
  } else if (mode === "inspect") {
    delete q.progress.issues;
    q.progress.review = "电气回读已通过，请确认图面告警或返工结果后用 reviewed 复核。";
  } else if (current(q) && !pending(q).length) {
    q.progress = { index: q.progress.index + 1, placed: [], touched: [] };
  }
  return true;
}
