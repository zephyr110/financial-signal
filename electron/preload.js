'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  selectAndImportDb: () => ipcRenderer.invoke('app:select-and-import-db'),
  createFreshDb: () => ipcRenderer.invoke('app:create-fresh-db'),
  openDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  getInfo: () => ipcRenderer.invoke('app:get-info'),
  fetchNow: () => ipcRenderer.invoke('app:fetch-now'),
  getScheduler: () => ipcRenderer.invoke('app:get-scheduler'),
  setScheduler: (patch) => ipcRenderer.invoke('app:set-scheduler', patch),
  getUiRefresh: () => ipcRenderer.invoke('app:get-ui-refresh'),
  setUiRefresh: (patch) => ipcRenderer.invoke('app:set-ui-refresh', patch),
});
