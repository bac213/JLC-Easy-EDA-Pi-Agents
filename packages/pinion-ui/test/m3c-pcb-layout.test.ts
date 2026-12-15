import { PinionClient } from "../lib/client";
import { expect, test } from "bun:test";
import { POST } from "../app/api/eda/pcb/layout/route";
import { freshDb, cleanupDbs } from "./helpers/test-env";
import { getDb } from "../lib/db";
import { writeAgentRoleModels } from "../lib/control/agentRoleModels";

const host = "127.0.0.1:49630";
test("M4b is ticket-bound and read-only; unsupported paths never draw copper",async()=>{
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {PcbCanvas}=await import("../components/pcb/PcbCanvas");
  const {PcbRoutesCopperTab}=await import("../components/pcb/PcbRoutesCopperTab");
  const {DEFAULT_PCB_LAYERS,buildTransactionManifest}=await import("../lib/eda/pcb-workbench");
  const {createOfflinePcbDemoBundle}=await import("../lib/eda/pcb-demo-fixture");
  const {approval,extras}=createOfflinePcbDemoBundle();
  const proposed=extras.copperSegments!.find(s=>s.status==="proposed")!;
  const segments=[{...proposed,widthMm:.1},{...proposed,id:"bad",status:"unsupported" as const,reason:"需核实层别"}];
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,segments,exits:4,unresolvedExits:1,widthMm:.1,padMm:.152002,trackMm:.101999,edgeMm:.29972});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  const copper=await api.copper("pending","best");
  expect(calls).toEqual([{action:"copper",ticket:"pending",choice:"best"}]);
  const html=renderToStaticMarkup(createElement(PcbRoutesCopperTab,{
    details:approval.review,isHoverPreview:false,onFocusNet:()=>{},copperSegments:segments,copper,
  }));
  expect(html).toContain("外引 4");
  expect(html).toContain("0.152002");
  expect(html).toContain("线段");
  expect(html).toContain("待处理 1");
  expect(html).toContain("需核实层别");
  expect(html).not.toContain("M4b 槽位");
  const svg=renderToStaticMarkup(createElement(PcbCanvas,{
    review:approval.review,active:"",highlight:()=>{},net:"",onToggleLayer:()=>{},
    layers:DEFAULT_PCB_LAYERS,copperSegments:segments,
  }));
  expect(svg).toContain('data-copper-status="proposed"');
  expect(svg).toContain('stroke-width="10"');
  expect(svg).toContain("<title>U1 · 封装框");
  expect(svg).not.toContain('data-copper-status="unsupported"');
  const manifest=buildTransactionManifest({approval:{...approval,ticket:"pending"},review:approval.review,
    stage:"ready",trial:false,isDemo:false,copperSegments:segments,routing:true});
  expect(manifest.writeAllowed).toBe(false);
  expect(manifest.addedCopperCount).toBe(0);
});
test("Agent requests accept only ticket, preview variant and protected refs",async()=>{
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,summary:"保留",attempts:[]});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  const response=await api.agent("pending","before");
  expect(response.summary).toBe("保留");
  expect(calls).toEqual([{action:"agent",ticket:"pending",prior:"before"}]);
  await api.agent("pending",undefined,["C95"]);
  expect(calls[1]).toEqual({action:"agent",ticket:"pending",locked:["C95"]});
});
test("PCB proxy rejects client model overrides before looking up role preferences",async()=>{
  const body=JSON.stringify({action:"agent",ticket:"x",provider:"untrusted",modelId:"custom"});
  const saved=globalThis.fetch;
  try {
    globalThis.fetch=(async()=>Response.json({ok:true})) as unknown as typeof fetch;
    expect((await POST(request(`http://${host}`,body))).status).toBe(400);
  } finally {globalThis.fetch=saved;}
});
test("PCB trial strictly requires pcb_layout role and never falls back to SCH script",async()=>{
  const saved=globalThis.fetch;
  const body=JSON.stringify({action:"agent",ticket:"x"});
  const calls:unknown[]=[];
  try {
    await freshDb();
    globalThis.fetch=(async (_url:unknown,init:RequestInit)=>{
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ok:true});
    }) as unknown as typeof fetch;
    const emptyResp=await POST(request(`http://${host}`,body));
    expect(emptyResp.status).toBe(400);
    expect((await emptyResp.json()).error).toContain("pcb_layout");

    // Configuring ONLY SCH `script` must NOT be used as a fallback for PCB trial.
    writeAgentRoleModels(await getDb(),{script:{provider:"local",modelId:"sch-only"}});
    const scriptOnlyResp=await POST(request(`http://${host}`,body));
    expect(scriptOnlyResp.status).toBe(400);
    expect((await scriptOnlyResp.json()).error).toContain("pcb_layout");
    expect(calls).toHaveLength(0);

    const pcbLayout={provider:"local",modelId:"board-vision"};
    writeAgentRoleModels(await getDb(),{script:{provider:"local",modelId:"sch-only"},pcb_layout:pcbLayout});
    expect((await POST(request(`http://${host}`,body))).status).toBe(200);
    expect(calls).toEqual([{action:"agent",ticket:"x",...pcbLayout}]);
    const lockRequest={action:"agent",ticket:"x",locked:["C95"]};
    expect((await POST(request(`http://${host}`,JSON.stringify(lockRequest)))).status).toBe(200);
    expect(calls[1]).toEqual({...lockRequest,...pcbLayout});
  } finally {globalThis.fetch=saved;await cleanupDbs();}
});
test("Agent preview keeps warning and alternatives selectable in model order",async()=>{
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {PcbAgentTrialCard}=await import("../components/pcb/PcbAgentTrialCard");
  const {createOfflinePcbDemoBundle}=await import("../lib/eda/pcb-demo-fixture");
  const report=createOfflinePcbDemoBundle().agentReport;
  const original=report.proposed!;
  report.alternatives=[{...original,edit:{kind:"rotate",turn:180,ref:"C95"},warning:"新增直连遮挡：C95"}];
  const html=renderToStaticMarkup(createElement(PcbAgentTrialCard,{
    report,running:false,showingProposal:true,isDemo:false,selected:1,
    onSelect:()=>{},onRun:()=>{},onToggleView:()=>{},onAccept:()=>{},onDismiss:()=>{},
  }));
  expect(html).toContain("C95 旋转 180°");
  expect(html).toContain("新增直连遮挡：C95");
  expect(html).toContain("采纳到预览");
  expect(html).toContain("C88");
});
test("both views show changed pad nets without hover even for an in-place half turn",async()=>{
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {PcbCanvas}=await import("../components/pcb/PcbCanvas");
  const {DEFAULT_PCB_LAYERS}=await import("../lib/eda/pcb-workbench");
  const {createOfflinePcbDemoBundle}=await import("../lib/eda/pcb-demo-fixture");
  const base=createOfflinePcbDemoBundle().approval.review;
  const after=structuredClone(base);
  const c=after.moves.find(m=>m.ref==="C95")!;
  c.rotation=(c.rotation!+180)%360;
  c.pads.reverse();
  const render=(trial:boolean,netLabels=true)=>renderToStaticMarkup(createElement(PcbCanvas,{
    review:trial?after:base,baselineReview:trial?base:after,isTrialView:trial,
    active:"",highlight:()=>{},net:"",onToggleLayer:()=>{},
    layers:{...DEFAULT_PCB_LAYERS,netLabels,ghostBefore:false},
  }));
  for(const trial of [false,true]){
    const html=render(trial);
    expect(html.match(/class="pcb-pad-net"/g)).toHaveLength(2);
    expect(html).toContain(">AGND</text>");
    expect(render(trial,false)).not.toContain('class="pcb-pad-net"');
  }
});
test("assembly edges use preview directions, render separately and can only request a new preview",async()=>{
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  await api.clearance("pending","USB1",[0,0,2,0]);
  expect(calls).toEqual([{action:"clearance",ticket:"pending",ref:"USB1",edges:[0,0,2,0]}]);
  await api.restoreClearance("after");
  expect(calls[1]).toEqual({action:"restoreClearance",ticket:"after"});
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {PcbCanvas}=await import("../components/pcb/PcbCanvas");
  const {PcbAssemblyEditor}=await import("../components/pcb/PcbAssemblyEditor");
  const {DEFAULT_PCB_LAYERS}=await import("../lib/eda/pcb-workbench");
  const {createOfflinePcbDemoBundle}=await import("../lib/eda/pcb-demo-fixture");
  const review=createOfflinePcbDemoBundle().approval.review;
  const bounds={...review.anchor.bounds,minYNm:-4750000};
  review.assembly=[{ref:review.anchor.ref,edges:[0,0,2,0],bounds}];
  const render=(occupancy:boolean)=>renderToStaticMarkup(createElement(PcbCanvas,{
    review,active:"",highlight:()=>{},net:"",onToggleLayer:()=>{},
    layers:{...DEFAULT_PCB_LAYERS,occupancy},
  }));
  expect(render(true)).toContain('data-assembly="U1"');
  expect(render(false)).not.toContain('data-assembly="U1"');
  const html=renderToStaticMarkup(createElement(PcbAssemblyEditor,{review,disabled:false,onApply:()=>{}}));
  expect(html).toContain("C95");
  expect(html).toContain('aria-label="下侧额外留空 mm"');
  expect(html).toContain('value="2"');
  expect(html).toContain("重算预览");
  const undo=renderToStaticMarkup(createElement(PcbAssemblyEditor,{
    review,disabled:false,onApply:()=>{},onRestore:()=>{},change:{warning:"少放 2 件"},
  }));
  expect(undo).toContain("少放 2 件");
  expect(undo).toContain("恢复调整前");
});
test("PCB proxy explains legacy daemon rejection only for known preview requests",async()=>{
  const saved=globalThis.fetch;
  const legacy={ok:false,error:"不接受额外参数或外部位移"};
  try {
    await freshDb();
    writeAgentRoleModels(await getDb(),{pcb_layout:{provider:"local",modelId:"board"}});
    globalThis.fetch=(async()=>Response.json(legacy,{status:400})) as unknown as typeof fetch;
    const send=(action:string)=>POST(request(`http://${host}`,JSON.stringify({action,ticket:"pending"})));
    const resp=await send("agent");
    expect(resp.status).toBe(400);
    expect((await resp.json()).error).toContain("重新编译");
    const copper=await POST(request(`http://${host}`,JSON.stringify({action:"copper",ticket:"pending",choice:"best"})));
    expect((await copper.json()).error).toContain("补线预览");
    expect(await (await send("confirm")).json()).toEqual(legacy);
  } finally {globalThis.fetch=saved;await cleanupDbs();}
});
test("PCB agent movement labels retain direction and rotation",async()=>{
  const {agentEditLabel}=await import("../lib/eda/pcb-layout");
  expect(agentEditLabel({kind:"move",ref:"C2",rightMm:-1,upMm:.4,turn:180})).toBe("C2 左1 mm 上0.4 mm 旋转 180°");
  expect(agentEditLabel({kind:"swap",ref:"C2",peer:"C1"})).toBe("C2 与 C1 交换");
  expect(agentEditLabel({kind:"batch",edits:[
    {kind:"rotate",ref:"C94",turn:180},{kind:"rotate",ref:"C95",turn:180},
  ]})).toBe("C94 旋转 180°；C95 旋转 180°");
});
test("PCB route review distinguishes blocked escapes from local guides and short projections",async()=>{
  const {routeSummary,editWarnings}=await import("../lib/eda/pcb-layout");
  const routes=[{kind:"exit" as const,ref:"U1",pin:"16",net:"MCLK",points:[{xNm:1,yNm:0}],reason:"板边"},
    {kind:"local" as const,ref:"C94",pin:"1",net:"VREF",points:[{xNm:0,yNm:1},{xNm:2,yNm:1}]}];
  expect(routeSummary(routes)).toContain("局部 1/1");
  expect(routeSummary(routes)).toContain("外引 0/1");
  expect(editWarnings({routes})).toContain("U1.16 MCLK");
  expect(editWarnings({routes})).toContain("板边");
});
test("PCB drag feedback flags blocked neighbouring signals and lost guides before release",async()=>{
  const {editWarnings}=await import("../lib/eda/pcb-layout");
  const result=editWarnings({access:{blocked:["C88"],crossings:1,affected:[{pin:"16",net:"MCLK",x:0,y:0,tx:0,ty:1}]},
    priorities:[{ref:"C88",source:"rule",reason:"",met:false}],unresolved:[["R21","R22"]],feeds:[{ref:"R31",pin:"2",rail:"A5V"}]});
  expect(result).toContain("MCLK");
  expect(result).toContain("C88");
  expect(result).toContain("R21");
  expect(result).toContain("R31");
});
test("PCB drag requests a snap, dropping on another centre swaps, staging never confirms",async()=>{
  const {dragEdit}=await import("../lib/eda/pcb-layout");
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,ticket:"next"});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  const boxes=["C88","C86"].map((ref,i)=>({ref,bounds:{minXNm:2e6*i,maxXNm:2e6*i+1e6,minYNm:0,maxYNm:1e6}}));
  const move=dragEdit(boxes,"C88",.44e6,-.35e6,0);
  const swap=dragEdit(boxes,"C88",2e6,0,0);
  expect(move).toEqual({kind:"move",ref:"C88",rightMm:.44,upMm:-.35});
  expect(swap).toEqual({kind:"swap",ref:"C88",peer:"C86"});
  expect(dragEdit(boxes,"C88",2e6,0,0,true)).toEqual({kind:"move",ref:"C88",rightMm:2,upMm:0});
  await api.adjust("a",move,false,"before");
  await api.adjust("a",swap,true);
  expect(calls).toEqual([{action:"adjust",ticket:"a",edit:move,stage:false,prior:"before"},
    {action:"adjust",ticket:"a",edit:swap,stage:true}]);
});
test("PCB long-running trials use short job requests, not a long-held proxy request",async()=>{
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,job:"key",expires:123});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  const job=await api.startAgent("a","before",["R31"]);
  await api.agentStatus("a",job.job);
  await api.stopAgent("a",job.job);
  expect(calls).toEqual([
    {action:"agent",ticket:"a",prior:"before",locked:["R31"],background:true},
    {action:"agentStatus",ticket:"a",job:"key"},{action:"agentStop",ticket:"a",job:"key"},
  ]);
});
test("PCB clearance preview switches just the reviewed proposal without sending movement data",async()=>{
  const {chooseReview,reliefLabel}=await import("../lib/eda/pcb-layout");
  const calls:unknown[]=[];
  const api=new PinionClient({fetch:(async (_url:unknown,init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,ticket:"p",review:{moves:[{mm:2}]},count:1,
      relief:{ref:"C88",pins:[{number:"16",net:"MCLK"}],deltaNm:300000,before:{moves:[{mm:1.7}]}}});
  }) as unknown as typeof fetch}).eda.pcbLayout;
  const data=await api.discover("w");
  expect(chooseReview(data,"before").moves[0].mm).toBe(1.7);
  expect(chooseReview(data,"best").moves[0].mm).toBe(2);
  expect(reliefLabel(data.relief!)).toContain("16 · MCLK");
  expect(reliefLabel({...data.relief!,ground:true,pins:[]})).toContain("地脚");
  await api.confirm("p","before");
  expect(calls[1]).toEqual({action:"confirm",ticket:"p",choice:"before"});
  await api.toggle("next","C84",undefined,"before");
  expect(calls[2]).toEqual({action:"toggle",ticket:"next",ref:"C84",prior:"before"});
});
test("PCB feed review names the actual rail pad and reports a blocked exit",async()=>{
  const {feedLabel,poseLabel}=await import("../lib/eda/pcb-layout");
  const port={ref:"R1",pin:"2",rail:"A5V"};
  expect(feedLabel(port)).toBe("R1.2 · A5V · 出口待复核");
  expect(poseLabel({feeds:[port]})).toBe("待复核姿态");
  expect(feedLabel({...port,side:"left"})).toBe("R1.2 · A5V · 向左引出");
});
test("PCB review distinguishes suggested priority from actual access and flags unreserved pairs",async()=>{
  const {priorityLabel,poseLabel}=await import("../lib/eda/pcb-layout");
  expect(priorityLabel({source:"rule",met:true})).toBe("规则优先 · 就近无遮挡");
  expect(priorityLabel({source:"advisor",met:false})).toBe("模型建议 · 优先位未满足");
  expect(poseLabel({unresolved:[["R1","R2"]]})).toBe("待复核姿态");
  expect(poseLabel({})).toBe("推荐姿态");
});
function request(origin: string, body = "{}", destination = host) {
  return new Request(`http://${destination}/api/eda/pcb/layout`, {
    method: "POST", headers: { origin, host: destination, "content-type": "application/json" }, body,
  });
}

test("PCB proxy: even LAN-enabled Pinion must not accept remote or cross-origin confirmations", async () => {
  for (const denied of [request("null"), request("https://other.example"), request("http://127.0.0.1:49631"),
    request("http://lan.example", "{}", "lan.example"), request("http://127.0.0.1.example", "{}", "127.0.0.1.example")]) {
    expect((await POST(denied)).status).toBe(403);
  }
  expect((await POST(request(`http://${host}`, " ".repeat(2049)))).status).toBe(400);
});

test("PCB proxy: send only the explicit action and ticket, not browser cookies, and never retry a lost response", async () => {
  const original = globalThis.fetch;
  const calls: RequestInit[] = [];
  try {
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      calls.push(init);
      throw Error("connection lost");
    }) as unknown as typeof fetch;
    const body = JSON.stringify({action:"confirm",ticket:"pending"});
    const req = request(`http://${host}`,body);
    req.headers.set("cookie","secret=test");
    const response = await POST(req);
    expect(response.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toBe(body);
    expect(new Headers(calls[0].headers).get("cookie")).toBeNull();
    expect(new Headers(calls[0].headers).get("x-pinion-pcb")).toBe("1");
  } finally { globalThis.fetch = original; }
});


test("PCB client binds preview to launcher tab and only confirms the ticket once", async () => {
  const calls: RequestInit[] = [];
  const client = new PinionClient({ fetch: (async (url: unknown, init: RequestInit) => {
    expect(url).toBe("/api/eda/pcb/layout");
    calls.push(init);
    if (calls.length === 1) return Response.json({ ok: true, ticket: "abc" });
    throw Error("connection lost");
  }) as unknown as typeof fetch });
  const approval = await client.eda.pcbLayout.preview("s1", "tab1");
  expect(approval.ticket).toBe("abc");
  await expect(client.eda.pcbLayout.confirm("abc")).rejects.toThrow("不要重试");
  expect(calls.map(c => JSON.parse(String(c.body)))).toEqual([
    {action:"preview", session:"s1", tab:"tab1"}, {action:"confirm",ticket:"abc"},
  ]);
  expect(calls.every(c => c.method === "POST" && c.redirect === "error")).toBe(true);
});

test("PCB client requires explicit positive acknowledgement", async () => {
  const client = new PinionClient({ fetch: (async () => Response.json({count:2})) as unknown as typeof fetch });
  await expect(client.eda.pcbLayout.confirm("abc")).rejects.toThrow("回执");
});

test("PCB frame uses the component, not the text occupancy, for both drawing and centering", async () => {
  const { footprintView } = await import("../lib/eda/pcb-layout");
  const frame = { minXNm: -1461287, maxXNm: 1461287, minYNm: -736803, maxYNm: 736803 };
  const bounds = {...frame, maxYNm: frame.maxYNm+1270000};
  const part = { ref:"U1", pads:[], bounds, frame };
  const view = footprintView(part);
  expect(view.frame).toEqual(frame);
  expect(view.label.minYNm).toBe(frame.maxYNm);
  expect(view.label.maxYNm).toBe(bounds.maxYNm);
  expect(footprintView({...part,bounds:frame}).label).toEqual(frame);
  expect(footprintView({...part,frame:undefined}).frame).toBeUndefined();
});

test("two-terminal review label stays off the horizontal flyline without reserving space for real silk", async () => {
  const { footprintView } = await import("../lib/eda/pcb-layout");
  const frame = { minXNm: 0, maxXNm: 2922574, minYNm: 0, maxYNm: 1473606 };
  const pad = {...frame, maxXNm: 900000};
  const part = {ref:"R1",bounds:frame,frame,pads:[pad,{...frame,minXNm:2000000}]};
  const {label}=footprintView(part);
  expect(label.minYNm).toBeGreaterThan(frame.maxYNm/2);
  expect(label.maxYNm).toBeLessThanOrEqual(frame.maxYNm);
  expect(footprintView({...part,bounds:{...frame,maxYNm:20000000}}).label).toEqual(label);
});

test("comparison switches the displayed geometry and requires an explicit plan choice, never angles", async () => {
  const { chooseReview } = await import("../lib/eda/pcb-layout");
  const calls: unknown[] = [];
  const client = new PinionClient({fetch: (async (_url:unknown, init:RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,ticket:"t",review:{moves:[{from:270,to:0}]},translation:{moves:[{}]},count:1});
  }) as unknown as typeof fetch});
  const layouts=client.eda.pcbLayout;
  const data=await layouts.preview("w",undefined,true);
  expect(chooseReview(data,"best").moves[0].to).toBe(0);
  expect(chooseReview(data,"translation").moves[0].to).toBeUndefined();
  await layouts.confirm("t","translation");
  expect(calls).toEqual([{action:"preview",session:"w",compare:true},{action:"confirm",ticket:"t",choice:"translation"}]);
});

test("single-anchor discovery and ownership changes submit only a ticket and a reference", async () => {
  const calls: unknown[]=[];
  const client=new PinionClient({fetch:(async (_url:unknown, init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,ticket:"next"});
  }) as unknown as typeof fetch});
  await client.eda.pcbLayout.discover("w","board");
  const changed=await client.eda.pcbLayout.toggle("pending","R23");
  expect(changed.ticket).toBe("next");
  await client.eda.pcbLayout.toggle("next","C2",true);
  expect(calls).toEqual([{action:"preview",session:"w",tab:"board",compare:true,discover:true},
    {action:"toggle",ticket:"pending",ref:"R23"},{action:"toggle",ticket:"next",ref:"C2",group:true}]);
});

test("paired guides display proposed bends and reservations separately from unverified groups",async()=>{
  const {pairNotes}=await import("../lib/eda/pcb-layout");
  const bounds={minXNm:0,minYNm:0,maxXNm:100,maxYNm:100};
  const lanes=["R1","R2"].map(ref=>({ref,points:[]}));
  expect(pairNotes({})).toEqual([]);
  expect(pairNotes({channels:[{lanes,bridge:{ref:"C3",bounds}}],unresolved:[["R5","R6"]]}))
    .toEqual(["R1 / R2 成组引出示意 · C3 仅预留","R5 / R6 未找到成组通道，请检查摆放"]);
});
test("ownership describes evidence and separates the two eligible resistors from reference capacitors",async()=>{
  const {groupLabel,roleLabel}=await import("../lib/eda/pcb-layout");
  expect(groupLabel({net:"IN",refs:["C1","R1"]})).toBe("IN");
  expect(groupLabel({kind:"pair",net:"Q- / Q+",refs:["R1","R2"],next:["C1","C2"],bridge:"C3"}))
    .toBe("Q- / Q+ · 对称支路");
  expect(roleLabel({kind:"bypass",via:"L1",rail:"A5V"})).toBe("去耦候选 · 经 L1 接 A5V");
  expect(roleLabel({kind:"feed",rail:"A5V"})).toBe("供电串阻候选 · 接 A5V");
  expect(roleLabel({kind:"series"})).toBe("串联电阻");
  expect(roleLabel({kind:"bias",rail:"D3V3"})).toBe("偏置候选 · 接 D3V3");
  expect(roleLabel({kind:"shunt",rail:"AGND"})).toBe("对地电容 · 接 AGND");
  expect(roleLabel(undefined)).toBe("");
});
test("ownership list orders by target pin and keeps rows stable while the engineer toggles", async()=>{
  const {ownershipRows}=await import("../lib/eda/pcb-layout");
  const link={other:"D3V3",net:"CLK_A",ask:true,active:false,peers:["U3.10 (CLK_A)"]};
  const rows=[{...link,ref:"R23",target:"65"},{...link,ref:"R5",target:"8"},{...link,ref:"C1",target:"3",ask:false,active:true}];
  expect(ownershipRows(rows).map(r=>r.ref)).toEqual(["R5","R23","C1"]);
  rows[1].active=true;
  expect(ownershipRows(rows).map(r=>r.ref)).toEqual(["R5","R23","C1"]);
  expect(rows[0].ref).toBe("R23");
});

test("ownership distinguishes far-side device names from other pins on the same net and supports older previews", async()=>{
  const {ownershipEndpoints}=await import("../lib/eda/pcb-layout");
  const link={ref:"R12",target:"110",net:"SERIAL_IN",other:"$2N16",ask:true,active:false,peers:["PORT.3 ($2N16)"]};
  expect(ownershipEndpoints({...link,endpoints:[
    {ref:"PORT",pin:"3",name:"Header 1x5",net:"$2N16"},
    {ref:"U2",pin:"4",name:"Chip",net:"SERIAL_IN"},
    {ref:"J3",pin:"1",net:"SERIAL_IN"},
  ]})).toEqual(["对端 PORT.3 · Header 1x5","同网 U2.4 · Chip","同网 J3.1 · 名称未填"]);
  expect(ownershipEndpoints(link)).toEqual(["其他端点 PORT.3 ($2N16)"]);
  expect(ownershipEndpoints({...link,endpoints:[{ref:"J1",pin:"3",net:"$2N16",name:"Header",dnp:true}]}))
    .toEqual(["对端 J1.3 · Header · DNP（不加入 BOM）"]);
  expect(ownershipEndpoints({...link,endpoints:[],paths:[{via:[{ref:"R2",name:"100Ω",net:"OUT"}],ref:"J1",pin:"1",name:"Header"}]}))
    .toEqual(["经 R2（100Ω） · OUT → J1.1 · Header"]);
});

test("PCB workbench offline demo stays strictly read-only with M4a/M4b/M4c previews intact", async () => {
  const { createOfflinePcbDemoBundle } = await import("../lib/eda/pcb-demo-fixture");
  const {
    buildTransactionManifest,
    computeAgentMetricDeltas,
    formatTicketRemaining,
  } = await import("../lib/eda/pcb-workbench");

  const demo = createOfflinePcbDemoBundle();
  expect(demo.approval.ticket).toBeNull();
  expect(demo.extras.copperSegments?.some((s) => s.status === "proposed")).toBe(true);
  expect(demo.extras.evidence?.some((e) => !e.verified)).toBe(true);

  const demoManifest = buildTransactionManifest({
    approval: demo.approval,
    review: demo.approval.review,
    copperSegments: demo.extras.copperSegments,
    stage: "ready",
    trial: false,
    isDemo: true,
  });
  expect(demoManifest.writeAllowed).toBe(false);
  expect(demoManifest.writeBlockReason).toContain("只读");

  const trialManifest = buildTransactionManifest({
    approval: { ...demo.approval, ticket: "live-ticket" },
    review: demo.approval.review,
    stage: "ready",
    trial: true,
    isDemo: false,
  });
  expect(trialManifest.writeAllowed).toBe(false);

  const liveManifest = buildTransactionManifest({
    approval: { ...demo.approval, ticket: "live-ticket" },
    review: demo.approval.review,
    stage: "ready",
    trial: false,
    isDemo: false,
  });
  expect(liveManifest.writeAllowed).toBe(true);
  expect(liveManifest.addedCopperCount).toBe(0);

  expect(formatTicketRemaining(Date.now() + 90_000, Date.now(), false).state).toBe("ok");
  expect(formatTicketRemaining(Date.now() + 20_000, Date.now(), false).state).toBe("warn");
  expect(formatTicketRemaining(Date.now() - 1_000, Date.now(), false).state).toBe("expired");
  expect(formatTicketRemaining(null, Date.now(), true).state).toBe("demo");

  const deltas = computeAgentMetricDeltas(
    demo.agentReport.baseline,
    demo.agentReport.proposed!.metrics,
  );
  expect(deltas.find((d) => d.key === "affected")?.trend).toBe("improved");
  expect(deltas.find((d) => d.key === "bends")?.trend).toBe("regressed");
});
