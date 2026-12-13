export type Box = { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number };
export type Part = { ref: string; name?: string; bounds: Box; frame?: Box; pads: Box[] };
export type Move = Part & { from?: number; to?: number; net: string; pin: string; target: string; mm: number; x: number; y: number; tx: number; ty: number };
export type Review = { silkDeferred?: boolean; crop: Box; board: Box; anchor: Part; moves: Move[]; obstacles: Box[];
  skipped: {ref: string; reason: string}[]; edge: number; gap: number };
type Endpoint = { ref: string; pin: string; name?: string; net: string };
export type Ownership = { ref: string; name?: string; endpoints?: Endpoint[]; net: string; target: string; other: string; peers: string[]; ask: boolean; active: boolean };
export type Scope = { single: boolean; outline: boolean; overLimit: boolean; links: Ownership[] };
export function ownershipEndpoints(link: Ownership) {
  if (!link.endpoints) return link.peers.map(text=>`其他端点 ${text}`);
  return link.endpoints.map(p=>`${p.net === link.other ? "对端" : "同网"} ${p.ref}.${p.pin} · ${p.name || "名称未填"}`);
}
export function ownershipRows(links: Ownership[]) {
  const order = new Intl.Collator("en", {numeric:true});
  return [...links].sort((a,b)=>Number(b.ask)-Number(a.ask) || order.compare(a.target,b.target) || order.compare(a.ref,b.ref));
}
export type Approval = { scope?: Scope; ticket: string | null; expires: number; review: Review; translation?: Review; pcb: string };
export type Choice = "best" | "translation";
export function chooseReview(data: Approval, choice: Choice) {
  return choice === "translation" && data.translation ? data.translation : data.review;
}
export type Session = { id: string; title: string };

// Label the footprint in spare vertical space when possible. This is an overlay,
// not a reconstruction of silkscreen glyphs or an input to collision checking.
export function footprintView({ frame, bounds, pads }: Part) {
  if (!frame) return { frame, label: bounds };
  // Two horizontal pads: keep UI text above the flyline, inside the frame.
  if (pads.length === 2 && Math.abs(pads[0].minXNm + pads[0].maxXNm - pads[1].minXNm - pads[1].maxXNm) >
      Math.abs(pads[0].minYNm + pads[0].maxYNm - pads[1].minYNm - pads[1].maxYNm)) {
    return { frame, label: { ...frame, minYNm: frame.maxYNm - (frame.maxYNm - frame.minYNm) * .44 } };
  }
  const above = bounds.maxYNm - frame.maxYNm;
  const below = frame.minYNm - bounds.minYNm;
  const threshold = (frame.maxYNm - frame.minYNm) * .35;
  let label = frame;
  if (above >= threshold && above >= below) {
    label = { ...frame, minYNm: frame.maxYNm, maxYNm: bounds.maxYNm };
  } else if (below >= threshold) {
    label = { ...frame, minYNm: bounds.minYNm, maxYNm: frame.minYNm };
  }
  return { frame, label };
}
