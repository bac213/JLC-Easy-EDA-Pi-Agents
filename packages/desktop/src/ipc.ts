import { BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DesktopServiceStatus } from './processManager';

interface PlatformInfo {
  platform: NodeJS.Platform;
  arch: string;
  electronVersion: string;
  lowMemMode: boolean;
}

interface DirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface DesktopBridge {
  isDesktop: true;
  getPlatformInfo(): Promise<PlatformInfo>;
  selectDirectory(options?: DirectoryOptions): Promise<string | null>;
  openPath(targetPath: string): Promise<string>;
  showItemInFolder(targetPath: string): Promise<void>;
  getServiceStatus(): Promise<DesktopServiceStatus>;
  restartServices(): Promise<DesktopServiceStatus>;
}

interface IpcOptions {
  window: () => BrowserWindow | null;
  trustedUrl: (url: string) => boolean;
  platform: PlatformInfo;
  getServiceStatus: DesktopBridge['getServiceStatus'];
  restartServices: DesktopBridge['restartServices'];
}

function localPath(value: unknown): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')
    || (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(value))) {
    throw new TypeError('需要本机绝对路径');
  }
  return path.normalize(value);
}

async function existingLocalPath(value: unknown): Promise<string> {
  return localPath(await realpath(localPath(value)));
}

const executableExtensions = new Set([
  '.app', '.application', '.appref-ms', '.bat', '.cmd', '.com', '.cpl', '.desktop', '.exe',
  '.hta', '.js', '.jse', '.lnk', '.msc', '.msi', '.msp', '.pif', '.ps1', '.reg', '.scr',
  '.sh', '.url', '.vbe', '.vbs', '.wsf', '.wsh',
]);

export function registerDesktopIpc(options: IpcOptions): void {
  const handle = (
    method: Exclude<keyof DesktopBridge, 'isDesktop'>,
    handler: (window: BrowserWindow, value: unknown) => unknown,
  ) => {
    ipcMain.handle('desktop:' + method, (event: IpcMainInvokeEvent, value: unknown) => {
      const window = options.window();
      const frame = event.senderFrame;
      if (!window || event.sender !== window.webContents || !frame
        || frame !== event.sender.mainFrame || !options.trustedUrl(frame.url)) {
        throw new Error('无权调用桌面接口');
      }
      return handler(window, value);
    });
  };

  handle('getPlatformInfo', () => options.platform);
  handle('getServiceStatus', () => options.getServiceStatus());
  handle('restartServices', () => options.restartServices());

  handle('selectDirectory', async (window, input) => {
    if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
      throw new TypeError('目录选择参数无效');
    }
    const value = (input ?? {}) as Record<string, unknown>;
    const title = typeof value.title === 'string' ? value.title.slice(0, 256) : undefined;
    const defaultPath = value.defaultPath === undefined ? undefined : localPath(value.defaultPath);
    const result = await dialog.showOpenDialog(window, { title, defaultPath, properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  handle('openPath', async (_window, value) => {
    const target = await existingLocalPath(value);
    const info = await stat(target);
    const executable = executableExtensions.has(path.extname(target).toLowerCase())
      || (process.platform !== 'win32' && info.isFile() && (info.mode & 0o111) !== 0);
    if (executable || (!info.isFile() && !info.isDirectory())) throw new Error('无法打开此文件类型');
    return shell.openPath(target);
  });

  handle('showItemInFolder', async (_window, value) => {
    shell.showItemInFolder(await existingLocalPath(value));
  });
}
