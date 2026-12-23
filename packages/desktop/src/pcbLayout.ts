import { BrowserWindow, globalShortcut, screen } from 'electron';
import { PINION_URL } from './processManager';

// This is an unprivileged Pinion page, not a second privileged main window.
// No preload, webview, navigation, or direct CLI/IPC access.
const url = `${PINION_URL}/pcb-layout`;
const shortcut = 'CommandOrControl+Alt+P';
let panel: BrowserWindow | undefined;
let registered = false;
let openMainUrlHandler: ((targetUrl: string) => void) | undefined;

function isSamePcbPage(target: string): boolean {
  try {
    const parsed = new URL(target);
    return parsed.origin === PINION_URL && parsed.pathname === '/pcb-layout';
  } catch {
    return false;
  }
}

function isMainPinionUrl(target: string): boolean {
  try {
    const parsed = new URL(target);
    return parsed.origin === PINION_URL && parsed.pathname !== '/pcb-layout';
  } catch {
    return false;
  }
}

function reveal(window: BrowserWindow, area: Electron.Rectangle) {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  const b = window.getBounds();
  // Preserve a hand-positioned panel on this display. Recenter a panel left
  // on another display (including negative desktop coordinates) without reloading.
  if (b.x < area.x || b.y < area.y || b.x+b.width > area.x+area.width || b.y+b.height > area.y+area.height) {
    window.setBounds(centered(area, b.width, b.height));
  }
  window.setAlwaysOnTop(true);
  window.show();
  window.moveTop();
  window.focus();
}

function centered(area: Electron.Rectangle, w: number, h: number) {
  const width = Math.min(w, area.width), height = Math.min(h, area.height);
  return { width, height, x: area.x + Math.floor((area.width-width)/2), y: area.y + Math.floor((area.height-height)/2) };
}

export function setPcbMainUrlHandler(handler?: (targetUrl: string) => void) {
  openMainUrlHandler = handler;
}

export function showPcbLayout(onOpenMainUrl?: (targetUrl: string) => void) {
  if (onOpenMainUrl) openMainUrlHandler = onOpenMainUrl;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (panel && !panel.isDestroyed()) {
    reveal(panel, workArea);
    return;
  }
  const window = new BrowserWindow({
    title: 'EDA Pi Agent · PCB 外围整理', ...centered(workArea, 1000, 690),
    minWidth: Math.min(workArea.width, 760), minHeight: Math.min(workArea.height, 500),
    show: false, autoHideMenuBar: true, alwaysOnTop: true, backgroundColor: '#0b0e14',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  panel = window;
  window.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (isMainPinionUrl(targetUrl)) {
      openMainUrlHandler?.(targetUrl);
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', e => {
    if (isSamePcbPage(e.url)) return;
    e.preventDefault();
    if (isMainPinionUrl(e.url)) openMainUrlHandler?.(e.url);
  });
  window.webContents.on('will-redirect', e => { if (!isSamePcbPage(e.url)) e.preventDefault(); });
  window.webContents.on('will-attach-webview', e => e.preventDefault());
  window.on('page-title-updated', e => e.preventDefault());
  window.once('ready-to-show', () => reveal(window, workArea));
  window.once('closed', () => { if (panel === window) panel = undefined; });
  void window.loadURL(url).catch(error => {
    console.error('PCB preview unavailable', error);
    if (!window.isDestroyed()) window.close();
  });
}

export function registerPcbShortcut(onOpenMainUrl?: (targetUrl: string) => void) {
  if (onOpenMainUrl) openMainUrlHandler = onOpenMainUrl;
  if (!registered) registered = globalShortcut.register(shortcut, () => showPcbLayout());
  if (!registered) console.warn('PCB 快捷键被占用，可从托盘打开外围整理');
}
export function unregisterPcbShortcut() {
  if (registered) globalShortcut.unregister(shortcut);
  registered = false;
}
