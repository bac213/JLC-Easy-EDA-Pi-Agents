import { PinionClient } from "../lib/client";
import { expect, test } from "bun:test";
import { POST } from "../app/api/eda/pcb/layout/route";

const host = "127.0.0.1:49630";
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
  expect(calls).toEqual([{action:"preview",session:"w",tab:"board",compare:true,discover:true},
    {action:"toggle",ticket:"pending",ref:"R23"}]);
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
});
