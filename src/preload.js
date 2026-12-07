'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('nm', {
  openDialog: (kind, startDir) => ipcRenderer.invoke('dlg:open', kind, startDir),
  saveDialog: (kind, defaultPath) => ipcRenderer.invoke('dlg:save', kind, defaultPath),
  ask: opts => ipcRenderer.invoke('dlg:ask', opts),
  readText: p => ipcRenderer.invoke('fs:readText', p),
  writeText: (p, t) => ipcRenderer.invoke('fs:writeText', p, t),
  exists: p => ipcRenderer.invoke('fs:exists', p),
  readBinary: p => ipcRenderer.invoke('fs:readBinary', p),
  showItem: p => ipcRenderer.invoke('shell:showItem', p),
  version: () => ipcRenderer.invoke('app:version'),
  loadVideo: p => ipcRenderer.invoke('video:load', p),
  runExport: o => ipcRenderer.invoke('export:run', o),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  pathForFile: f => webUtils.getPathForFile(f),
  setTitle: t => ipcRenderer.send('app:set-title', t),
  reallyClose: () => ipcRenderer.send('app:really-close'),
  on: (ch, fn) => {
    const allowed = ['video:progress', 'export:progress', 'app:close-requested', 'app:open-project'];
    if (!allowed.includes(ch)) return;
    ipcRenderer.on(ch, (e, ...a) => fn(...a));
  }
});
