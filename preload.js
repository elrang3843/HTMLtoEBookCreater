/**
 * Preload Script - Secure IPC Bridge
 * Exposes only whitelisted APIs to the renderer process
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // File operations
  openFileDialog: () => ipcRenderer.invoke('dialog-open-file'),
  savePdfDialog: (defaultName) => ipcRenderer.invoke('dialog-save-pdf', defaultName),
  readHtmlFile: (filePath) => ipcRenderer.invoke('read-html-file', filePath),
  fetchUrl: (url) => ipcRenderer.invoke('fetch-url', url),
  savePdf: (filePath, bytes) => ipcRenderer.invoke('save-pdf', { filePath, bytes }),
  readResource: (resourcePath) => ipcRenderer.invoke('read-resource', resourcePath),
  showInFolder: (filePath) => ipcRenderer.invoke('show-item-in-folder', filePath),
  getVmmStats: () => ipcRenderer.invoke('get-vmm-stats'),

  // Event listeners (main → renderer)
  onLoadProgress: (cb) => ipcRenderer.on('load-progress', (_, data) => cb(data)),
  onVmmStats: (cb) => ipcRenderer.on('vmm-stats', (_, data) => cb(data)),
  onMenuOpenFile: (cb) => ipcRenderer.on('menu-open-file', () => cb()),
  onMenuOpenUrl: (cb) => ipcRenderer.on('menu-open-url', () => cb()),
  onMenuExportPdf: (cb) => ipcRenderer.on('menu-export-pdf', () => cb()),
  onMenuAbout: (cb) => ipcRenderer.on('menu-about', () => cb()),

  // Remove all listeners (cleanup)
  removeAllListeners: (channel) => ipcRenderer.removeAllListeners(channel)
});
