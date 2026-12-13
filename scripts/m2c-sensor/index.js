// Each menu invocation may have a fresh JS scope. Register the report reader in
// the same invocation as the event callback, so both close over the same run.
var edaEsbuildExportName = (() => {
  const listenerId = 'eda-pi-m2c-sensor-pcb';
  const namespace = 'piM2c7855';
  const toast = (message, type = 'info') => eda.sys_Message.showToastMessage(`M2c · ${message}`, type, 3);
  const active = () => eda.pcb_Event.isEventListenerAlreadyExist(listenerId);

  function detach() {
    if (active()) eda.pcb_Event.removeEventListener(listenerId);
    if (active()) throw new Error('未能停止原监听');
  }

  function start(mode) {
    const records = [];
    const runId = String(Date.now());
    let count = 0;
    function record(type, props) {
      // Do not store raw payloads (may contain board data or circular objects).
      const sample = Array.isArray(props) ? props[0] : props;
      const fields = Object.keys(sample ?? {}).slice(0, 16);
      const size = Array.isArray(props) ? props.length : null;
      records.push({ seq: ++count, time: Date.now(), type, size, fields });
      if (records.length > 64) records.shift();
      if (count === 1) toast(`收到首个事件：${type} · 批次 ${runId.slice(-6)}`, 'success');
    }
    function report() {
      return { runId, active: active(), mode, count, recent: records.slice() };
    }
    try {
      detach();
      eda.sys_ExternalApi.unregister(namespace, 'getReport');
      eda.sys_ExternalApi.register(namespace, 'getReport', report, {
        title: 'Pi M2c 只读事件摘要', description: '读取本轮监听的计数和最近 64 条事件的结构，不含图元内容。',
        params: [], returns: { type: 'object', description: 'runId, active, mode, count, recent' },
      });
      if (mode === '选中') eda.pcb_Event.addMouseEventListener(listenerId, 'selected', record, false);
      else eda.pcb_Event.addPrimitiveEventListener(listenerId, 'all', record, false);
      if (!active()) throw new Error('注册后未查到监听器');
      toast(`已开始监听${mode} · 批次 ${runId.slice(-6)}`);
    } catch (error) { toast(`启动失败：${String(error)}`, 'error'); }
  }

  async function getReport() {
    const data = await external.piM2c7855.getReport();
    if (!data?.runId || !Array.isArray(data.recent) || !Number.isInteger(data.count)) {
      throw new Error('未读到有效的监听批次');
    }
    return data;
  }

  async function showReport() {
    let text;
    try {
      const report = await getReport();
      const lines = report.recent.slice(-10).map(r => `#${r.seq} ${r.type} ${r.size === null ? '' : `数组长度 ${r.size}`}`);
      const status = report.active ? `监听中：${report.mode}` : '已停止';
      text = [`批次 ${report.runId.slice(-6)} · ${status} · 共 ${report.count} 次回调`, ...lines].join('\n');
    } catch (error) {
      text = `本轮记录不可用，无法判断回调次数。请确认已开始监听。\n${String(error)}`;
    }
    eda.sys_Dialog.showInformationMessage(text, 'Pi M2c 探针 0.1.1', '关闭');
  }

  function stop() {
    try { detach(); toast('已停止，可查看本轮记录'); }
    catch (error) { toast(String(error), 'error'); }
  }

  return { activate() {}, watchSelection: () => start('选中'), watchChanges: () => start('图元变化'), getReport, showReport, stop };
})();
