"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, BoxSelect, Check, CircleAlert, Cpu, Crosshair, Focus, Layers, LoaderCircle, LockKeyhole, Minus, Plus, RefreshCw, Route, Scan } from "lucide-react";
import styles from "./review.module.css";

import { pinion } from "@/lib/client";
import { chooseReview, footprintView, ownershipEndpoints, ownershipRows, type Choice, type Approval, type Box, type Part, type Review, type Session } from "@/lib/eda/pcb-layout";

const layout = pinion.eda.pcbLayout;
type Stage = "reading" | "choose" | "ready" | "writing" | "done" | "error" | "expired" | "cancelled";
const width = (b: Box) => b.maxXNm - b.minXNm;
const height = (b: Box) => b.maxYNm - b.minYNm;
// SVG engines clamp huge font sizes; use 100 drawing units per mm, not nm.
const unit = (nm: number) => nm / 10_000;
function rect(b: Box) { return { x: unit(b.minXNm), y: unit(-b.maxYNm), width: unit(width(b)), height: unit(height(b)) }; }

function Footprint({ part, anchor = false, occupancy }: { part: Part; anchor?: boolean; occupancy: boolean }) {
  const { frame, label } = footprintView(part);
  const size = unit(Math.min(height(label) * (label === frame ? .36 : .68),
    width(label) / (part.ref.length * .70), anchor ? 2e6 : 1.15e6));
  return <g className={anchor ? styles.anchor : styles.part}>
    <title>{part.ref}{frame ? ` · 封装框 ${(width(frame)/1e6).toFixed(3)} × ${(height(frame)/1e6).toFixed(3)} mm` : " · 仅有占用数据"}</title>
    {frame && <rect className={styles.frame} {...rect(frame)} vectorEffect="non-scaling-stroke" />}
    {part.pads.map((pad, i) => <rect className={styles.pad} key={i} {...rect(pad)} />)}
    {(occupancy || !frame) && <rect className={styles.occupancy} {...rect(part.bounds)} vectorEffect="non-scaling-stroke" />}
    <text x={unit((label.minXNm+label.maxXNm)/2)} y={unit(-(label.minYNm+label.maxYNm)/2)} textAnchor="middle" dominantBaseline="central"
      fontSize={size} fontWeight={650} strokeWidth={size*.17} paintOrder="stroke">{part.ref}</text>
  </g>;
}

function Board({ review, active, highlight }: { review: Review; active: string; highlight: (ref: string) => void }) {
  const [zoom, setZoom] = useState(1), [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; scale: number; start: typeof pan } | null>(null);
  const [links, setLinks] = useState(true);
  const [occupancy, setOccupancy] = useState(false);
  const { crop, moves, anchor } = review;
  const w = width(crop)/zoom, h = height(crop)/zoom;
  const x = (crop.minXNm+crop.maxXNm-w)/2+pan.x, y = (-crop.minYNm-crop.maxYNm-h)/2+pan.y;
  const changeZoom = (k: number) => setZoom(z => Math.min(8, Math.max(.5,z*k)));
  return <section className={styles.canvas} aria-label="局部布局预览">
    <div className={styles.legend}><span>固定主件</span><span>拟放位置</span><span>现有占用</span></div>
    <svg viewBox={[x,y,w,h].map(unit).join(" ")} onWheel={e => changeZoom(e.deltaY < 0 ? 1.2 : 1/1.2)}
      onPointerDown={e => {
        const svg = e.currentTarget;
        svg.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, scale: Math.max(w/svg.clientWidth, h/svg.clientHeight), start: pan };
      }} onPointerMove={e => {
        const d = drag.current;
        if (d) setPan({x: d.start.x-(e.clientX-d.x)*d.scale, y: d.start.y-(e.clientY-d.y)*d.scale});
      }} onLostPointerCapture={() => { drag.current = null; }}>
      <rect {...rect(review.board)} fill="none" stroke="var(--muted)" strokeDasharray="7 4" vectorEffect="non-scaling-stroke" />
      {review.obstacles.map((b,i) => <rect key={i} {...rect(b)} fill="var(--muted)" fillOpacity={.28} stroke="var(--muted)" vectorEffect="non-scaling-stroke" />)}
      <Footprint part={anchor} anchor occupancy={occupancy} />
      {moves.map(m => <g key={m.ref} opacity={active && active!==m.ref ? .35 : 1}
        onPointerEnter={() => highlight(m.ref)} onPointerLeave={() => highlight("")}>
        <Footprint part={m} occupancy={occupancy} />
        {links && <line x1={unit(m.x)} y1={unit(-m.y)} x2={unit(m.tx)} y2={unit(-m.ty)} vectorEffect="non-scaling-stroke" stroke="var(--pinion-warning)"
          strokeWidth={active === m.ref ? 2.4 : 1.5} strokeDasharray="5 4" pointerEvents="none" />}
      </g>)}
    </svg>
    <div className={styles.toolbar}>
      <button title="缩小" onClick={()=>changeZoom(1/1.25)}><Minus /></button><small>{Math.round(100*zoom)}%</small>
      <button title="放大" onClick={()=>changeZoom(1.25)}><Plus /></button>
      <button title="适应窗口" onClick={()=>{setZoom(1);setPan({x:0,y:0});}}><Focus /></button>
      {anchor.frame && <button title={review.silkDeferred ? "虚线：摆件占用，不含独立丝印图元和额外间距" : "虚线：含位号等图元的避让范围，不含额外间距"} aria-pressed={occupancy}
        onClick={()=>setOccupancy(!occupancy)}><BoxSelect />占用</button>}
      <button title="显示目标脚连线，不代表已布线" aria-pressed={links} onClick={()=>setLinks(!links)}><Route />飞线</button>
    </div>
  </section>;
}

export default function PcbLayout() {
  const [windows, setWindows] = useState<Session[]>([]), [session, setSession] = useState("");
  const [stage, setStage] = useState<Stage>("reading"), [message, setMessage] = useState("");
  const [approval, setApproval] = useState<Approval | null>(null), [active, highlight] = useState("");
  const shell = useRef<HTMLDivElement>(null);
  const busy = useRef(false), started = useRef(false);
  const loading = stage === "reading" || stage === "writing";
  const [choice, setChoice] = useState<Choice>("best");
  const [panel, setPanel] = useState<"plan" | "ownership" | "skipped">("plan");
  const scope = approval?.scope;
  const links = ownershipRows(scope?.links ?? []);
  const included = links.filter(l=>l.active).length;
  const review = approval && chooseReview(approval, choice);
  const turns = review?.moves.filter(m => m.to !== undefined).length ?? 0;
  function discard() {
    if (approval?.ticket && stage === "ready") void layout.cancel(approval.ticket).catch(()=>{});
    setApproval(null); highlight("");
  }
  async function load(preferred: string) {
    if (busy.current) return;
    busy.current = true;
    discard(); setStage("reading"); setMessage("");
    try {
      if (window.top !== window.self) throw Error("请在独立窗口中打开布局工具");
      const {sessions} = await layout.sessions();
      setWindows(sessions);
      if (!sessions.length) throw Error("未找到嘉立创窗口。请打开 PCB 后重新读取。");
      const id = preferred || (sessions.length === 1 ? sessions[0].id : "");
      if (!sessions.some(s => s.id === id)) { setSession(""); setStage("choose"); return; }
      setSession(id);
      const tab = new URLSearchParams(location.hash.slice(1)).get("tab") ?? undefined;
      const result = await layout.discover(id, tab);
      setPanel(result.review.moves.length ? "plan" : result.scope?.links.length ? "ownership" : "skipped");
      setChoice("best");
      setApproval(result); setStage("ready");
    } catch (e) { setStage("error");setMessage(e instanceof Error ? e.message : String(e)); }
    finally { busy.current = false; }
  }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    shell.current?.focus();
    // Only read on open. Strict mode must not mint two competing approvals.
    void Promise.resolve().then(() => load(""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!approval?.ticket || stage !== "ready") return;
    const timer = setTimeout(() => setStage("expired"), Math.max(0,approval.expires-Date.now()));
    return () => clearTimeout(timer);
  }, [approval,stage]);
  useEffect(() => {
    if (stage !== "writing") return;
    const prevent = (e: BeforeUnloadEvent) => {e.preventDefault();e.returnValue=true;};
    window.addEventListener("beforeunload",prevent);
    return () => window.removeEventListener("beforeunload",prevent);
  }, [stage]);
  async function toggle(ref: string) {
    if (busy.current || !approval?.ticket || stage !== "ready") return;
    busy.current = true; setStage("reading");
    try {
      const next = await layout.toggle(approval.ticket, ref);
      setChoice("best"); setApproval(next); setStage("ready");
    } catch (e) {
      setStage("error"); setMessage(e instanceof Error ? e.message : String(e));
    } finally { busy.current = false; }
  }
  async function confirm() {
    if (panel !== "plan" || busy.current || stage !== "ready" || !approval?.ticket || !review?.moves.length) return;
    if (Date.now() >= approval.expires) { setStage("expired");return; }
    busy.current = true;setStage("writing");
    try {
      const {count} = await layout.confirm(approval.ticket, approval.translation ? choice : undefined);
      if (count !== review.moves.length) throw Error("回执数量不符，请检查画布，不要重试。");
      setStage("done");
    } catch (e) { setStage("error");setMessage(e instanceof Error ? e.message : String(e)); }
    finally { busy.current = false; }
  }
  function close() {
    if (busy.current) return;
    discard(); setStage("cancelled");window.close();
  }
  const info = { reading:review ? "正在重算预览…" : "正在读取选区与板框…", choose:"请选择嘉立创窗口", writing:"请勿切页或编辑，正在写入并回读…",
    error:message, expired:"预览已过期，请重新读取。", cancelled:"预览已关闭。", done:`已${turns ? "摆放" : "平移"} ${review?.moves.length} 件并回读核验。未保存，可在 PCB 中按一次 Ctrl+Z 撤销。`,
    ready:panel==="ownership" ? `点选要靠近 ${review?.anchor.ref} 的器件，仅重算预览。已选 ${included}/24 件。` : !review?.moves.length ? "该方案没有可安全摆放的器件。" : turns ? `含 ${turns} 件旋转，不翻面。确认后请勿切页或编辑。` : "仅平移，不翻面、不旋转。确认后请勿切页或编辑。" }[stage];
  return <div ref={shell} tabIndex={-1} className={styles.shell} onKeyDown={e => { if (e.key === "Escape" && e.isTrusted) close(); }}>
    <header><span className={styles.icon}><Layers /></span><h1>外围整理</h1>
      {approval?.pcb && <small className={styles.pcb}>PCB · {approval.pcb}</small>}
      <select aria-label="嘉立创窗口" value={session} disabled={loading || !windows.length} onChange={e=>void load(e.target.value)}>
        <option value="" disabled>选择窗口</option>{windows.map(s=><option key={s.id} value={s.id}>{s.title} · {s.id.slice(-6)}</option>)}
      </select>
      <button disabled={loading} onClick={()=>void load(session)}><RefreshCw />重新读取</button>
    </header>
    {review ? <main>
      <Board key={choice} review={review} active={active} highlight={highlight} />
      <aside><div className={styles.heading}><Cpu /><b>{review.anchor.ref}</b>
          {review.anchor.name && <span title={review.anchor.name}>{review.anchor.name}</span>}<small><LockKeyhole />固定主件</small></div>
        {scope && <small className={styles.mode}>{scope.single ? "单选 · 遍历直连外围" : "框选 · 仅整理所选器件"}{scope.outline && " · 已忽略板框"}</small>}
        {approval?.translation && <div className={styles.compare} role="group" aria-label="摆放方案">
          {(["best","translation"] as const).map(key => {
            const option = chooseReview(approval, key);
            const sum = option.moves.reduce((n,m)=>n+m.mm,0);
            return <button key={key} aria-pressed={choice===key} disabled={stage!=="ready"}
              title="同一选区，各方案目标脚中心距之和，不是实际走线长度"
              onClick={()=>{setChoice(key); highlight("");}}>
              {key==="best" ? "推荐姿态" : "仅平移"}<small>{option.moves.length} 件 · Σ {sum.toFixed(2)} mm</small>
            </button>;
          })}
        </div>}
        <div className={styles.tabs} role="group" aria-label="外围清单">
          <button aria-pressed={panel==="plan"} onClick={()=>setPanel("plan")}>拟放 {review.moves.length}</button>
          {!!links.length && <button aria-pressed={panel==="ownership"} onClick={()=>setPanel("ownership")}>归属 {links.length-included}</button>}
          <button aria-pressed={panel==="skipped"} onClick={()=>setPanel("skipped")}>保留 {review.skipped.length}</button>
        </div>
        <div key={panel} className={styles.list}>
          {panel==="ownership" && <>
            <h2>{scope?.overLimit ? "候选超过 24 件，请分批选取" : `待定 ${links.length-included} 件 · 点击切换是否纳入`}</h2>
            {links.map(link=><button className={styles.owner} key={link.ref} aria-pressed={link.active}
              disabled={stage!=="ready" || (!link.active && included>=24)}
              onMouseEnter={()=>highlight(link.active ? link.ref : "")} onMouseLeave={()=>highlight("")}
              onClick={()=>void toggle(link.ref)}>
              <span><b>{link.ref}</b>{link.name && ` · ${link.name}`} · {link.net}<strong>{link.active ? "✓ 已纳入" : `靠近 ${review.anchor.ref}`}</strong></span>
              <small>{review.anchor.ref}.{link.target} · 另一脚 {link.other || "未连网"}</small>
              {ownershipEndpoints(link).map((text,i)=><small className={styles.endpoint} key={i}>{text}</small>)}
            </button>)}
          </>}
          {panel==="plan" && <>
          {review.moves.length > 0 && <h2>目标引脚 <span>中心距</span></h2>}
          {review.moves.map(m=><div className={styles.row} key={m.ref} data-active={active===m.ref} onMouseEnter={()=>highlight(m.ref)} onMouseLeave={()=>highlight("")}>
            <div><b>{m.ref}.{m.pin}</b><ArrowRight />{review.anchor.ref}.{m.target}<span>{m.mm.toFixed(2)} mm</span></div><small>{m.to !== undefined && <strong className={styles.angle}>{m.from}° → {m.to}°</strong>}{m.net}</small>
          </div>)}
          {!review.moves.length && <h2>暂无拟放器件，请查看归属或保留原因</h2>}
          </>}
          {panel==="skipped" && <>
          <h2>{review.skipped.length ? "保留原位" : "无额外保留项"}</h2>
          {review.skipped.map((s,i)=><div key={i} className={styles.row}><b>{s.ref}</b><small>{s.reason}</small></div>)}
          </>}
        </div>
        <div className={styles.checks}><div><Scan />包络间距 ≥ {review.gap.toFixed(2)} mm</div><div><Crosshair />板边内缩 {review.edge.toFixed(2)} mm</div><small>{review.silkDeferred ? "位号仅作标注，丝印待布局布线后整理" : review.anchor.frame ? "实线为封装框，间距按完整占用核验" : "虚线为占用范围，未提供封装框"}</small><small>仅作布局预检，不替代官方 DRC</small></div>
      </aside>
    </main> : <div className={styles.empty}>{loading ? <LoaderCircle className={styles.spin}/> : <Cpu />}<b>{info}</b>
      {!loading && <p>单选任意已放入板框的主件，或连同板外 R/C 一起框选。可包含板框。</p>}
    </div>}
    <footer><div role="status" data-stage={stage}>{stage==="done" ? <Check/> : stage==="error" ? <CircleAlert/> : loading ? <LoaderCircle className={styles.spin}/> : null}
      {review ? info : "仅读取当前窗口，不会自动切页"}</div>
      <button disabled={loading} onClick={close}>{stage==="ready" ? "取消" : "关闭"}</button>
      {stage==="ready" && panel!=="plan" && !!review?.moves.length ? <button className={styles.primary}
        onClick={()=>setPanel("plan")}>核对摆放 {review.moves.length} 件</button> : stage!=="done" && <button className={styles.primary} disabled={!approval?.ticket || !review?.moves.length || stage!=="ready"}
        onClick={e=>{ if(e.isTrusted) void confirm(); }}><Check/>{turns ? "确认摆放" : "确认平移"}{review?.moves.length ? ` ${review.moves.length} 件` : ""}</button>}
    </footer>
  </div>;
}
