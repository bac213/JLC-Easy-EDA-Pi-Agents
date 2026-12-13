import { preview } from '../../packages/agent-daemon/src/pcb/peripheralTransaction.ts';
import { renderReview } from '../../packages/agent-daemon/src/pcb/peripheralView.ts';

export function activate() {}
const frame = 'piPeripheralReview';
let busy = false;
export async function reviewSelection() {
  if (busy) return;
  busy = true;
  let writing = false, closed = false;
  const tasks = [];
  function dispose() {
    if (closed) return;
    closed = true;
    busy = false;
    for (const task of tasks) task.cancel();
  }
  try {
    const pending = await preview(eda);
    const { html, count } = renderReview(pending.scene, pending.plan);
    const bus = eda.sys_MessageBus;
    const token = `piReview${Date.now()}${Math.random().toString(36).slice(2)}`;
    // Private bus only: no external API, no inbound geometry, one consent per preview.
    tasks.push(bus.subscribeOnce('piReviewReady', () => {
      if (closed) return;
      tasks.push(bus.subscribeOnce(token + 'Close', () => { if (!writing) dispose(); }));
      if (count) tasks.push(bus.subscribeOnce(token, async value => {
        if (closed || writing || value !== 'confirm') return;
        writing = true;
        let result;
        try {
          const n = await pending.confirm();
          result = `已平移 ${n} 件并回读核验，未自动保存。可立即按一次 Ctrl+Z 整组撤销。`;
        } catch (e) { result = String(e); }
        finally { writing = false; }
        bus.publish(token + 'Result', result);
      }));
      bus.publish('piReviewDrawing', { html, count, token });
    }));
    const opened = await eda.sys_IFrame.openIFrame('/iframe/index.html', 920, 660, frame, {
      grayscaleMask: true, minimizeButton: false, maximizeButton: true,
      onBeforeCloseCallFn: () => !writing,
      buttonCallbackFn: button => { if (button === 'close') dispose(); },
    });
    if (!opened) throw Error('预览窗口未打开');
  } catch (e) {
    dispose();
    eda.sys_Dialog.showInformationMessage(String(e), 'Pi 布局 · 未执行', '关闭');
  }
}
