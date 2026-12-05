import { describe, expect, test } from "bun:test";
import {
  clearPendingDialog,
  getPendingDialogs,
  subscribe,
} from "../lib/pi/manager";
import type { PiEvent } from "../lib/pi/types";

describe("pending extension_ui_request dialog replay", () => {
  test("replays pending dialogs to late-joining SSE subscribers and stops after clearPendingDialog", () => {
    const webId = `test-dialog-${Date.now()}`;
    // 1. Seed a placeholder entry via an initial subscriber, then detach (simulating background subsession)
    const unsub0 = subscribe(webId, () => {});
    unsub0();

    // Inject a pending dialog directly through global managed map (same path onEvent uses)
    const entry = (globalThis as unknown as {
      __pinionManaged?: Map<string, { pendingDialogs: Map<string, PiEvent> }>;
    }).__pinionManaged?.get(webId);
    expect(entry).toBeDefined();

    const dialogEv: PiEvent = {
      type: "extension_ui_request",
      id: "dlg-ask-1",
      method: "editor",
      title: "T1-power 冲突拍板",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "T1-power 冲突拍板",
        questions: [{ id: "q1", question: "D1 方向？", options: ["反转", "保持"] }],
      }),
    };
    entry!.pendingDialogs.set("dlg-ask-1", dialogEv);
    expect(getPendingDialogs(webId)).toHaveLength(1);

    // 2. Late subscriber (user clicking into background subsession or refreshing browser) MUST receive replay!
    const received: PiEvent[] = [];
    const unsub1 = subscribe(webId, (ev) => received.push(ev));
    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe("dlg-ask-1");
    unsub1();

    // 3. After user answers (clearPendingDialog), subsequent reconnects MUST NOT replay it again
    clearPendingDialog(webId, "dlg-ask-1");
    expect(getPendingDialogs(webId)).toHaveLength(0);

    const receivedAfter: PiEvent[] = [];
    const unsub2 = subscribe(webId, (ev) => receivedAfter.push(ev));
    expect(receivedAfter).toHaveLength(0);
    unsub2();
  });
});
