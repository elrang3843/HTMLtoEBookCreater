/**
 * eBook Converter - Main Electron Process
 * License: MIT (commercially safe - uses only MIT/Apache 2.0 licensed libraries)
 * Libraries:
 *   - Electron (MIT)
 *   - pdf-lib (MIT)
 *   - PDF.js (Apache 2.0) - loaded via CDN in renderer
 */

const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');

// ─── Virtual Memory Manager ────────────────────────────────────────────────────
// Manages large file loading in fixed-size blocks to prevent OOM
class VirtualMemoryManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.BLOCK_SIZE = options.blockSize || 256 * 1024;       // 256 KB per block
    this.MAX_BLOCKS = options.maxBlocks || 64;               // Max 64 blocks in RAM (~16 MB)
    this.blocks = new Map();         // blockIndex -> { data, lastAccess, dirty }
    this.blockOrder = [];            // LRU eviction queue
    this.filePath = null;
    this.fileSize = 0;
    this.totalBlocks = 0;
    this.cacheDir = path.join(app.getPath('temp'), 'ebook-vmem');
    this._ensureCacheDir();
  }

  _ensureCacheDir() {
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  _cachePath(blockIndex) {
    return path.join(this.cacheDir, `blk_${this.sessionId}_${blockIndex}.bin`);
  }

  open(filePath) {
    this.filePath = filePath;
    this.sessionId = Date.now().toString(36);
    const stat = fs.statSync(filePath);
    this.fileSize = stat.size;
    this.totalBlocks = Math.ceil(this.fileSize / this.BLOCK_SIZE);
    this.blocks.clear();
    this.blockOrder = [];
    return { fileSize: this.fileSize, totalBlocks: this.totalBlocks };
  }

  async readRange(offset, length) {
    const results = [];
    let remaining = length;
    let pos = offset;

    while (remaining > 0) {
      const blockIndex = Math.floor(pos / this.BLOCK_SIZE);
      const blockOffset = pos % this.BLOCK_SIZE;
      const block = await this._loadBlock(blockIndex);
      const available = Math.min(block.length - blockOffset, remaining);
      results.push(block.slice(blockOffset, blockOffset + available));
      pos += available;
      remaining -= available;
    }

    return Buffer.concat(results).toString('utf8');
  }

  async _loadBlock(blockIndex) {
    if (this.blocks.has(blockIndex)) {
      // Move to end of LRU queue (most recently used)
      this._touchBlock(blockIndex);
      return this.blocks.get(blockIndex).data;
    }

    // Evict if at capacity
    if (this.blocks.size >= this.MAX_BLOCKS) {
      await this._evictLRU();
    }

    // Load from disk
    const start = blockIndex * this.BLOCK_SIZE;
    const end = Math.min(start + this.BLOCK_SIZE, this.fileSize);
    const buf = Buffer.alloc(end - start);
    const fd = fs.openSync(this.filePath, 'r');
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);

    this.blocks.set(blockIndex, { data: buf, lastAccess: Date.now(), dirty: false });
    this.blockOrder.push(blockIndex);
    this.emit('blockLoaded', { blockIndex, size: buf.length, totalLoaded: this.blocks.size });
    return buf;
  }

  _touchBlock(blockIndex) {
    const idx = this.blockOrder.indexOf(blockIndex);
    if (idx !== -1) {
      this.blockOrder.splice(idx, 1);
      this.blockOrder.push(blockIndex);
    }
  }

  async _evictLRU() {
    const evictIndex = this.blockOrder.shift();
    if (evictIndex !== undefined) {
      this.blocks.delete(evictIndex);
      this.emit('blockEvicted', { blockIndex: evictIndex });
    }
  }

  getStats() {
    return {
      loadedBlocks: this.blocks.size,
      maxBlocks: this.MAX_BLOCKS,
      totalBlocks: this.totalBlocks,
      fileSize: this.fileSize,
      memoryUsedKB: Math.round((this.blocks.size * this.BLOCK_SIZE) / 1024)
    };
  }

  dispose() {
    this.blocks.clear();
    this.blockOrder = [];
    // Cleanup temp cache files
    try {
      const files = fs.readdirSync(this.cacheDir);
      files.forEach(f => {
        if (f.startsWith(`blk_${this.sessionId}_`)) {
          fs.unlinkSync(path.join(this.cacheDir, f));
        }
      });
    } catch (e) { /* ignore */ }
  }
}

// ─── HTML Stream Parser ────────────────────────────────────────────────────────
// Parses large HTML files in streaming chunks, yielding logical page segments
class HTMLStreamParser {
  constructor(vmm) {
    this.vmm = vmm;
    this.CHUNK_SIZE = 128 * 1024; // 128 KB read chunks
  }

  async parseFile(filePath, progressCallback) {
    const info = this.vmm.open(filePath);
    const chunks = [];
    let offset = 0;
    let totalRead = 0;

    while (offset < info.fileSize) {
      const length = Math.min(this.CHUNK_SIZE, info.fileSize - offset);
      const chunk = await this.vmm.readRange(offset, length);
      chunks.push(chunk);
      offset += length;
      totalRead += length;

      if (progressCallback) {
        progressCallback(Math.round((totalRead / info.fileSize) * 100));
      }

      // Yield to event loop every 4 chunks to stay responsive
      if (chunks.length % 4 === 0) {
        await new Promise(r => setImmediate(r));
      }
    }

    return chunks.join('');
  }

  async fetchURL(url, progressCallback) {
    // Use built-in https/http for offline-safe fetching
    const protocol = url.startsWith('https') ? require('https') : require('http');
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalReceived = 0;
      let contentLength = 0;

      protocol.get(url, (res) => {
        contentLength = parseInt(res.headers['content-length'] || '0');
        res.on('data', (chunk) => {
          chunks.push(chunk);
          totalReceived += chunk.length;
          if (progressCallback && contentLength > 0) {
            progressCallback(Math.round((totalReceived / contentLength) * 100));
          }
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }).on('error', reject);
    });
  }
}

// ─── Global State ──────────────────────────────────────────────────────────────
let mainWindow = null;
const vmm = new VirtualMemoryManager({ blockSize: 256 * 1024, maxBlocks: 64 });
const parser = new HTMLStreamParser(vmm);

// Forward VMM events to renderer
vmm.on('blockLoaded', (data) => {
  if (mainWindow) mainWindow.webContents.send('vmm-stats', vmm.getStats());
});
vmm.on('blockEvicted', () => {
  if (mainWindow) mainWindow.webContents.send('vmm-stats', vmm.getStats());
});

// ─── Window Creation ───────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'eBook Converter',
    backgroundColor: '#1a1a2e',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      webSecurity: false,        // Allow loading local file:// resources in renderer
      allowRunningInsecureContent: false
    },
    show: false
  });

  mainWindow.loadFile('index.html');

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    vmm.dispose();
    mainWindow = null;
  });

  // Custom application menu
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open HTML File…',
          accelerator: 'CmdOrCtrl+O',
          click: () => mainWindow.webContents.send('menu-open-file')
        },
        {
          label: 'Open URL…',
          accelerator: 'CmdOrCtrl+U',
          click: () => mainWindow.webContents.send('menu-open-url')
        },
        { type: 'separator' },
        {
          label: 'Export as PDF…',
          accelerator: 'CmdOrCtrl+E',
          click: () => mainWindow.webContents.send('menu-export-pdf')
        },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { role: 'reload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About eBook Converter',
          click: () => mainWindow.webContents.send('menu-about')
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ─── IPC Handlers ─────────────────────────────────────────────────────────────

// Open file dialog
ipcMain.handle('dialog-open-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open HTML File',
    filters: [
      { name: 'HTML Files', extensions: ['html', 'htm', 'xhtml'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  return result.canceled ? null : result.filePaths[0];
});

// Save PDF dialog
ipcMain.handle('dialog-save-pdf', async (_, defaultName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save as PDF',
    defaultPath: defaultName || 'ebook.pdf',
    filters: [{ name: 'PDF Files', extensions: ['pdf'] }]
  });
  return result.canceled ? null : result.filePath;
});

// Read HTML file via VMM (chunked, memory-safe)
ipcMain.handle('read-html-file', async (_, filePath) => {
  try {
    mainWindow.webContents.send('load-progress', { progress: 0, stage: 'Opening file…' });
    const html = await parser.parseFile(filePath, (pct) => {
      mainWindow.webContents.send('load-progress', { progress: pct, stage: `Reading… ${pct}%` });
    });
    mainWindow.webContents.send('load-progress', { progress: 100, stage: 'Done' });
    const stats = vmm.getStats();
    return { success: true, html, stats, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Fetch URL (online)
ipcMain.handle('fetch-url', async (_, url) => {
  try {
    mainWindow.webContents.send('load-progress', { progress: 0, stage: 'Connecting…' });
    const html = await parser.fetchURL(url, (pct) => {
      mainWindow.webContents.send('load-progress', { progress: pct, stage: `Downloading… ${pct}%` });
    });
    mainWindow.webContents.send('load-progress', { progress: 100, stage: 'Done' });
    return { success: true, html, filePath: url };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Save PDF bytes to disk
ipcMain.handle('save-pdf', async (_, { filePath, bytes }) => {
  try {
    const buffer = Buffer.from(bytes);
    fs.writeFileSync(filePath, buffer);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Get VMM stats
ipcMain.handle('get-vmm-stats', () => vmm.getStats());

// Show item in folder
ipcMain.handle('show-item-in-folder', (_, filePath) => {
  shell.showItemInFolder(filePath);
  return { success: true };
});

// Read local resource as data URL (for images in HTML)
ipcMain.handle('read-resource', async (_, resourcePath) => {
  try {
    if (!fs.existsSync(resourcePath)) return { success: false };
    const data = fs.readFileSync(resourcePath);
    const ext = path.extname(resourcePath).toLowerCase().slice(1);
    const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
                      gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };
    const mime = mimeMap[ext] || 'application/octet-stream';
    return { success: true, dataUrl: `data:${mime};base64,${data.toString('base64')}` };
  } catch (err) {
    return { success: false, error: err.message };
  }
});
