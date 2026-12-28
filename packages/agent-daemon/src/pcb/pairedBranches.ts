import { anchorExit } from './placementQuality.js';
import { canTurn } from './pose.js';
import { GRID, type Body, type Pin } from './scene.js';
import { common, type SignalIndex } from './signalPaths.js';
import type { PointNm, ProposedMove } from './peripheralTypes.js';
import type { BoundsNm } from './padBounds.js';

export type Lane = { ref: string; points: PointNm[] };
export type PairChannel = { lanes: Lane[]; bridge?: { ref: string; bounds: BoundsNm } };
export type Member = Pick<ProposedMove, 'id' | 'ref' | 'net'>;
export type Leg<T> = { body: Body; move: T; pad: Pin; input: Pin; output: Pin; next: Body; end: Pin };
export type Pair<T> = { legs: Leg<T>[]; bridge?: Body };

const distance = (p: PointNm, q: PointNm) => Math.hypot(p.xNm - q.xNm, p.yNm - q.yNm);
const span = (b: BoundsNm) => [b.maxXNm - b.minXNm, b.maxYNm - b.minYNm].sort((a, b) => a - b);
const cap = (c: Body) => /^C\d+$/i.test(c.ref) && c.pins.length === 2 && c.addIntoBom === true;
const same = (a: Body, b: Body) =>
  !!a.name &&
  a.name === b.name &&
  span(a.bounds).every((d, i) => Math.abs(d - span(b.bounds)[i]) <= 2);

// Evidence from the PCB netlist only. Never infer a short across a capacitor,
// grant ownership of its pads or interpret a +/- suffix alone as a pair.
export function pairedBranches<T extends Member>(
  contacts: SignalIndex,
  bodies: Map<string, Body>,
  members: T[],
  anchor: Body,
): Pair<T>[] {
  if (anchor.addIntoBom !== true) return [];
  const candidates = new Map<string, Leg<T>[]>();
  const refs = new Map<string, number>();
  for (const body of bodies.values()) {
    const key = body.ref.toUpperCase();
    refs.set(key, (refs.get(key) ?? 0) + 1);
  }
  const unique = (c: Body) => refs.get(c.ref.toUpperCase()) === 1;
  for (const move of members) {
    const suffix = move.net.match(/^(.+)([+-]|_[PN])$/);
    if (!/^R\d+$/i.test(move.ref) || !suffix) continue;
    const body = bodies.get(move.id)!;
    if (!canTurn(body) || body.addIntoBom !== true || !unique(body)) continue;
    const pad = anchor.pins.find((p) => p.net === move.net)!;
    const input = body.pins.find((p) => p.net === move.net)!;
    const output = body.pins.find((p) => p !== input)!;
    const peers = contacts.get(output.net)?.filter((e) => e.body !== body);
    if (
      !output.net ||
      common.test(output.net) ||
      peers?.length !== 1 ||
      !cap(peers[0].body) ||
      !unique(peers[0].body) ||
      peers[0].body === anchor ||
      peers[0].body.layer !== body.layer ||
      members.some((m) => m.id === peers[0].body.id)
    ) {
      continue;
    }
    const { body: next, pin: end } = peers[0];
    const tail = next.pins.find((p) => p !== end)!.net;
    if (!tail || common.test(tail) || anchor.pins.some((p) => p.net === tail)) continue;
    const key = JSON.stringify([suffix[1], suffix[2].length]);
    const list = candidates.get(key) ?? [];
    list.push({ move, body, pad, input, output, next, end });
    candidates.set(key, list);
  }
  const result: Pair<T>[] = [];
  for (const legs of candidates.values()) {
    if (legs.length !== 2) continue;
    const [a, b] = legs;
    const tails = legs.map((l) => l.next.pins.find((p) => p !== l.end)!.net);
    if (tails[0] === tails[1] || tails.some((n) => legs.some((l) => l.pad.net === n || l.output.net === n))) {
      continue;
    }
    if (
      a.pad.net === b.pad.net ||
      a.next === b.next ||
      a.output.net === b.output.net ||
      !same(a.body, b.body) ||
      !same(a.next, b.next)
    ) {
      continue;
    }
    const n = anchorExit(a.pad, anchor.bounds);
    const m = anchorExit(b.pad, anchor.bounds);
    const pitch = distance(a.pad, b.pad);
    if (
      n.x !== m.x ||
      n.y !== m.y ||
      Math.abs(n.depth - m.depth) > GRID ||
      pitch < 300_000 ||
      pitch > 1_500_000 ||
      n.depth > 1_500_000
    ) {
      continue;
    }
    const along = (p: PointNm) => n.x * p.yNm - n.y * p.xNm;
    const lo = Math.min(along(a.pad), along(b.pad));
    const hi = Math.max(along(a.pad), along(b.pad));
    if (
      anchor.pins.some(
        (p) =>
          p !== a.pad &&
          p !== b.pad &&
          along(p) > lo &&
          along(p) < hi &&
          Math.abs((p.xNm - a.pad.xNm) * n.x + (p.yNm - a.pad.yNm) * n.y) < pitch,
      )
    ) {
      continue;
    }
    const branches = legs.map((l) =>
      (contacts.get(l.pad.net) ?? []).filter((e) => e.body !== anchor && e.body !== l.body),
    );
    const bridge = branches[0][0]?.body;
    if (
      branches.some((list) => list.length) &&
      (!bridge || !cap(bridge) || !unique(bridge) || branches.some((list) => list.length !== 1 || list[0].body !== bridge))
    ) {
      continue;
    }
    result.push({ legs: legs.sort((l, r) => along(l.pad) - along(r.pad)), bridge });
  }
  return result;
}
