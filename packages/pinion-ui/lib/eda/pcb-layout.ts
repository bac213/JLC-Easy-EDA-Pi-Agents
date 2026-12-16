export type Box = { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number };
export type Part = { ref: string; name?: string; dnp?: boolean; bounds: Box; frame?: Box; pads: Box[] };
export type Move = Part & { from?: number; to?: number; net: string; pin: string; target: string; mm: number; x: number; y: number; tx: number; ty: number;
  rotatable?:boolean; rotation?:number; padNets?:string[] };
type Turn=90|180|270;
type SingleEdit =
  | {kind:"move";ref:string;rightMm:number;upMm:number;turn?:Turn}
  | {kind:"rotate";ref:string;turn:Turn}
  | {kind:"swap";ref:string;peer:string;turn?:Turn};
type AgentEdit=SingleEdit|{kind:"batch";edits:SingleEdit[]};
export type PlacementEdit = AgentEdit
  | {kind:"undo"|"reset"};
export function dragEdit(moves:Pick<Move,"ref"|"bounds">[],ref:string,dx:number,dy:number,turn:0|Turn,moveOnly=false):PlacementEdit {
  const {bounds:b}=moves.find(m=>m.ref===ref)!;
  const x=(b.minXNm+b.maxXNm)/2+dx,y=(b.minYNm+b.maxYNm)/2+dy;
  const peer=!moveOnly && moves.find(m=>{
    const r=m.bounds;
    return m.ref!==ref && Math.abs(2*x-r.minXNm-r.maxXNm)<.7*(r.maxXNm-r.minXNm)
      && Math.abs(2*y-r.minYNm-r.maxYNm)<.7*(r.maxYNm-r.minYNm);
  });
  const rotate=turn?{turn}:{};
  return peer?{kind:"swap",ref,peer:peer.ref,...rotate}:
    {kind:"move",ref,rightMm:Math.round(dx)/1e6,upMm:Math.round(dy)/1e6,...rotate};
}
type Priority = {ref:string;source:"rule"|"advisor";reason:string;met:boolean};
const directions={left:"左",right:"右",top:"上",bottom:"下"};
type Direction=keyof typeof directions;
type Point={xNm:number;yNm:number};
export type RouteGuide={kind:"exit"|"local";ref:string;pin:string;net:string;points:Point[];reason?:string};
export function routeSummary(routes:RouteGuide[]) {
  function total(kind:RouteGuide["kind"]) {
    const group=routes.filter(r=>r.kind===kind);
    return group.filter(r=>!r.reason).length+"/"+group.length;
  }
  return "局部 "+total("local")+" · 外引 "+total("exit");
}
type Feed={ref:string;pin:string;rail:string;side?:Direction;start?:Point;end?:Point;preferred?:Direction;reason?:string};
export function feedLabel(f:Feed) {
  const actual=f.side?"向"+directions[f.side]+"引出":"出口待复核";
  const hint=f.preferred?" · 模型建议向"+directions[f.preferred]:"";
  return f.ref+"."+f.pin+" · "+f.rail+" · "+actual+hint;
}
export function priorityLabel({source,met}:Pick<Priority,"source"|"met">) {
  return [source==="advisor"?"模型建议":"规则优先",met?"就近无遮挡":"优先位未满足"].join(" · ");
}
type PairGuides = {
  routes?:RouteGuide[];
  feeds?:Feed[];
  priorities?: Priority[];
  channels?: {lanes: {ref:string;points:{xNm:number;yNm:number}[]}[]; bridge?:{ref:string;bounds:Box}}[];
  unresolved?: string[][];
};
export function poseLabel({unresolved,feeds,routes}:PairGuides) {
  return unresolved?.length || feeds?.some(f=>!f.side) || routes?.some(r=>r.reason) ? "待复核姿态" : "推荐姿态";
}
export function pairNotes({channels,unresolved}: PairGuides) {
  return [
    ...(channels ?? []).map(({lanes,bridge})=>lanes.map(l=>l.ref).join(" / ")+" 成组引出示意"+(bridge?" · "+bridge.ref+" 仅预留":"")),
    ...(unresolved ?? []).map(refs=>refs.join(" / ")+" 未找到成组通道，请检查摆放"),
  ];
}
export type Review = PairGuides & { silkDeferred?: boolean; crop: Box; board: Box; anchor: Part; moves: Move[]; obstacles: Box[];
  assembly?: {ref:string;edges:number[];bounds?:Box}[];
  access?:{affected:{pin:string;net:string;x:number;y:number;tx:number;ty:number}[];crossings:number;blocked:string[]};
  skipped: {ref: string; reason: string}[]; edge: number; gap: number };
export function editWarnings(r:PairGuides & Pick<Review,"access">) {
  const pins=r.access?.affected.map(p=>p.pin+" "+p.net)??[];
  const pairs=r.unresolved?.map(refs=>refs.join("/"))??[];
  const priority=r.priorities?.filter(p=>!p.met).map(p=>p.ref)??[];
  const feeds=r.feeds?.filter(f=>!f.side).map(f=>f.ref+"."+f.pin)??[];
  const missed=r.routes?.filter(v=>v.reason).map(v=>v.ref+"."+v.pin+" "+v.net+"（"+v.reason+"）")??[];
  return [missed.length?"引线待复核 · "+missed.join("、"):"",
    pins.length && !r.routes?"邻脚直出受阻 · "+pins.join("、"):"",
    pairs.length?"通道待复核 · "+pairs.join("、"):"",
    priority.length?"优先位未满足 · "+priority.join("、"):"",
    feeds.length?"供电入口受阻 · "+feeds.join("、"):""].filter(Boolean).join("。");
}
type Endpoint = { ref: string; pin: string; name?: string; net: string; dnp?: boolean };
type SignalPath = { via: { ref: string; name?: string; net: string }[]; ref: string; pin: string; name?: string };
type SignalRole = {kind:"series"} | {kind:"shunt"|"bias"|"feed";rail:string} | {kind:"bypass";via:string;rail:string};
type SignalGroup = {kind?:"shunt";net:string;refs:string[]} |
  {kind:"pair";net:string;refs:string[];next:string[];bridge?:string};
export type Ownership = { ref: string; name?: string; dnp?: boolean; endpoints?: Endpoint[]; paths?: SignalPath[]; incomplete?: boolean; verifiedBrief?: boolean; role?: SignalRole;
  net: string; target: string; other: string; peers: string[]; ask: boolean; active: boolean };
export type Scope = { single: boolean; outline: boolean; overLimit: boolean; links: Ownership[]; groups?: SignalGroup[] };
export function groupLabel(group: SignalGroup) {
  return group.kind==="pair" ? `${group.net} · 对称支路` : group.net;
}
export function roleLabel(role?: SignalRole) {
  switch (role?.kind) {
    case "series": return "串联电阻";
    case "shunt": return `对地电容 · 接 ${role.rail}`;
    case "bias": return `偏置候选 · 接 ${role.rail}`;
    case "feed": return `供电串阻候选 · 接 ${role.rail}`;
    case "bypass": return `去耦候选 · 经 ${role.via} 接 ${role.rail}`;
    default: return "";
  }
}
export function ownershipEndpoints(link: Ownership) {
  if (!link.endpoints) return link.peers.map(text=>`其他端点 ${text}`);
  const rows=link.endpoints.map(p=>`${p.net === link.other ? "对端" : "同网"} ${p.ref}.${p.pin} · ${p.name || "名称未填"}${p.dnp ? " · DNP（不加入 BOM）" : ""}`);
  for (const p of link.paths ?? []) {
    const via=p.via.map(v=>`${v.ref}${v.name ? `（${v.name}）` : ""} · ${v.net}`).join(" → ");
    rows.push(`经 ${via} → ${p.ref}.${p.pin} · ${p.name || "名称未填"}`);
  }
  if (link.incomplete) rows.push("信号路径未完全核实，请人工判断");
  return rows;
}
export function ownershipRows(links: Ownership[]) {
  const order = new Intl.Collator("en", {numeric:true});
  return [...links].sort((a,b)=>Number(b.ask)-Number(a.ask) || order.compare(a.target,b.target) || order.compare(a.ref,b.ref));
}
type Relief = { ref:string; pins:{number:string;net:string}[]; deltaNm:number; ground?:boolean; before:Review };
export function reliefLabel({pins,deltaNm,ground}:Relief) {
  const names=pins.map(p=>p.number+" · "+p.net).join("、");
  return [names && "给 "+names+" 留出直出空间",ground && "避开与邻近地脚的直线交叉",
    "脚距 "+(deltaNm>0?"+":"")+(deltaNm/1e6).toFixed(2)+" mm"].filter(Boolean).join("，");
}
export type BriefEvidenceItem = {
  id: string; ref: string; pin?: string; pinName?: string; net: string;
  summary: string; source: "contract" | "schematic" | "pcb" | "inferred"; verified: boolean; gapHint?: string;
};
export type PersistedConstraintsPayload = {
  lockedRefs: { ref: string; source: "human" | "circuit" | "agent"; reason?: string }[];
  protectedExits: { ref: string; pin: string; net: string; preferred_dir?: string; source: "human" | "circuit" | "agent"; reason?: string }[];
  priorityTargets: { ref: string; target_ic: string; target_pin?: string; source: "human" | "circuit" | "agent"; reason?: string }[];
};
export type ChatProposalCopperSummary = {
  proposedCount: number;
  unsupportedCount: number;
  exits: number;
  unresolvedExits: number;
  proposedNets: string[];
  widthMm: number;
  checkedAt: number;
};
export type ChatPcbProposalItem = {
  id: string;
  session: string;
  ticket: string;
  anchorRef: string;
  createdAt: number;
  expiresAt: number;
  kind: "inspection" | "trial_edit";
  summary: string;
  reason?: string;
  edit?: AgentEdit;
  edits?: AgentEdit[];
  stepCount?: number;
  sourceSessionId?: string;
  pendingCollisionsCount?: number;
  readyToAdopt?: boolean;
  copperSummary?: ChatProposalCopperSummary;
  metricsDiff?: { badges: string[] };
  warning?: string;
  degradations: { code: string; severity: "blocker" | "warn"; summary: string }[];
};
export type PcbLayoutSessionStep = {
  tool: string;
  status: "done" | "error" | "running";
  detail?: string;
};
export type PcbLayoutSessionState = {
  sessionId: string;
  sessionName: string;
  sessionUrl: string;
  model: string;
  starting?: boolean;
  isStreaming: boolean;
  toolCalls: number;
  lastToolName?: string | null;
  lastAssistantText?: string;
  fullAssistantText?: string;
  steps?: PcbLayoutSessionStep[];
  error?: string | null;
};
export type Approval = { scope?: Scope; ticket: string | null; expires: number; review: Review; translation?: Review; relief?:Relief; pcb: string;
  clearanceChange?: {warning:string}; briefEvidence?: BriefEvidenceItem[]; persistedConstraints?: PersistedConstraintsPayload;
  layoutMode?: "relaxed" | "compact";
  relaxedMetrics?: { crossings: number; blockedExits: number; crowdedPairs: number; totalWireMm: number; durationMs: number };
  editDepth?:number; historyLocks?:string[]; restoredBefore?:boolean; trial?:true };
export type Choice = "best" | "translation" | "before";
type Metrics={missed:number;crossings:number;blocked:number;affected:number;localMm:number;bends:number;unresolved:number};
type AgentProposal={edit:AgentEdit;review:Review;reason:string;metrics:Metrics;warning?:string};
export type AgentReport={
  model:string;summary:string;baseline:Metrics;
  attempts:{edit:AgentEdit;status:string;reason:string;metrics?:Metrics}[];
  proposed?:AgentProposal;
  alternatives?:AgentProposal[];
};
export function trialChoices(report?:AgentReport) {
  return report?.proposed ? [report.proposed,...(report.alternatives??[])] : [];
}
export function agentEditLabel(e:AgentEdit):string{
  if(e.kind==="batch")return e.edits.map(agentEditLabel).join("；");
  const turn=e.turn?"旋转 "+e.turn+"°":"";
  const action=e.kind==="swap"?"与 "+e.peer+" 交换":e.kind==="move"?
    [e.rightMm && (e.rightMm>0?"右":"左")+Math.abs(e.rightMm)+" mm",
      e.upMm && (e.upMm>0?"上":"下")+Math.abs(e.upMm)+" mm"].filter(Boolean).join(" "):"";
  return [e.ref,action,turn].filter(Boolean).join(" ");
}
export function chooseReview(data: Approval, choice: Choice) {
  if(choice==="before" && data.relief) return data.relief.before;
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
