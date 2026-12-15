import { app, BrowserWindow, dialog, Menu, nativeImage, session, shell, Tray } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerPcbShortcut, setPcbMainUrlHandler, showPcbLayout, unregisterPcbShortcut } from './pcbLayout';
import { registerDesktopIpc } from './ipc';
import { PINION_URL, ProcessManager, type DesktopServiceStatus } from './processManager';

const appName = 'JLC EDA-Pi Agents';
const lowMemMode = process.env.EDA_DESKTOP_LOW_MEM === '1' || process.argv.includes('--low-mem');
const splashPath = path.join(__dirname, 'splash.html');
const splashUrl = pathToFileURL(splashPath).href;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | undefined;
let manager: ProcessManager | undefined;
let showingPinion = false;
let restarting: Promise<DesktopServiceStatus> | undefined;
let quitting = false;
let cleanupFinished = false;

function isPinionUrl(target: string): boolean {
  try {
    return new URL(target).origin === PINION_URL;
  } catch {
    return false;
  }
}

function trustedUrl(target: string): boolean {
  return target === splashUrl || isPinionUrl(target);
}

function openExternal(target: string): void {
  try {
    const url = new URL(target);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      void shell.openExternal(url.href).catch(console.error);
    }
  } catch {
    // Ignore invalid navigation targets.
  }
}

function focusWindow(): void {
  if (!mainWindow || quitting) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function openInMainWindow(targetUrl: string): void {
  if (!mainWindow || quitting || !isPinionUrl(targetUrl)) return;
  focusWindow();
  try {
    const parsed = new URL(targetUrl);
    const sessionId = parsed.searchParams.get('session')?.trim();
    const currentUrl = mainWindow.webContents.getURL();
    if (sessionId && isPinionUrl(currentUrl) && !new URL(currentUrl).pathname.startsWith('/pcb-layout')) {
      const safeId = JSON.stringify(sessionId);
      void mainWindow.webContents
        .executeJavaScript(
          `(() => { const id = ${safeId}; try { const u = new URL(window.location.href); u.searchParams.set('session', id); window.history.replaceState(null, '', u.pathname + u.search); } catch {} window.dispatchEvent(new CustomEvent('pinion:open-session', { detail: { sessionId: id } })); })()`,
        )
        .catch(() => {
          void mainWindow?.loadURL(targetUrl).catch(console.error);
        });
      return;
    }
    void mainWindow.loadURL(targetUrl).catch(console.error);
  } catch {
    // ignore invalid URL
  }
}

async function showSplash(): Promise<void> {
  showingPinion = false;
  if (mainWindow && !quitting && mainWindow.webContents.getURL() !== splashUrl) {
    await mainWindow.loadFile(splashPath);
  }
}

function showPinionIfReady(status: DesktopServiceStatus): void {
  if (!mainWindow || quitting || restarting || showingPinion
    || status.daemon.state !== 'online' || status.pinion.state !== 'online') return;
  showingPinion = true;
  void mainWindow.loadURL(PINION_URL).catch(error => {
    if (quitting || !showingPinion) return;
    void showSplash().catch(console.error);
    console.error(error);
  });
}

function restartServices(): Promise<DesktopServiceStatus> {
  if (restarting) return restarting;
  const current = manager;
  if (!current) return Promise.reject(new Error('后台服务尚未初始化'));
  restarting = showSplash().catch(console.error).then(() => current.restart()).finally(() => {
    restarting = undefined;
    showPinionIfReady(current.getStatus());
  });
  return restarting;
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    title: appName,
    width: 1180,
    height: 820,
    minWidth: 720,
    minHeight: 500,
    backgroundColor: '#0b0e14',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  });
  window.once('ready-to-show', focusWindow);
  window.on('closed', () => { mainWindow = null; });
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.origin === PINION_URL && parsed.pathname === '/pcb-layout') {
        showPcbLayout(openInMainWindow);
        return { action: 'deny' };
      }
      if (parsed.origin === PINION_URL) {
        openInMainWindow(url);
        return { action: 'deny' };
      }
    } catch {
      // ignore invalid URL
    }
    openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-frame-navigate', event => {
    if (trustedUrl(event.url)) return;
    event.preventDefault();
    if (event.isMainFrame) openExternal(event.url);
  });
  window.webContents.on('will-redirect', event => {
    if (!trustedUrl(event.url)) event.preventDefault();
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  return window;
}

function createTray(logsDir: string): void {
  // Embedded PNG keeps the tray available without an installed icon theme.
  const icon = nativeImage.createFromBuffer(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAEG0lEQVR4AQEQBO/7AAAAAAAAAAAAAAAAAAAAAAAjS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAjS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8AAAAAAAAAAAAAAAAAI0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8AAAAAAAAAAAAjS5P/I0uT/yNLk/8jS5P/I0uT/+vz//8jS5P/6/P//yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAAAAAAI0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/6/P//yNLk//r8///I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAjS5P/I0uT/yNLk/8jS5P/I0uT/+vz///r8///6/P//+vz///r8///I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/ACNLk/8jS5P/I0uT/+vz///r8///6/P//yNLk/8jS5P/I0uT/+vz///r8///6/P//yNLk/8jS5P/I0uT/yNLk/8AI0uT/yNLk/8jS5P/I0uT/yNLk//r8///I0uT/+vz//8jS5P/6/P//yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAjS5P/I0uT/yNLk//r8///6/P//+vz//8jS5P/I0uT/yNLk//r8///6/P//+vz//8jS5P/I0uT/yNLk/8jS5P/ACNLk/8jS5P/I0uT/yNLk/8jS5P/6/P//+vz///r8///6/P//+vz//8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8AI0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/6/P//yNLk//r8///I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAjS5P/I0uT/yNLk/8jS5P/I0uT/yNLk//r8///I0uT/+vz//8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/AAAAAAAjS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAAAAAAAAAAACNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/AAAAAAAAAAAAAAAAACNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAjS5P/I0uT/yNLk/8jS5P/I0uT/yNLk/8jS5P/I0uT/wAAAAAAAAAAAAAAAAAAAAATLv1s/BKVmAAAAABJRU5ErkJggg==', 'base64'));
  tray = new Tray(icon);
  tray.setToolTip(appName);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: focusWindow },
    { label: 'PCB 外围整理', click: () => showPcbLayout(openInMainWindow) },
    { label: '打开日志目录', click: () => {
      void shell.openPath(logsDir).then(error => {
        if (error) dialog.showErrorBox('无法打开日志目录', error);
      }).catch(console.error);
    } },
    { label: '重启后台服务', click: () => {
      void restartServices().catch(error => dialog.showErrorBox('重启后台服务失败', String(error)));
    } },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]));
  tray.on('click', focusWindow);
}

async function boot(): Promise<void> {
  if (quitting) return;
  const dataDir = app.getPath('userData');
  const logsDir = app.getPath('logs');
  manager = new ProcessManager({
    repoDir: path.resolve(__dirname, '..', '..', '..'),
    runtimeDir: app.isPackaged ? path.join(process.resourcesPath, 'runtime') : undefined,
    dataDir,
    logsDir,
    preferDev: process.argv.includes('--dev'),
    onStatusChange: showPinionIfReady,
  });
  registerDesktopIpc({
    window: () => mainWindow,
    trustedUrl,
    platform: {
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      lowMemMode,
    },
    getServiceStatus: async () => manager!.getStatus(),
    restartServices,
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  mainWindow = createMainWindow();
  await showSplash();
  if (quitting) return;
  try {
    createTray(logsDir);
  } catch (error) {
    console.error('无法初始化系统托盘', error);
  }
  setPcbMainUrlHandler(openInMainWindow);
  await manager.start();
  if (!quitting) registerPcbShortcut(openInMainWindow);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName(appName);
  if (lowMemMode) {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('force-prefers-reduced-motion');
  }
  app.on('second-instance', focusWindow);
  app.on('will-quit', unregisterPcbShortcut);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (cleanupFinished || !manager) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void manager.stop().catch(console.error).finally(() => {
      cleanupFinished = true;
      tray?.destroy();
      app.quit();
    });
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  void app.whenReady().then(boot).catch(error => {
    dialog.showErrorBox(appName, String(error));
    app.quit();
  });
}
