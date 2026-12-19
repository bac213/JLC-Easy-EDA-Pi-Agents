/**
 * V3 Constitution P1-4 (Paper 6 / Weave & OmniSch):
 * 1. Closed JSON `sch.intent/2` schema validator & canonicalizer (no raw coordinate free-writing).
 * 2. Independent raw-primitive Union-Find `MATCH` electrical equivalence verifier
 *    (strictly distinguishes crossing wires without junction vs joined wires/T-junctions/labels).
 * 3. Read-only `sch.review/2` VLM visual review whitelist gate that hard-blocks any electrical mutation.
 */

export type SchModuleRole =
  | 'power_input'
  | 'regulator'
  | 'mcu_core'
  | 'analog_fe'
  | 'clock'
  | 'interface'
  | 'connector'
  | 'protection'
  | 'passives'
  | 'other';

export type SchNetKind =
  | 'power'
  | 'ground'
  | 'signal'
  | 'diff_pos'
  | 'diff_neg'
  | 'clock'
  | 'bus';

export type SchStyleHint = 'direct_wire' | 'local_label' | 'power_flag' | 'auto';

export interface SchIntentComponent {
  ref: string;
  symbolLibId: string;
  value?: string;
  role?: SchModuleRole;
  pinCount?: number;
  orientationHint?: 0 | 90 | 180 | 270;
  mirrorHint?: boolean;
}

export interface SchIntentEndpoint {
  ref: string;
  pin: string;
}

export interface SchIntentNet {
  name: string;
  kind: SchNetKind;
  endpoints: SchIntentEndpoint[];
  styleHint?: SchStyleHint;
}

export interface SchIntentModule {
  id: string;
  role: SchModuleRole;
  flowRank?: number;
  components: string[];
}

export interface SchIntentConstraints {
  diffPairs?: Array<[string, string]>;
  keepTogether?: string[][];
  leftToRightFlow?: string[];
}

export interface SchIntentV2 {
  schema: 'sch.intent/2';
  pageName: string;
  modules: SchIntentModule[];
  components: SchIntentComponent[];
  nets: SchIntentNet[];
  constraints?: SchIntentConstraints;
}

export interface SchIntentValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  canonical?: SchIntentV2;
}

const VALID_ROLES = new Set<string>([
  'power_input',
  'regulator',
  'mcu_core',
  'analog_fe',
  'clock',
  'interface',
  'connector',
  'protection',
  'passives',
  'other',
]);

const VALID_NET_KINDS = new Set<string>([
  'power',
  'ground',
  'signal',
  'diff_pos',
  'diff_neg',
  'clock',
  'bus',
]);

const VALID_STYLE_HINTS = new Set<string>(['direct_wire', 'local_label', 'power_flag', 'auto']);
const VALID_ORIENTATIONS = new Set<number>([0, 90, 180, 270]);

const ALLOWED_TOP_KEYS = new Set<string>([
  'schema',
  'pageName',
  'modules',
  'components',
  'nets',
  'constraints',
]);

/**
 * Validate and canonicalize a closed `sch.intent/2` payload.
 * Rejects unknown top-level keys (such as raw coordinate/wire hacks), duplicate refs/nets,
 * undeclared component references, or invalid enum values.
 */
export function validateSchIntentV2(raw: unknown): SchIntentValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['sch.intent/2 payload must be a JSON object'], warnings };
  }
  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      errors.push(`Disallowed top-level field "${key}" in closed schema sch.intent/2`);
    }
  }

  if (obj.schema !== 'sch.intent/2') {
    errors.push(`Expected schema "sch.intent/2", got ${JSON.stringify(obj.schema)}`);
  }
  if (typeof obj.pageName !== 'string' || !obj.pageName.trim()) {
    errors.push('pageName must be a non-empty string');
  }

  const rawComps = Array.isArray(obj.components) ? obj.components : null;
  if (!rawComps || rawComps.length === 0) {
    errors.push('components must be a non-empty array');
  }
  const rawNets = Array.isArray(obj.nets) ? obj.nets : null;
  if (!rawNets) {
    errors.push('nets must be an array');
  }
  const rawModules = Array.isArray(obj.modules) ? obj.modules : [];

  const compMap = new Map<string, SchIntentComponent>();
  if (rawComps) {
    for (let i = 0; i < rawComps.length; i++) {
      const c = rawComps[i] as Record<string, unknown>;
      if (!c || typeof c !== 'object') {
        errors.push(`components[${i}] must be an object`);
        continue;
      }
      if ('x' in c || 'y' in c || 'wires' in c) {
        errors.push(`components[${i}] must not contain raw schematic coordinates/wires in sch.intent/2`);
      }
      const ref = typeof c.ref === 'string' ? c.ref.trim() : '';
      const symbolLibId = typeof c.symbolLibId === 'string' ? c.symbolLibId.trim() : '';
      if (!ref) errors.push(`components[${i}].ref must be a non-empty string`);
      if (!symbolLibId) errors.push(`components[${i}].symbolLibId must be a non-empty string`);
      if (ref && compMap.has(ref)) {
        errors.push(`Duplicate component ref "${ref}"`);
      }
      if (c.role !== undefined && (typeof c.role !== 'string' || !VALID_ROLES.has(c.role))) {
        errors.push(`components[${i}].role "${String(c.role)}" is not in closed role enum`);
      }
      if (
        c.orientationHint !== undefined &&
        (typeof c.orientationHint !== 'number' || !VALID_ORIENTATIONS.has(c.orientationHint))
      ) {
        errors.push(`components[${i}].orientationHint must be one of 0, 90, 180, 270`);
      }
      if (ref && symbolLibId && !compMap.has(ref)) {
        compMap.set(ref, {
          ref,
          symbolLibId,
          ...(typeof c.value === 'string' ? { value: c.value.trim() } : {}),
          ...(typeof c.role === 'string' && VALID_ROLES.has(c.role) ? { role: c.role as SchModuleRole } : {}),
          ...(typeof c.pinCount === 'number' && Number.isInteger(c.pinCount) && c.pinCount > 0
            ? { pinCount: c.pinCount }
            : {}),
          ...(typeof c.orientationHint === 'number' && VALID_ORIENTATIONS.has(c.orientationHint)
            ? { orientationHint: c.orientationHint as 0 | 90 | 180 | 270 }
            : {}),
          ...(typeof c.mirrorHint === 'boolean' ? { mirrorHint: c.mirrorHint } : {}),
        });
      }
    }
  }

  const netMap = new Map<string, SchIntentNet>();
  const pinOwnerNet = new Map<string, string>();
  if (rawNets) {
    for (let i = 0; i < rawNets.length; i++) {
      const n = rawNets[i] as Record<string, unknown>;
      if (!n || typeof n !== 'object') {
        errors.push(`nets[${i}] must be an object`);
        continue;
      }
      const name = typeof n.name === 'string' ? n.name.trim() : '';
      const kind = typeof n.kind === 'string' ? n.kind : '';
      if (!name) errors.push(`nets[${i}].name must be a non-empty string`);
      if (!VALID_NET_KINDS.has(kind)) {
        errors.push(`nets[${i}].kind "${kind}" is not in closed net kind enum`);
      }
      if (name && netMap.has(name)) {
        errors.push(`Duplicate net name "${name}"`);
      }
      if (n.styleHint !== undefined && (typeof n.styleHint !== 'string' || !VALID_STYLE_HINTS.has(n.styleHint))) {
        errors.push(`nets[${i}].styleHint "${String(n.styleHint)}" is invalid`);
      }
      const eps = Array.isArray(n.endpoints) ? n.endpoints : [];
      if (eps.length === 0) {
        errors.push(`nets[${i}] ("${name}") must have at least 1 endpoint`);
      } else if (eps.length === 1 && kind !== 'power' && kind !== 'ground') {
        warnings.push(`Net "${name}" has only 1 endpoint (possible dangling stub)`);
      }
      const canonEps: SchIntentEndpoint[] = [];
      const seenEp = new Set<string>();
      for (let j = 0; j < eps.length; j++) {
        const ep = eps[j] as Record<string, unknown>;
        const ref = typeof ep?.ref === 'string' ? ep.ref.trim() : '';
        const pin = typeof ep?.pin === 'string' ? ep.pin.trim() : String(ep?.pin ?? '').trim();
        if (!ref || !pin) {
          errors.push(`nets[${i}].endpoints[${j}] requires non-empty ref and pin`);
          continue;
        }
        const declaredComp = compMap.get(ref);
        if (!declaredComp) {
          errors.push(`nets[${i}] ("${name}") references undeclared component "${ref}"`);
          continue;
        }
        if (declaredComp.pinCount !== undefined && /^\d+$/.test(pin)) {
          const pinNum = Number(pin);
          if (pinNum < 1 || pinNum > declaredComp.pinCount) {
            errors.push(
              `nets[${i}] ("${name}") references pin "${pin}" outside declared pinCount=${declaredComp.pinCount} on "${ref}"`,
            );
            continue;
          }
        }
        const pk = `${ref}.${pin}`;
        if (seenEp.has(pk)) continue;
        seenEp.add(pk);
        const existingNet = pinOwnerNet.get(pk);
        if (existingNet && existingNet !== name) {
          errors.push(`Pin ${pk} is shorted across two different nets: "${existingNet}" and "${name}"`);
        } else {
          pinOwnerNet.set(pk, name);
        }
        canonEps.push({ ref, pin });
      }
      canonEps.sort((a, b) => a.ref.localeCompare(b.ref) || a.pin.localeCompare(b.pin));
      if (name && VALID_NET_KINDS.has(kind) && !netMap.has(name)) {
        netMap.set(name, {
          name,
          kind: kind as SchNetKind,
          endpoints: canonEps,
          ...(typeof n.styleHint === 'string' && VALID_STYLE_HINTS.has(n.styleHint)
            ? { styleHint: n.styleHint as SchStyleHint }
            : {}),
        });
      }
    }
  }

  const canonModules: SchIntentModule[] = [];
  const seenModIds = new Set<string>();
  for (let i = 0; i < rawModules.length; i++) {
    const m = rawModules[i] as Record<string, unknown>;
    const id = typeof m?.id === 'string' ? m.id.trim() : '';
    const role = typeof m?.role === 'string' ? m.role : '';
    if (!id) errors.push(`modules[${i}].id must be non-empty`);
    if (id && seenModIds.has(id)) errors.push(`Duplicate module id "${id}"`);
    if (!VALID_ROLES.has(role)) errors.push(`modules[${i}].role "${role}" is invalid`);
    const comps = Array.isArray(m?.components) ? m.components.map(String) : [];
    for (const r of comps) {
      if (!compMap.has(r)) {
        errors.push(`modules[${i}] ("${id}") references undeclared component "${r}"`);
      }
    }
    if (id && !seenModIds.has(id) && VALID_ROLES.has(role)) {
      seenModIds.add(id);
      canonModules.push({
        id,
        role: role as SchModuleRole,
        ...(typeof m.flowRank === 'number' && Number.isFinite(m.flowRank) ? { flowRank: m.flowRank } : {}),
        components: [...new Set(comps)].sort(),
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const canonical: SchIntentV2 = {
    schema: 'sch.intent/2',
    pageName: (obj.pageName as string).trim(),
    modules: canonModules.sort((a, b) => (a.flowRank ?? 50) - (b.flowRank ?? 50) || a.id.localeCompare(b.id)),
    components: [...compMap.values()].sort((a, b) => a.ref.localeCompare(b.ref)),
    nets: [...netMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    ...(obj.constraints && typeof obj.constraints === 'object'
      ? { constraints: obj.constraints as SchIntentConstraints }
      : {}),
  };

  return { ok: true, errors: [], warnings, canonical };
}

// ============================================================================
// Independent Raw-Primitive Union-Find `MATCH` Electrical Equivalence Verifier
// ============================================================================

export interface RawSchPin {
  ref: string;
  pin: string;
  x: number;
  y: number;
}

export interface RawSchWire {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface RawSchJunction {
  x: number;
  y: number;
}

export interface RawSchLabel {
  name: string;
  x: number;
  y: number;
  kind: 'net_label' | 'power_flag' | 'port';
}

export interface SchematicPrimitivesSnapshot {
  pins: RawSchPin[];
  wires: RawSchWire[];
  junctions: RawSchJunction[];
  labels: RawSchLabel[];
  /** Quantization epsilon in coordinate units (default 0.01 mm / 1e-2). */
  snapEps?: number;
}

export interface SchMatchReport {
  status: 'MATCH' | 'MISMATCH';
  targetNetCount: number;
  actualConnectedComponents: number;
  missingPins: string[];
  opens: Array<{ net: string; splitGroups: string[][] }>;
  shorts: Array<{ mergedNets: string[]; pins: string[] }>;
  unmatchedNamedLabels: Array<{ net: string; observedLabels: string[] }>;
  extraConnectedPins: string[];
}

class UnionFind {
  private parent = new Map<string, string>();

  add(x: string): void {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }

  find(x: string): string {
    this.add(x);
    let r = x;
    while (this.parent.get(r) !== r) {
      r = this.parent.get(r)!;
    }
    let cur = x;
    while (cur !== r) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, r);
      cur = next;
    }
    return r;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent.set(rb, ra);
      else this.parent.set(ra, rb);
    }
  }
}

function pointOnSegmentStrictOrEndpoint(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  eps: number,
): boolean {
  const minX = Math.min(x1, x2) - eps;
  const maxX = Math.max(x1, x2) + eps;
  const minY = Math.min(y1, y2) - eps;
  const maxY = Math.max(y1, y2) + eps;
  if (px < minX || px > maxX || py < minY || py > maxY) return false;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len <= eps) return Math.hypot(px - x1, py - y1) <= eps;
  const dist = Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len;
  return dist <= eps;
}

/**
 * Independent electrical equivalence verifier (zero reliance on compiler net tables).
 * Rules:
 * - Two wires touching at endpoints connect.
 * - Two wires crossing in the interior WITHOUT a junction do NOT connect!
 * - A junction connects every wire passing through its coordinate.
 * - Pins and labels connect to any wire endpoint at their coordinate, OR to any wire passing through
 *   their coordinate (representing explicit pin/label attachment).
 * - Identical label/power_flag/port names connect globally via `LABEL:<name>` virtual nodes.
 */
export function verifySchematicPrimitivesMatch(
  intent: SchIntentV2,
  snap: SchematicPrimitivesSnapshot,
): SchMatchReport {
  const eps = snap.snapEps ?? 0.01;
  const q = (v: number): number => Math.round(v / eps);
  const ptKey = (x: number, y: number): string => `PT:${q(x)},${q(y)}`;

  const uf = new UnionFind();

  // 1. Add every wire segment connecting its two endpoints
  for (const w of snap.wires) {
    const k1 = ptKey(w.x1, w.y1);
    const k2 = ptKey(w.x2, w.y2);
    uf.union(k1, k2);
  }

  // 2. Junctions bond all wires passing through (jx, jy)
  for (const j of snap.junctions) {
    const jk = ptKey(j.x, j.y);
    uf.add(jk);
    for (const w of snap.wires) {
      if (pointOnSegmentStrictOrEndpoint(j.x, j.y, w.x1, w.y1, w.x2, w.y2, eps * 1.5)) {
        uf.union(jk, ptKey(w.x1, w.y1));
      }
    }
  }

  // 3. Labels connect to their geometric point, any wire passing through them, AND global net name
  const labelNamesByNode = new Map<string, Set<string>>();
  for (const lb of snap.labels) {
    const pk = ptKey(lb.x, lb.y);
    const lk = `LABEL:${lb.name.trim()}`;
    uf.union(pk, lk);
    for (const w of snap.wires) {
      if (pointOnSegmentStrictOrEndpoint(lb.x, lb.y, w.x1, w.y1, w.x2, w.y2, eps * 1.5)) {
        uf.union(pk, ptKey(w.x1, w.y1));
      }
    }
    if (!labelNamesByNode.has(pk)) labelNamesByNode.set(pk, new Set());
    labelNamesByNode.get(pk)!.add(lb.name.trim());
  }

  // 4. Pins connect to their geometric point AND any wire endpoint / touching wire at that pin
  const pinPointKey = new Map<string, string>();
  for (const p of snap.pins) {
    const pinId = `${p.ref.trim()}.${p.pin.trim()}`;
    const pk = ptKey(p.x, p.y);
    uf.add(pk);
    for (const w of snap.wires) {
      const atEnd =
        Math.hypot(p.x - w.x1, p.y - w.y1) <= eps * 1.5 ||
        Math.hypot(p.x - w.x2, p.y - w.y2) <= eps * 1.5;
      if (atEnd) {
        uf.union(pk, ptKey(w.x1, w.y1));
      }
    }
    pinPointKey.set(pinId, pk);
  }

  // Group all physical pins & labels by Union-Find root
  const rootToPins = new Map<string, string[]>();
  const rootToLabels = new Map<string, Set<string>>();
  for (const [pinId, pk] of pinPointKey.entries()) {
    const r = uf.find(pk);
    if (!rootToPins.has(r)) rootToPins.set(r, []);
    rootToPins.get(r)!.push(pinId);
  }
  for (const [pk, names] of labelNamesByNode.entries()) {
    const r = uf.find(pk);
    if (!rootToLabels.has(r)) rootToLabels.set(r, new Set());
    for (const n of names) rootToLabels.get(r)!.add(n);
  }

  // Map intended pin -> intended net
  const targetPinToNet = new Map<string, string>();
  for (const net of intent.nets) {
    for (const ep of net.endpoints) {
      targetPinToNet.set(`${ep.ref}.${ep.pin}`, net.name);
    }
  }

  const missingPins: string[] = [];
  const opens: Array<{ net: string; splitGroups: string[][] }> = [];
  const unmatchedNamedLabels: Array<{ net: string; observedLabels: string[] }> = [];

  for (const net of intent.nets) {
    const byRoot = new Map<string, string[]>();
    const observedLabels = new Set<string>();
    for (const ep of net.endpoints) {
      const pid = `${ep.ref}.${ep.pin}`;
      const pk = pinPointKey.get(pid);
      if (!pk) {
        missingPins.push(pid);
        continue;
      }
      const r = uf.find(pk);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r)!.push(pid);
      const lbs = rootToLabels.get(r);
      if (lbs) for (const l of lbs) observedLabels.add(l);
    }
    if (byRoot.size > 1) {
      opens.push({
        net: net.name,
        splitGroups: [...byRoot.values()].map((g) => g.sort()),
      });
    }
    // If physical schematic placed explicit net labels on this net, they must match the intended net name
    if (observedLabels.size > 0 && !observedLabels.has(net.name)) {
      unmatchedNamedLabels.push({
        net: net.name,
        observedLabels: [...observedLabels].sort(),
      });
    }
  }

  // Check shorts (multiple distinct intended nets merged into 1 physical Union-Find root)
  // and extra unintended pins connected into an intended net.
  const shorts: Array<{ mergedNets: string[]; pins: string[] }> = [];
  const extraConnectedPins: string[] = [];

  for (const [root, pins] of rootToPins.entries()) {
    const netsInRoot = new Set<string>();
    const undeclaredInRoot: string[] = [];
    for (const pid of pins) {
      const tn = targetPinToNet.get(pid);
      if (tn) netsInRoot.add(tn);
      else undeclaredInRoot.push(pid);
    }
    if (netsInRoot.size > 1) {
      shorts.push({
        mergedNets: [...netsInRoot].sort(),
        pins: [...pins].sort(),
      });
    }
    if (netsInRoot.size >= 1 && undeclaredInRoot.length > 0) {
      extraConnectedPins.push(...undeclaredInRoot.sort());
    }
    // Also check if two different explicit labels are shorted together on the same root
    const lbs = rootToLabels.get(root);
    if (lbs && lbs.size > 1 && netsInRoot.size <= 1) {
      shorts.push({
        mergedNets: [...lbs].sort(),
        pins: [...pins].sort(),
      });
    }
  }

  const isMatch =
    missingPins.length === 0 &&
    opens.length === 0 &&
    shorts.length === 0 &&
    unmatchedNamedLabels.length === 0 &&
    extraConnectedPins.length === 0;

  return {
    status: isMatch ? 'MATCH' : 'MISMATCH',
    targetNetCount: intent.nets.length,
    actualConnectedComponents: rootToPins.size,
    missingPins: [...new Set(missingPins)].sort(),
    opens,
    shorts,
    unmatchedNamedLabels,
    extraConnectedPins: [...new Set(extraConnectedPins)].sort(),
  };
}

// ============================================================================
// Read-Only `sch.review/2` VLM Aesthetic Whitelist Gate (OmniSch Safety Rule)
// ============================================================================

export type SchReviewCategory =
  | 'label_overlap'
  | 'text_collision'
  | 'wire_crossing_dense'
  | 'flow_direction_reversed'
  | 'power_rail_inverted'
  | 'whitespace_imbalance'
  | 'crowded_pin_fanout'
  | 'annotation_clipping';

export type SchReviewAction =
  | 'nudge_label'
  | 'reroute_visual_wire'
  | 'increase_block_gap'
  | 'flip_visual_flow'
  | 'split_subsheet_hint'
  | 'realign_power_flag';

export interface SchReviewFinding {
  category: SchReviewCategory;
  severity: 'low' | 'medium' | 'high';
  suggestedAction: SchReviewAction;
  targetRefs?: string[];
  description: string;
}

export interface SchReviewV2 {
  schema: 'sch.review/2';
  readOnly: true;
  overallReadabilityScore: number; // 1.0..5.0
  findings: SchReviewFinding[];
}

export interface SchReviewValidationResult {
  ok: boolean;
  blockedElectricalMutation: boolean;
  errors: string[];
}

const ALLOWED_REVIEW_CATEGORIES = new Set<string>([
  'label_overlap',
  'text_collision',
  'wire_crossing_dense',
  'flow_direction_reversed',
  'power_rail_inverted',
  'whitespace_imbalance',
  'crowded_pin_fanout',
  'annotation_clipping',
]);

const ALLOWED_REVIEW_ACTIONS = new Set<string>([
  'nudge_label',
  'reroute_visual_wire',
  'increase_block_gap',
  'flip_visual_flow',
  'split_subsheet_hint',
  'realign_power_flag',
]);

const FORBIDDEN_ELECTRICAL_KEYWORDS =
  /\b(add_wire|remove_wire|delete_wire|rename_net|swap_pin|short_net|disconnect_pin|delete_component|change_value|modify_netlist|net_edit)\b/i;

/**
 * Strictly enforce that VLM visual review (`sch.review/2`) remains read-only aesthetic feedback
 * and NEVER emits electrical / netlist edits (OmniSch visual Net F1 = 0.274 safety guardrail).
 */
export function validateSchReviewV2(raw: unknown): SchReviewValidationResult {
  const errors: string[] = [];
  let blockedElectricalMutation = false;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, blockedElectricalMutation: false, errors: ['sch.review/2 must be an object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'sch.review/2') {
    errors.push(`Expected schema "sch.review/2", got ${JSON.stringify(obj.schema)}`);
  }
  if (obj.readOnly !== true) {
    blockedElectricalMutation = true;
    errors.push('ELECTRICAL_MUTATION_FORBIDDEN: sch.review/2 must explicitly declare readOnly: true');
  }
  if ('netEdits' in obj || 'wirePatches' in obj || 'componentMutations' in obj) {
    blockedElectricalMutation = true;
    errors.push('ELECTRICAL_MUTATION_FORBIDDEN: sch.review/2 cannot contain netEdits/wirePatches/componentMutations');
  }
  const score = obj.overallReadabilityScore;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 1 || score > 5) {
    errors.push('overallReadabilityScore must be a finite number in [1, 5]');
  }

  const findings = Array.isArray(obj.findings) ? obj.findings : null;
  if (!findings) {
    errors.push('findings must be an array');
  } else {
    for (let i = 0; i < findings.length; i++) {
      const f = findings[i] as Record<string, unknown>;
      const cat = typeof f?.category === 'string' ? f.category : '';
      const act = typeof f?.suggestedAction === 'string' ? f.suggestedAction : '';
      if (!ALLOWED_REVIEW_CATEGORIES.has(cat)) {
        if (FORBIDDEN_ELECTRICAL_KEYWORDS.test(cat)) blockedElectricalMutation = true;
        errors.push(`findings[${i}].category "${cat}" is outside the read-only aesthetic whitelist`);
      }
      if (!ALLOWED_REVIEW_ACTIONS.has(act)) {
        if (FORBIDDEN_ELECTRICAL_KEYWORDS.test(act)) blockedElectricalMutation = true;
        errors.push(`findings[${i}].suggestedAction "${act}" is outside the read-only action whitelist`);
      }
      if (f && ('newNetName' in f || 'newValue' in f || 'pinSwap' in f)) {
        blockedElectricalMutation = true;
        errors.push(`ELECTRICAL_MUTATION_FORBIDDEN: findings[${i}] carries forbidden electrical mutation field`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    blockedElectricalMutation,
    errors,
  };
}
