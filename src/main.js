// NiceMoves - Electron main process: window, file dialogs, and the bridge to the ffmpeg engine.
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const engine = require('./engine');

let win = null;
let allowClose = false;
let exportAbort = null;
let previewAbort = null;
const previewRoot = path.join(os.tmpdir(), 'NiceMoves', `preview-${process.pid}`);

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 940, minWidth: 1000, minHeight: 680,
    backgroundColor: '#111a23',
    title: 'NiceMoves',
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', e => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('app:close-requested');
  });
}

app.whenReady().then(() => {
  // Let the page use MIDI controllers without a prompt.
  const ok = p => p === 'midi' || p === 'midiSysex';
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(ok(perm)));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ok(perm));
  createWindow();
  const file = process.argv.find(a => /\.nicemoves$/i.test(a));
  if (file) win.webContents.once('did-finish-load', () => win.webContents.send('app:open-project', file));
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', (e, argv) => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  const file = argv.find(a => /\.nicemoves$/i.test(a));
  if (file) win.webContents.send('app:open-project', file);
});

function cleanupTemp() { try { fs.rmSync(previewRoot, { recursive: true, force: true }); } catch (_) {} }
app.on('window-all-closed', () => { cleanupTemp(); app.quit(); });
app.on('before-quit', () => { if (exportAbort) exportAbort.abort(); if (previewAbort) previewAbort.abort(); });

// ---------- dialogs & files ----------
const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'mts', 'm2ts', 'webm', 'insv', 'lrv'];
const AUDIO_EXT = ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac', 'aif', 'aiff', 'opus'];

ipcMain.handle('dlg:open', async (e, kind, startDir) => {
  const filters = kind === 'video' ? [{ name: 'Video clips', extensions: VIDEO_EXT }]
    : kind === 'audio' ? [{ name: 'Audio', extensions: AUDIO_EXT }]
    : [{ name: 'NiceMoves project', extensions: ['nicemoves'] }];
  filters.push({ name: 'All files', extensions: ['*'] });
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters, defaultPath: startDir || undefined });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dlg:save', async (e, kind, defaultPath) => {
  const filters = kind === 'mp4' ? [{ name: 'MP4 video (H.264)', extensions: ['mp4'] }]
    : kind === 'mov' ? [{ name: 'QuickTime (ProRes 422 HQ)', extensions: ['mov'] }]
    : [{ name: 'NiceMoves project', extensions: ['nicemoves'] }];
  const r = await dialog.showSaveDialog(win, { defaultPath, filters });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('dlg:ask', async (e, opts) => {
  const r = await dialog.showMessageBox(win, { type: opts.type || 'question', buttons: opts.buttons, defaultId: 0, cancelId: opts.cancelId ?? opts.buttons.length - 1, title: 'NiceMoves', message: opts.message, detail: opts.detail || '' });
  return r.response;
});

ipcMain.handle('fs:readText', (e, p) => fs.readFileSync(p, 'utf8'));
ipcMain.handle('fs:writeText', (e, p, text) => {
  const tmp = p + '.saving';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, p);
  return true;
});
ipcMain.handle('fs:exists', (e, p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
ipcMain.handle('fs:readBinary', (e, p) => {
  const b = fs.readFileSync(p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
});
ipcMain.handle('shell:showItem', (e, p) => shell.showItemInFolder(p));
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.on('app:really-close', () => { allowClose = true; if (win) win.close(); });
ipcMain.on('app:set-title', (e, t) => { if (win) win.setTitle(t); });

// ---------- video ----------
ipcMain.handle('video:load', async (e, file) => {
  if (previewAbort) previewAbort.abort();
  const ac = new AbortController();
  previewAbort = ac;
  const info = await engine.probe(file);
  const dir = path.join(previewRoot, String(Date.now()));
  try { fs.rmSync(previewRoot, { recursive: true, force: true }); } catch (_) {}
  const pv = await engine.extractPreview(file, info, dir, {
    signal: ac.signal,
    onProgress: v => { if (win) win.webContents.send('video:progress', v); }
  });
  if (previewAbort === ac) previewAbort = null;
  return { info, frames: pv.count, previewWidth: pv.width, urls: pv.files.map(f => pathToFileURL(f).href) };
});

// ---------- export ----------
ipcMain.handle('export:run', async (e, opts) => {
  if (exportAbort) throw new Error('An export is already running.');
  exportAbort = new AbortController();
  try {
    return await engine.exportVideo(opts, {
      signal: exportAbort.signal,
      onProgress: p => { if (win) win.webContents.send('export:progress', p); }
    });
  } finally {
    exportAbort = null;
  }
});
ipcMain.handle('export:cancel', () => { if (exportAbort) exportAbort.abort(); return true; });
