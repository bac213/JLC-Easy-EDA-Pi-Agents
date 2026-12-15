/**
 * Sandboxed offline demo fixture for the PCB Workbench.
 *
 * Modelled on the CODER acceptance zone described in `docs/EDA-AI-IDE-PLAN.md`
 * (CODER anchor + Pin 16 MCLK + Pin 17 A3V3 + Pin 19 VREF RC branch + C88 relief).
 * Contains synthetic geometry only — never references a real project UUID or
 * ticket, and `ticket` is always `null` so write confirmation is permanently
 * blocked in demo mode.
 */

import type { AgentReport, Approval, Box, Move, Part, Review, RouteGuide, Scope } from "./pcb-layout";
import type { PcbCopperSegment, PcbConstraintItem, PcbEvidenceItem, PcbWorkbenchExtras } from "./pcb-workbench";

const MM = 1_000_000;

function box(minXMm: number, minYMm: number, maxXMm: number, maxYMm: number): Box {
  return {
    minXNm: Math.round(minXMm * MM),
    minYNm: Math.round(minYMm * MM),
    maxXNm: Math.round(maxXMm * MM),
    maxYNm: Math.round(maxYMm * MM),
  };
}

function pt(xMm: number, yMm: number) {
  return { xNm: Math.round(xMm * MM), yNm: Math.round(yMm * MM) };
}

function twoPadPart(
  ref: string,
  name: string,
  cx: number,
  cy: number,
  vertical: boolean,
  padNets: [string, string],
  opts: {
    targetPin: string;
    pin: string;
    net: string;
    tx: number;
    ty: number;
    rotation: number;
    from?: number;
    to?: number;
    dnp?: boolean;
  },
): Move {
  const halfW = vertical ? 0.45 : 0.85;
  const halfH = vertical ? 0.85 : 0.45;
  const frame = box(cx - halfW, cy - halfH, cx + halfW, cy + halfH);
  const bounds = box(cx - halfW - 0.12, cy - halfH - 0.12, cx + halfW + 0.12, cy + halfH + 0.12);
  const pads: Box[] = vertical
    ? [
        box(cx - 0.34, cy + 0.28, cx + 0.34, cy + 0.78),
        box(cx - 0.34, cy - 0.78, cx + 0.34, cy - 0.28),
      ]
    : [
        box(cx - 0.78, cy - 0.34, cx - 0.28, cy + 0.34),
        box(cx + 0.28, cy - 0.34, cx + 0.78, cy + 0.34),
      ];
  const activePad = opts.pin === "1" ? pads[0] : pads[1];
  const x = Math.round((activePad.minXNm + activePad.maxXNm) / 2);
  const y = Math.round((activePad.minYNm + activePad.maxYNm) / 2);
  const tx = Math.round(opts.tx * MM);
  const ty = Math.round(opts.ty * MM);
  return {
    ref,
    name,
    dnp: opts.dnp,
    frame,
    bounds,
    pads,
    padNets,
    pin: opts.pin,
    target: opts.targetPin,
    net: opts.net,
    x,
    y,
    tx,
    ty,
    mm: Math.hypot(x - tx, y - ty) / MM,
    rotatable: true,
    rotation: opts.rotation,
    ...(opts.from !== undefined ? { from: opts.from, to: opts.to } : {}),
  };
}

const ANCHOR_PADS: Box[] = [
  // Right edge pins (15..20)
  box(2.15, 1.9, 2.75, 2.3),   // pin 15 GND
  box(2.15, 1.1, 2.75, 1.5),   // pin 16 MCLK
  box(2.15, 0.3, 2.75, 0.7),   // pin 17 A3V3
  box(2.15, -0.5, 2.75, -0.1), // pin 18 AGND
  box(2.15, -1.3, 2.75, -0.9), // pin 19 VREF
  box(2.15, -2.1, 2.75, -1.7), // pin 20 LINE_L
  // Bottom edge pins (21..23)
  box(-1.5, -2.75, -1.1, -2.15), // pin 21 I_P
  box(-0.2, -2.75, 0.2, -2.15),  // pin 22 I_N
  box(1.1, -2.75, 1.5, -2.15),   // pin 23 A5V_FB
];

const ANCHOR: Part = {
  ref: "U1",
  name: "CODER · ES8388 音频编解码器",
  frame: box(-2.35, -2.35, 2.35, 2.35),
  bounds: box(-2.75, -2.75, 2.75, 2.75),
  pads: ANCHOR_PADS,
};

function buildBaseMoves(c88OffsetY = 0): Move[] {
  return [
    twoPadPart("R29", "33R 0402", 4.45, 1.3, false, ["MCLK", "MCLK_DRV"], {
      pin: "1",
      targetPin: "16",
      net: "MCLK",
      tx: 2.45,
      ty: 1.3,
      rotation: 0,
    }),
    twoPadPart("C88", "100nF 0402", 4.35, 0.25 + c88OffsetY, true, ["A3V3", "AGND"], {
      pin: "1",
      targetPin: "17",
      net: "A3V3",
      tx: 2.45,
      ty: 0.5,
      rotation: 90,
      from: 0,
      to: 90,
    }),
    twoPadPart("C94", "100nF 0402", 4.25, -1.15, false, ["VREF", "AGND"], {
      pin: "1",
      targetPin: "19",
      net: "VREF",
      tx: 2.45,
      ty: -1.1,
      rotation: 180,
      from: 0,
      to: 180,
    }),
    twoPadPart("C95", "10uF 0603", 6.25, -1.15, false, ["VREF", "AGND"], {
      pin: "1",
      targetPin: "19",
      net: "VREF",
      tx: 2.45,
      ty: -1.1,
      rotation: 180,
    }),
    twoPadPart("R21", "100R 0402", -1.3, -4.15, true, ["I_P", "I_P_OUT"], {
      pin: "1",
      targetPin: "21",
      net: "I_P",
      tx: -1.3,
      ty: -2.45,
      rotation: 90,
      from: 0,
      to: 90,
    }),
    twoPadPart("R22", "100R 0402", 0.0, -4.15, true, ["I_N", "I_N_OUT"], {
      pin: "1",
      targetPin: "22",
      net: "I_N",
      tx: 0.0,
      ty: -2.45,
      rotation: 90,
      from: 0,
      to: 90,
    }),
    twoPadPart("R31", "2.2R 0402", 2.05, -4.05, true, ["A5V_FB", "A5V"], {
      pin: "1",
      targetPin: "23",
      net: "A5V_FB",
      tx: 1.3,
      ty: -2.45,
      rotation: 90,
    }),
  ];
}

function buildRoutes(c88Cleared: boolean): RouteGuide[] {
  return [
    {
      kind: "local",
      ref: "R29",
      pin: "1",
      net: "MCLK",
      points: [pt(2.45, 1.3), pt(3.92, 1.3)],
    },
    {
      kind: "exit",
      ref: "R29",
      pin: "2",
      net: "MCLK_DRV",
      points: c88Cleared
        ? [pt(4.98, 1.3), pt(7.6, 1.3)]
        : [pt(4.98, 1.3), pt(5.55, 1.3)],
      ...(c88Cleared ? {} : { reason: "邻件 C88 上缘遮挡直出通道" }),
    },
    {
      kind: "local",
      ref: "C88",
      pin: "1",
      net: "A3V3",
      points: c88Cleared
        ? [pt(2.45, 0.5), pt(3.55, 0.5), pt(3.95, 0.1), pt(4.35, 0.1)]
        : [pt(2.45, 0.5), pt(4.35, 0.5)],
    },
    {
      kind: "exit",
      ref: "C88",
      pin: "1",
      net: "A3V3",
      points: [pt(4.35, c88Cleared ? 0.1 : 0.5), pt(7.5, c88Cleared ? 0.1 : 0.5)],
    },
    {
      kind: "local",
      ref: "C94",
      pin: "1",
      net: "VREF",
      points: [pt(2.45, -1.1), pt(3.72, -1.15)],
    },
    {
      kind: "local",
      ref: "C95",
      pin: "1",
      net: "VREF",
      points: [pt(3.72, -1.15), pt(4.95, -1.15), pt(5.72, -1.15)],
    },
    {
      kind: "local",
      ref: "R21",
      pin: "1",
      net: "I_P",
      points: [pt(-1.3, -2.45), pt(-1.3, -3.62)],
    },
    {
      kind: "local",
      ref: "R22",
      pin: "1",
      net: "I_N",
      points: [pt(0.0, -2.45), pt(0.0, -3.62)],
    },
    {
      kind: "exit",
      ref: "R21",
      pin: "2",
      net: "I_P_OUT",
      points: [pt(-1.3, -4.68), pt(-1.3, -6.2)],
    },
    {
      kind: "exit",
      ref: "R22",
      pin: "2",
      net: "I_N_OUT",
      points: [pt(0.0, -4.68), pt(0.0, -6.2)],
    },
    {
      kind: "local",
      ref: "R31",
      pin: "1",
      net: "A5V_FB",
      points: [pt(1.3, -2.45), pt(1.3, -3.1), pt(2.05, -3.52)],
    },
  ];
}

function buildReview(c88OffsetY: number, c88Cleared: boolean): Review {
  const moves = buildBaseMoves(c88OffsetY);
  return {
    crop: box(-4.5, -6.9, 8.4, 3.8),
    board: box(-6.0, -7.6, 9.2, 4.4),
    anchor: ANCHOR,
    moves,
    obstacles: [box(-4.1, 1.4, -2.95, 3.1), box(6.3, 2.0, 8.1, 3.3)],
    silkDeferred: true,
    routes: buildRoutes(c88Cleared),
    channels: [
      {
        lanes: [
          { ref: "R21", points: [pt(-1.3, -2.45), pt(-1.3, -3.62)] },
          { ref: "R22", points: [pt(0.0, -2.45), pt(0.0, -3.62)] },
        ],
        bridge: { ref: "C42", bounds: box(-1.95, -5.65, 0.65, -5.05) },
      },
    ],
    priorities: [
      {
        ref: "C94",
        source: "rule",
        reason: "100nF 高频旁路优先靠近 U1.19 VREF，C95 10uF 居外侧",
        met: true,
      },
    ],
    feeds: [
      {
        ref: "R31",
        pin: "2",
        rail: "A5V",
        side: "bottom",
        start: pt(2.05, -4.68),
        end: pt(2.05, -6.2),
        preferred: "bottom",
      },
    ],
    access: {
      affected: c88Cleared
        ? []
        : [{ pin: "16", net: "MCLK", x: 2.45 * MM, y: 1.3 * MM, tx: 5.5 * MM, ty: 1.3 * MM }],
      crossings: 0,
      blocked: c88Cleared ? [] : ["C88"],
    },
    skipped: [
      { ref: "C42", reason: "跨接差分电容，当前成组通道仅预留占位" },
      { ref: "R18", reason: "已位于板内且带既有走线，保留原位" },
    ],
    edge: 0.5,
    gap: 0.3,
  };
}

export interface PcbDemoBundle {
  approval: Approval;
  agentReport: AgentReport;
  extras: PcbWorkbenchExtras;
}

export function createOfflinePcbDemoBundle(): PcbDemoBundle {
  const baselineReview = buildReview(0, false);
  const improvedReview = buildReview(-0.5, true);
  const translationReview = buildReview(0.15, false);

  const scope: Scope = {
    single: true,
    outline: true,
    overLimit: false,
    groups: [
      { kind: "pair", net: "I_P / I_N", refs: ["R21", "R22"], next: ["U3"], bridge: "C42" },
      { kind: "shunt", net: "VREF", refs: ["C94", "C95"] },
    ],
    links: [
      {
        ref: "R29",
        name: "33R 0402",
        net: "MCLK",
        target: "16",
        other: "MCLK_DRV",
        peers: ["U2.PA8"],
        ask: false,
        active: true,
        role: { kind: "series" },
        endpoints: [
          { ref: "U2", pin: "PA8", name: "STM32F407 · MCO1", net: "MCLK_DRV" },
        ],
      },
      {
        ref: "C88",
        name: "100nF 0402",
        net: "A3V3",
        target: "17",
        other: "AGND",
        peers: ["FB2.2"],
        ask: false,
        active: true,
        role: { kind: "shunt", rail: "AGND" },
        endpoints: [
          { ref: "FB2", pin: "2", name: "磁珠 600R@100MHz", net: "A3V3" },
        ],
      },
      {
        ref: "C94",
        name: "100nF 0402",
        net: "VREF",
        target: "19",
        other: "AGND",
        peers: ["C95.1"],
        ask: false,
        active: true,
        role: { kind: "bypass", via: "R31", rail: "AGND" },
        endpoints: [{ ref: "C95", pin: "1", name: "10uF 0603", net: "VREF" }],
      },
      {
        ref: "C95",
        name: "10uF 0603",
        net: "VREF",
        target: "19",
        other: "AGND",
        peers: ["C94.1"],
        ask: false,
        active: true,
        role: { kind: "shunt", rail: "AGND" },
        endpoints: [{ ref: "C94", pin: "1", name: "100nF 0402", net: "VREF" }],
      },
      {
        ref: "R21",
        name: "100R 0402",
        net: "I_P",
        target: "21",
        other: "I_P_OUT",
        peers: ["U3.3"],
        ask: false,
        active: true,
        role: { kind: "series" },
      },
      {
        ref: "R22",
        name: "100R 0402",
        net: "I_N",
        target: "22",
        other: "I_N_OUT",
        peers: ["U3.4"],
        ask: false,
        active: true,
        role: { kind: "series" },
      },
      {
        ref: "R31",
        name: "2.2R 0402",
        net: "A5V_FB",
        target: "23",
        other: "A5V",
        peers: ["U4.OUT"],
        ask: false,
        active: true,
        role: { kind: "feed", rail: "A5V" },
        incomplete: true,
      },
      {
        ref: "R37",
        name: "10k 0402",
        net: "LINE_L",
        target: "20",
        other: "AUX_IN",
        peers: ["J2.2"],
        ask: true,
        active: false,
        incomplete: true,
        endpoints: [{ ref: "J2", pin: "2", name: "3.5mm Audio Jack", net: "AUX_IN" }],
      },
    ],
  };

  const approval: Approval = {
    scope,
    ticket: null, // Permanently null in demo mode — cannot submit to a live board.
    expires: Date.now() + 120_000,
    review: baselineReview,
    translation: translationReview,
    relief: {
      ref: "C88",
      pins: [{ number: "16", net: "MCLK" }],
      deltaNm: 500_000,
      before: baselineReview,
    },
    pcb: "DEMO-CODER",
    editDepth: 0,
  };

  const agentReport: AgentReport = {
    model: "demo / synthetic-coder-verifier",
    summary:
      "C88 上缘压入 U1.16 MCLK 直出通道；建议下移 C88 0.50 mm，清零受阻出口并保留 C94/C95 与 I_P/I_N 成对通道。",
    baseline: {
      missed: 1,
      crossings: 0,
      blocked: 1,
      affected: 1,
      localMm: 1.13,
      bends: 0,
      unresolved: 0,
    },
    attempts: [
      {
        edit: { kind: "move", ref: "C88", rightMm: 0, upMm: -0.5 },
        status: "改善",
        reason: "避开 U1.16 MCLK 外引直出区，同时维持 A3V3 局部滤波路径可控",
        metrics: {
          missed: 0,
          crossings: 0,
          blocked: 0,
          affected: 0,
          localMm: 1.34,
          bends: 2,
          unresolved: 0,
        },
      },
      {
        edit: { kind: "rotate", ref: "C95", turn: 180 },
        status: "无明确改善",
        reason: "脚距微缩但 VREF 折线绕行增加，不采纳",
      },
    ],
    proposed: {
      edit: { kind: "move", ref: "C88", rightMm: 0, upMm: -0.5 },
      review: improvedReview,
      reason: "下移 C88 0.50 mm，将 MCLK 受阻出口从 1 降至 0，未新增交叉或破坏供电入口",
      metrics: {
        missed: 0,
        crossings: 0,
        blocked: 0,
        affected: 0,
        localMm: 1.34,
        bends: 2,
        unresolved: 0,
      },
    },
  };

  const evidence: PcbEvidenceItem[] = [
    {
      id: "ev-mclk",
      ref: "R29",
      pin: "16",
      pinName: "MCLK",
      net: "MCLK",
      summary: "主时钟源端串阻 33Ω · 保护直出不跨阻合并网络",
      source: "schematic",
      verified: true,
    },
    {
      id: "ev-a3v3",
      ref: "C88",
      pin: "17",
      pinName: "AVDD_3V3",
      net: "A3V3",
      summary: "模拟供电脚 100nF 旁路 · 修正后保持可外引",
      source: "schematic",
      verified: true,
    },
    {
      id: "ev-vref",
      ref: "C94",
      pin: "19",
      pinName: "VREF",
      net: "VREF",
      summary: "C94 (100nF) + C95 (10uF) 共用干线/分支对照",
      source: "pcb",
      verified: true,
    },
    {
      id: "ev-a5v",
      ref: "R31",
      pin: "23",
      net: "A5V_FB",
      summary: "经 2.2Ω 接 A5V 电源轨 · 未绑定 circuit.yaml 契约",
      source: "inferred",
      verified: false,
      gapHint: "缺少原理图功能脚名确认，可在此标记或人工纠偏",
    },
  ];

  const constraints: PcbConstraintItem[] = [
    {
      id: "c-anchor",
      kind: "lock_part",
      target: "U1",
      label: "固定主件 U1 (CODER)",
      source: "human",
      satisfied: true,
      detail: "用户已定主件，禁止移动或旋转",
    },
    {
      id: "c-mclk",
      kind: "protect_exit",
      target: "U1.16 · MCLK",
      label: "保护主时钟直出走廊",
      source: "circuit",
      satisfied: false,
      detail: "当前被 C88 上缘轻度侵入，采纳 Agent 试排后清零",
    },
    {
      id: "c-vref",
      kind: "priority_near",
      target: "C94",
      label: "100nF 优先贴近 U1.19",
      source: "circuit",
      satisfied: true,
      detail: "已满足就近无遮挡，C95 排在外侧",
    },
    {
      id: "c-pair",
      kind: "keepout",
      target: "R21 / R22 · C42",
      label: "对称支路成组通道与桥接预留",
      source: "circuit",
      satisfied: true,
      detail: "保持等距平行引出并预留 C42 跨接范围",
    },
  ];

  const copperSegments: PcbCopperSegment[] = [
    {
      id: "cu-mclk",
      layer: "top",
      net: "MCLK",
      widthMm: 0.2,
      status: "proposed",
      fromRef: "U1",
      fromPin: "16",
      toRef: "R29",
      toPin: "1",
      points: [pt(2.45, 1.3), pt(3.92, 1.3)],
      checks: { sameLayer: true, clearanceOk: true, boardEdgeOk: true, connected: true },
    },
    {
      id: "cu-vref-1",
      layer: "top",
      net: "VREF",
      widthMm: 0.25,
      status: "proposed",
      fromRef: "U1",
      fromPin: "19",
      toRef: "C94",
      toPin: "1",
      points: [pt(2.45, -1.1), pt(3.72, -1.15)],
      checks: { sameLayer: true, clearanceOk: true, boardEdgeOk: true, connected: true },
    },
    {
      id: "cu-vref-2",
      layer: "top",
      net: "VREF",
      widthMm: 0.25,
      status: "proposed",
      fromRef: "C94",
      fromPin: "1",
      toRef: "C95",
      toPin: "1",
      points: [pt(3.72, -1.15), pt(4.95, -1.15), pt(5.72, -1.15)],
      checks: { sameLayer: true, clearanceOk: true, boardEdgeOk: true, connected: true },
    },
    {
      id: "cu-existing-1",
      layer: "top",
      net: "DGND_SHIELD",
      widthMm: 0.3,
      status: "preserved",
      fromRef: "U1",
      fromPin: "15",
      points: [pt(2.45, 2.1), pt(3.4, 2.1), pt(4.2, 2.9), pt(6.1, 2.9)],
      checks: { sameLayer: true, clearanceOk: true, boardEdgeOk: true, connected: true },
    },
    {
      id: "cu-a5v-unsup",
      layer: "bottom",
      net: "A5V",
      widthMm: 0.3,
      status: "unsupported",
      fromRef: "R31",
      fromPin: "2",
      points: [pt(2.05, -4.68), pt(2.05, -5.8)],
      checks: { sameLayer: false, clearanceOk: true, boardEdgeOk: true, connected: false },
      reason: "远端电源平面需打过孔换层，M4b 首版列为待处理",
    },
  ];

  return {
    approval,
    agentReport,
    extras: {
      evidence,
      constraints,
      copperSegments,
      demoLabel: "离线演示 · CODER 外围与 M4b 补线原型（严格只读）",
    },
  };
}
