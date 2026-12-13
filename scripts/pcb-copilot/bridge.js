// The window owns no write capability beyond a one-time confirmation of the displayed plan.
const get = id => document.getElementById(id);
const apply = get('apply'), cancel = get('cancel'), statusText = get('status');
try {
  const bus = eda.sys_MessageBus;
  cancel.onclick = () => eda.sys_IFrame.closeIFrame('piPeripheralReview');
  const wait = setTimeout(() => { statusText.textContent = '未收到预览，请关闭后重试。没有写入。'; }, 8000);
  bus.subscribeOnce('piReviewDrawing', ({ html, count, token }) => {
    clearTimeout(wait);
    cancel.onclick = async () => {
      if (!cancel.disabled) {
        bus.publish(token + 'Close', true);
        await eda.sys_IFrame.closeIFrame('piPeripheralReview');
      }
    };
    get('review').innerHTML = html;
    statusText.textContent = count ? '仅平移绿色器件，保留面和角度。确认后请勿切页或编辑。\n这是占用预检，不替代官方 DRC。' : '未找到适合整理的外围件，未写入。';
    if (!count) return;
    apply.textContent = `确认平移 ${count} 件`;
    apply.disabled = false;
    apply.onclick = event => {
      if (!event.isTrusted || apply.disabled) return;
      apply.disabled = cancel.disabled = true;
      statusText.textContent = '正在复核、整组写入并回读，请勿切页或编辑。';
      bus.subscribeOnce(token + 'Result', result => {
        statusText.textContent = result;
        cancel.disabled = false;
        apply.hidden = true;
      });
      bus.publish(token, 'confirm');
    };
  });
  bus.publish('piReviewReady', true);
} catch (error) { statusText.textContent = '预览连接失败，未写入。' + String(error); }
