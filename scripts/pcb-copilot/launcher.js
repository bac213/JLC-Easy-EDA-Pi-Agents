// M3c: no iframe, solver, listener, selection change or write API. The fragment
// pins the triggering tab without putting identifiers in HTTP access logs.
var edaEsbuildExportName = (() => {
  async function reviewSelection() {
    try {
      const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      if (d?.documentType !== 3 || !d.tabId) throw Error('请先打开 PCB');
      const ids = await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId();
      if (!Array.isArray(ids) || !ids.length) throw Error('请选择一颗已放好的主件');
      await eda.sys_Window.open('http://127.0.0.1:49630/pcb-layout#tab=' + encodeURIComponent(d.tabId));
    } catch (error) {
      eda.sys_Dialog.showInformationMessage(String(error), 'Pi 布局 · 未执行', '关闭');
    }
  }
  return { activate() {}, reviewSelection };
})();
