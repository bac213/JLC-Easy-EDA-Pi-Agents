import { roundHalf, type BBox, type Point2D } from '../edaGeometry.js';
import type { ParsedNetlist } from '../edaInspectService.js';

// ============================================================================
// Basic Helpers
// ============================================================================

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

export function snapGrid(n: number, grid = 5): number {
  if (!Number.isFinite(n)) return 0;
  return roundHalf(Math.round(n / grid) * grid);
}

export const AUTO_NET_RE = /^\$\d+N\d+$/i;
export const INTENTIONAL_SINGLE_PIN_RE = /^(NC|N\/C|DNC|TP\d*|TEST|UNCONNECTED|FLOAT)/i;

/** Shift a raw EasyEDA wire/polygon `line` coordinate array by (dx, dy) preserving nesting */
export function shiftWireLine(line: unknown, dx: number, dy: number): unknown {
  if (!Array.isArray(line)) return line;
  if (line.length === 0) return [];
  if (typeof line[0] === 'number') {
    const nums = line as number[];
    const out: number[] = [];
    for (let i = 0; i < nums.length; i += 2) {
      if (i + 1 < nums.length) {
        out.push(roundHalf(nums[i] + dx), roundHalf(nums[i + 1] + dy));
      } else {
        out.push(nums[i]);
      }
    }
    return out;
  }
  return (line as unknown[]).map((sub) => shiftWireLine(sub, dx, dy));
}

export function segmentListBBox(segs: Array<[Point2D, Point2D]>): BBox | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [a, b] of segs) {
    minX = Math.min(minX, a.x, b.x);
    minY = Math.min(minY, a.y, b.y);
    maxX = Math.max(maxX, a.x, b.x);
    maxY = Math.max(maxY, a.y, b.y);
  }
  if (!Number.isFinite(minX)) return undefined;
  return {
    minX: roundHalf(minX),
    minY: roundHalf(minY),
    maxX: roundHalf(maxX),
    maxY: roundHalf(maxY),
  };
}

export function shiftBBox(b: BBox, dx: number, dy: number): BBox {
  return {
    minX: roundHalf(b.minX + dx),
    minY: roundHalf(b.minY + dy),
    maxX: roundHalf(b.maxX + dx),
    maxY: roundHalf(b.maxY + dy),
  };
}

export function levenshteinDistance(a: string, b: string): number {
  const s = a.toUpperCase();
  const t = b.toUpperCase();
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

export function findSimilarNetName(
  target: string,
  candidates: string[],
  maxDist = 2,
): string | undefined {
  const up = target.trim().toUpperCase();
  if (!up || up.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = maxDist + 1;
  for (const cand of candidates) {
    const cu = cand.trim().toUpperCase();
    if (!cu || cu === up || AUTO_NET_RE.test(cu)) continue;
    if (Math.abs(cu.length - up.length) > maxDist) continue;
    const d = levenshteinDistance(up, cu);
    if (d > 0 && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

// ============================================================================
// Netlist Invariance Fingerprint & Diff
// ============================================================================

export interface PinConnectivityEntry {
  explicitNet: string | null;
  peers: string[]; // Canonical sorted list of all REF.PIN in this net
}

export interface NetlistFingerprint {
  /** key = "REF.PIN" (upper-cased) -> connectivity entry */
  pins: Record<string, PinConnectivityEntry>;
  componentCount: number;
}

export interface NetlistDiffResult {
  equivalent: boolean;
  disconnected: Array<{ pin: string; beforePeers: string[]; afterPeers: string[] }>;
  shorted: Array<{ pin: string; addedPeers: string[] }>;
  renamedExplicitNets: Array<{ pin: string; beforeNet: string | null; afterNet: string | null }>;
  missingPins: string[];
  addedPins: string[];
}

export function computeNetlistFingerprint(netlist: ParsedNetlist): NetlistFingerprint {
  const pins: Record<string, PinConnectivityEntry> = {};
  const netMembers = new Map<string, string[]>();

  for (const comp of netlist.components) {
    const des = comp.designator.trim().toUpperCase();
    for (const p of comp.pins) {
      const key = `${des}.${p.number.trim().toUpperCase()}`;
      const net = p.net.trim();
      if (net) {
        let arr = netMembers.get(net);
        if (!arr) {
          arr = [];
          netMembers.set(net, arr);
        }
        arr.push(key);
      }
    }
  }
  for (const arr of netMembers.values()) {
    arr.sort();
  }

  for (const comp of netlist.components) {
    const des = comp.designator.trim().toUpperCase();
    for (const p of comp.pins) {
      const key = `${des}.${p.number.trim().toUpperCase()}`;
      const net = p.net.trim();
      const explicitNet = net && !AUTO_NET_RE.test(net) ? net.toUpperCase() : null;
      const peers = net ? (netMembers.get(net) ?? [key]) : [key];
      pins[key] = { explicitNet, peers };
    }
  }

  return { pins, componentCount: netlist.components.length };
}

export function diffNetlistFingerprints(
  before: NetlistFingerprint,
  after: NetlistFingerprint,
): NetlistDiffResult {
  const disconnected: NetlistDiffResult['disconnected'] = [];
  const shorted: NetlistDiffResult['shorted'] = [];
  const renamedExplicitNets: NetlistDiffResult['renamedExplicitNets'] = [];
  const missingPins: string[] = [];
  const addedPins: string[] = [];

  for (const [pin, bEntry] of Object.entries(before.pins)) {
    const aEntry = after.pins[pin];
    if (!aEntry) {
      missingPins.push(pin);
      continue;
    }
    const bSet = new Set(bEntry.peers);
    const aSet = new Set(aEntry.peers);
    const lost = bEntry.peers.filter((p) => !aSet.has(p));
    const gained = aEntry.peers.filter((p) => !bSet.has(p));
    if (lost.length > 0) {
      disconnected.push({ pin, beforePeers: bEntry.peers, afterPeers: aEntry.peers });
    }
    if (gained.length > 0) {
      shorted.push({ pin, addedPeers: gained });
    }
    if (bEntry.explicitNet !== aEntry.explicitNet) {
      renamedExplicitNets.push({
        pin,
        beforeNet: bEntry.explicitNet,
        afterNet: aEntry.explicitNet,
      });
    }
  }

  for (const pin of Object.keys(after.pins)) {
    if (!(pin in before.pins)) addedPins.push(pin);
  }

  const equivalent =
    disconnected.length === 0 &&
    shorted.length === 0 &&
    renamedExplicitNets.length === 0 &&
    missingPins.length === 0 &&
    addedPins.length === 0;

  return {
    equivalent,
    disconnected,
    shorted,
    renamedExplicitNets,
    missingPins,
    addedPins,
  };
}
