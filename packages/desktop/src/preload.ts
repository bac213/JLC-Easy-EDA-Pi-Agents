import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridge } from './ipc';

const desktopBridge: DesktopBridge = {
  isDesktop: true,
  getPlatformInfo: () => ipcRenderer.invoke('desktop:getPlatformInfo'),
  selectDirectory: options => ipcRenderer.invoke('desktop:selectDirectory', options),
  openPath: targetPath => ipcRenderer.invoke('desktop:openPath', targetPath),
  showItemInFolder: targetPath => ipcRenderer.invoke('desktop:showItemInFolder', targetPath),
  getServiceStatus: () => ipcRenderer.invoke('desktop:getServiceStatus'),
  restartServices: () => ipcRenderer.invoke('desktop:restartServices'),
};

contextBridge.exposeInMainWorld('desktopBridge', desktopBridge);
