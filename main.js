const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

// ─── Debug Logging ──────────────────────────────────────────────────────────
// Set to true to enable verbose TCP/connection debug output.
// Toggle at runtime via the IPC call 'toggle-debug' from renderer,
// or simply flip this flag and restart.
let DEBUG = false;

function dbg(...args) {
  if (!DEBUG) return;
  const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
  console.log(`[DBG ${ts}]`, ...args);
}
// ────────────────────────────────────────────────────────────────────────────

const APP_TEMP_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

function ensureDirectorySync(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return true;
  } catch (error) {
    console.warn(`Failed to create runtime directory "${dirPath}":`, error.message);
    return false;
  }
}

function cleanupDirectoryEntriesByAge(rootDir, maxAgeMs) {
  let entries = [];

  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  const now = Date.now();

  for (const entry of entries) {
    const entryPath = path.join(rootDir, entry.name);

    try {
      const stats = fs.statSync(entryPath);
      const ageMs = now - stats.mtimeMs;

      if (ageMs < maxAgeMs) {
        continue;
      }

      fs.rmSync(entryPath, { recursive: true, force: true });
    } catch {
      // Best effort cleanup; keep startup resilient.
    }
  }
}

function configureRuntimeStoragePaths() {
  const userDataPath = app.getPath('userData');
  const sessionDataPath = path.join(userDataPath, 'SessionData');
  const tempPath = path.join(userDataPath, 'Temp');

  ensureDirectorySync(sessionDataPath);
  const tempPathReady = ensureDirectorySync(tempPath);

  try {
    app.setPath('sessionData', sessionDataPath);
  } catch {
    // Keep default path if runtime does not allow overriding this path.
  }

  try {
    app.setPath('temp', tempPath);
  } catch {
    // Keep default path if runtime does not allow overriding this path.
  }

  if (tempPathReady) {
    process.env.TEMP = tempPath;
    process.env.TMP = tempPath;
  }

  return { tempPath };
}

const runtimeStoragePaths = configureRuntimeStoragePaths();

// Minimize Chromium disk cache writes; printer comms do not rely on browser cache.
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disk-cache-size', '0');
app.commandLine.appendSwitch('media-cache-size', '0');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

let mainWindow;
let monitorInterval = null;

const THUMBNAIL_SCAN_BYTES = 2 * 1024 * 1024;
const LOCAL_FILE_INDEX_TTL_MS = 5 * 60 * 1000;
const DEFAULT_FLASHFORGE_PORT = 8899;
const DISCOVERY_CONNECT_TIMEOUT_MS = 300;
const DISCOVERY_IDENTIFY_TIMEOUT_MS = 2200;
const DISCOVERY_CONCURRENCY = 64;
const modelThumbnailCache = new Map();
const localFileThumbnailCache = new Map();
const knownModelSourceDirectories = new Set();
let cachedLocalModelFileIndex = new Map();
let localModelFileIndexBuiltAt = 0;

function registerLocalModelDirectory(dirPath) {
  if (!dirPath) {
    return;
  }

  const normalizedPath = path.resolve(dirPath);
  if (fs.existsSync(normalizedPath)) {
    knownModelSourceDirectories.add(normalizedPath);
  }
}

function isValidIPv4Address(ipAddress) {
  if (typeof ipAddress !== 'string') {
    return false;
  }

  const parts = ipAddress.trim().split('.');
  if (parts.length !== 4) {
    return false;
  }

  return parts.every((part) => {
    if (!/^\d+$/.test(part)) {
      return false;
    }

    const value = parseInt(part, 10);
    return value >= 0 && value <= 255;
  });
}

function isPrivateIPv4Address(ipAddress) {
  if (!isValidIPv4Address(ipAddress)) {
    return false;
  }

  const parts = ipAddress.split('.').map((part) => parseInt(part, 10));
  if (parts[0] === 10) {
    return true;
  }

  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) {
    return true;
  }

  return parts[0] === 192 && parts[1] === 168;
}

function normalizePortNumber(portValue, fallback = DEFAULT_FLASHFORGE_PORT) {
  const parsedPort = Number.parseInt(portValue, 10);
  if (Number.isNaN(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    return fallback;
  }

  return parsedPort;
}

function getPrivateLanIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const networkEntries of Object.values(interfaces)) {
    if (!Array.isArray(networkEntries)) {
      continue;
    }

    for (const networkEntry of networkEntries) {
      const isIPv4 = networkEntry.family === 'IPv4' || networkEntry.family === 4;
      if (!isIPv4 || networkEntry.internal) {
        continue;
      }

      if (!isPrivateIPv4Address(networkEntry.address)) {
        continue;
      }

      addresses.push(networkEntry.address);
    }
  }

  return Array.from(new Set(addresses));
}

function buildLanScanHosts(seedIpAddress = '') {
  const localAddresses = getPrivateLanIPv4Addresses();
  const localAddressSet = new Set(localAddresses);

  let subnetPrefix = '';
  if (isPrivateIPv4Address(seedIpAddress)) {
    subnetPrefix = seedIpAddress.split('.').slice(0, 3).join('.');
  } else if (localAddresses.length > 0) {
    subnetPrefix = localAddresses[0].split('.').slice(0, 3).join('.');
  }

  if (!subnetPrefix) {
    return {
      subnetPrefix: '',
      hosts: []
    };
  }

  const hosts = [];
  for (let octet = 1; octet <= 254; octet += 1) {
    const candidateIp = `${subnetPrefix}.${octet}`;
    if (localAddressSet.has(candidateIp)) {
      continue;
    }

    hosts.push(candidateIp);
  }

  return {
    subnetPrefix,
    hosts
  };
}

function buildDiscoveryTargets(seedIpAddress, preferredPort) {
  const seedIp = String(seedIpAddress || '').trim();
  const portCandidates = Array.from(new Set([
    normalizePortNumber(preferredPort, DEFAULT_FLASHFORGE_PORT),
    DEFAULT_FLASHFORGE_PORT
  ]));

  const targets = [];
  const seenTargets = new Set();

  const addTarget = (ipAddress, port, source, mode) => {
    if (!isValidIPv4Address(ipAddress)) {
      return;
    }

    const key = `${ipAddress}:${port}`;
    if (seenTargets.has(key)) {
      return;
    }

    seenTargets.add(key);
    targets.push({
      ip: ipAddress,
      port,
      source,
      mode
    });
  };

  if (isValidIPv4Address(seedIp)) {
    const seedMode = isPrivateIPv4Address(seedIp) ? 'LAN' : 'WAN';
    for (const port of portCandidates) {
      addTarget(seedIp, port, 'manual', seedMode);
    }
  }

  const lanScan = buildLanScanHosts(seedIp);
  for (const host of lanScan.hosts) {
    for (const port of portCandidates) {
      addTarget(host, port, 'scan', 'LAN');
    }
  }

  return {
    targets,
    subnetPrefix: lanScan.subnetPrefix
  };
}

function discoveryStatePriority(state) {
  if (state === 'online') {
    return 3;
  }

  if (state === 'reachable') {
    return 2;
  }

  if (state === 'offline') {
    return 1;
  }

  return 0;
}

function probeTcpEndpoint(ipAddress, port, timeoutMs = DISCOVERY_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (isReachable) => {
      if (settled) {
        return;
      }

      settled = true;
      socket.destroy();
      resolve(isReachable);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => {
      if (!settled) {
        finish(false);
      }
    });

    socket.connect(port, ipAddress);
  });
}

async function mapWithConcurrency(items, maxConcurrency, mapper) {
  const results = new Array(items.length);
  if (items.length === 0) {
    return results;
  }

  let cursor = 0;
  const workerCount = Math.min(Math.max(maxConcurrency, 1), items.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const itemIndex = cursor;
      cursor += 1;

      if (itemIndex >= items.length) {
        break;
      }

      results[itemIndex] = await mapper(items[itemIndex], itemIndex);
    }
  });

  await Promise.all(workers);
  return results;
}

async function walkModelDirectory(rootDir, fileIndex) {
  const allowedExtensions = new Set(['.gcode', '.g']);
  const pending = [rootDir];

  while (pending.length > 0) {
    const currentPath = pending.pop();

    let entries;
    try {
      entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const extension = path.extname(entry.name).toLowerCase();
      if (!allowedExtensions.has(extension)) {
        continue;
      }

      const fileKey = entry.name.toLowerCase();
      if (!fileIndex.has(fileKey)) {
        fileIndex.set(fileKey, entryPath);
      }
    }
  }
}

async function buildLocalModelFileIndex(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedLocalModelFileIndex.size > 0 &&
    now - localModelFileIndexBuiltAt < LOCAL_FILE_INDEX_TTL_MS
  ) {
    return cachedLocalModelFileIndex;
  }

  const nextIndex = new Map();
  for (const rootDir of knownModelSourceDirectories) {
    await walkModelDirectory(rootDir, nextIndex);
  }

  cachedLocalModelFileIndex = nextIndex;
  localModelFileIndexBuiltAt = now;
  return cachedLocalModelFileIndex;
}

registerLocalModelDirectory(path.join(os.homedir(), 'Desktop', '3D Files'));

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    },
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    title: 'FlashforgeDash',
    frame: false,
    resizable: true,
    minWidth: 800,
    minHeight: 600,
    show: false // Don't show until ready
  });

  mainWindow.loadFile('index.html');

  // Show window when ready to prevent visual flash
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Open DevTools and enable debug logging in development
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
    DEBUG = true;
    console.log('[DEBUG] Debug logging enabled via --dev flag');
  }
}

app.whenReady().then(() => {
  cleanupDirectoryEntriesByAge(runtimeStoragePaths.tempPath, APP_TEMP_RETENTION_MS);
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// IPC handlers for printer communication
class FlashforgeMonitor {
  constructor(printerIp, printerPort = 8899) {
    this.printerIp = printerIp;
    this.printerPort = printerPort;
    this.machineInfoPollCounter = 0;
    
    // Serial access queue — printer only accepts one TCP connection at a time.
    // All operations go through _withExclusiveAccess() to prevent overlapping.
    this._busy = false;
    this._queue = [];
    
    // Cache for last successful responses
    this.lastResponses = {
      m115: null,
      m119: null,
      m105: null,
      m27: null
    };
    
    // Cache for last parsed status
    this.lastStatus = null;

    // Serial number from M115 — used for HTTP API authentication
    this._serialNumber = null;
  }

  /**
   * Serialize all printer access. The printer only accepts one TCP connection
   * at a time — overlapping connections cause "Control failed" and firmware
   * lockups. This queues callers and runs them one at a time.
   */
  async _withExclusiveAccess(fn) {
    if (this._busy) {
      dbg('_withExclusiveAccess: queued (queue depth:', this._queue.length + 1, ')');
      await new Promise(resolve => this._queue.push(resolve));
    }
    this._busy = true;
    try {
      return await fn();
    } catch (err) {
      throw err;
    } finally {
      this._busy = false;
      if (this._queue.length > 0) {
        dbg('_withExclusiveAccess: waking next in queue (remaining:', this._queue.length - 1, ')');
        this._queue.shift()();
      }
    }
  }

  /**
   * Open a new TCP connection with retries and perform M601 handshake.
   * Returns the authenticated socket. Caller is responsible for closing it.
   */
  async _openSession() {
    const maxAttempts = 3;
    const connectTimeoutMs = 8000;
    const retryDelayMs = 3000;
    let socket = null;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        socket = await this._connectSocketOnce(connectTimeoutMs);
        break;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          dbg(`TCP connect attempt ${attempt}/${maxAttempts} failed: ${err.message} — retrying in ${retryDelayMs}ms`);
          await new Promise(r => setTimeout(r, retryDelayMs));
        }
      }
    }

    if (!socket) {
      dbg(`TCP connect FAILED after ${maxAttempts} attempts:`, lastError.message);
      throw lastError;
    }

    // M601 handshake with "Control failed" recovery
    const maxTries = 3;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        const response = await this._sendOnSocket(socket, '~M601 S1\r\n', { timeoutMs: 5000 });
        if (!response.includes('Control failed')) {
          dbg('_openSession: authenticated');
          return socket;
        }
        dbg(`_openSession: "Control failed" on attempt ${attempt}/${maxTries} — sending M602 logout`);
        try {
          await this._sendOnSocket(socket, '~M602\r\n', { timeoutMs: 3000 });
        } catch {}
        await new Promise(r => setTimeout(r, 500 * attempt));
      } catch (err) {
        dbg(`_openSession: M601 attempt ${attempt}/${maxTries} error:`, err.message);
        if (attempt >= maxTries) {
          socket.destroy();
          throw err;
        }
        // Printer ignoring this socket — destroy and try a fresh connection
        if (err.message === 'Command timeout') {
          dbg('_openSession: 0-byte timeout — reconnecting fresh');
          socket.destroy();
          try {
            socket = await this._connectSocketOnce(connectTimeoutMs);
          } catch (connectErr) {
            dbg('_openSession: reconnect failed:', connectErr.message);
            throw connectErr;
          }
        }
        await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }

    // If all retries got "Control failed", proceed anyway — commands may still work
    dbg('_openSession: proceeding despite "Control failed"');
    return socket;
  }

  /**
   * Close a session socket gracefully (M602 logout + destroy).
   */
  _closeSession(socket) {
    if (!socket || socket.destroyed) return;
    try { socket.write('~M602\r\n'); } catch {}
    try { socket.destroy(); } catch {}
  }

  /**
   * Single TCP connect attempt with timeout.
   */
  _connectSocketOnce(timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) {
          sock.destroy();
          reject(err);
        } else {
          dbg(`TCP connect OK to ${this.printerIp}:${this.printerPort}`);
          resolve(sock);
        }
      };

      sock.setTimeout(timeoutMs);
      sock.connect(this.printerPort, this.printerIp, () => {
        sock.setTimeout(0);
        finish(null);
      });
      sock.on('timeout', () => finish(new Error('Connect timeout')));
      sock.on('error', (err) => finish(err));
    });
  }

  /**
   * Send a command on an existing socket and read the complete response.
   * Waits for the "ok" terminator that every Flashforge response ends with.
   */
  _sendOnSocket(socket, command, options = {}) {
    const timeoutMs = options.timeoutMs || 10000;
    const cmdLabel = command.replace(/[\r\n~]/g, '').trim() || '(raw)';

    return new Promise((resolve, reject) => {
      let settled = false;
      let received = '';
      let timer = null;

      const finish = (error, response) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);

        if (error) {
          dbg(`[${cmdLabel}] ERROR:`, error.message, `| raw(${received.length}b):`, JSON.stringify(received.slice(0, 300)));
          reject(error);
        } else {
          dbg(`[${cmdLabel}] OK (${response.length}b):`, response.slice(0, 200));
          resolve(response);
        }
      };

      const cleanResponse = (raw) => {
        return raw
          .replace(/\r/g, '')
          .split('\n')
          .map(l => l.trim())
          .filter(l => l && l.toLowerCase() !== 'ok')
          .join('\n');
      };

      const onError = (err) => finish(err);

      const onData = (data) => {
        const chunk = data.toString('utf8');
        received += chunk;
        dbg(`[${cmdLabel}] chunk(${chunk.length}b):`, JSON.stringify(chunk.slice(0, 200)));

        // Check if the accumulated buffer contains the "ok" terminator.
        // Every Flashforge response ends with "ok\r\n" or "ok\n".
        // Also handle "ok" as the very last thing with no trailing newline.
        if (/\bok\s*$/im.test(received)) {
          finish(null, cleanResponse(received));
        }
      };

      socket.on('data', onData);
      socket.on('error', onError);

      timer = setTimeout(() => {
        dbg(`[${cmdLabel}] TIMEOUT after ${timeoutMs}ms | raw(${received.length}b):`, JSON.stringify(received.slice(0, 300)));
        // On timeout, return whatever we have rather than losing everything
        if (received.length > 0) {
          finish(null, cleanResponse(received));
        } else {
          finish(new Error('Command timeout'));
        }
      }, timeoutMs);

      dbg(`[${cmdLabel}] sending (${command.length}b)...`);
      socket.write(command, (writeErr) => {
        if (writeErr) finish(writeErr);
      });
    });
  }

  /**
   * High-level: send one command on a fresh connection.
   */
  async sendCommand(command, options = {}) {
    return this._withExclusiveAccess(async () => {
      const cmdLabel = command.replace(/[\r\n~]/g, '').trim();
      let socket;
      try {
        socket = await this._openSession();
        const response = await this._sendOnSocket(socket, command, options);
        return response;
      } catch (err) {
        dbg(`sendCommand(${cmdLabel}) FAILED:`, err.message);
        throw err;
      } finally {
        this._closeSession(socket);
      }
    });
  }

  /**
   * Run multiple commands over a single fresh connection.
   */
  async sendCommands(commandList) {
    return this._withExclusiveAccess(async () => {
      let socket;
      try {
        socket = await this._openSession();
      } catch (err) {
        return commandList.map(() => ({ success: false, error: err.message }));
      }

      const results = [];
      for (const { command, options } of commandList) {
        try {
          const response = await this._sendOnSocket(socket, command, options || {});
          results.push({ success: true, response });
        } catch (error) {
          results.push({ success: false, error: error.message });
          dbg('sendCommands: command failed, aborting batch. Remaining:', commandList.length - results.length);
          for (let i = results.length; i < commandList.length; i++) {
            results.push({ success: false, error: 'Session lost' });
          }
          break;
        }
      }
      dbg('sendCommands: Results:', results.map(r => r.success ? 'OK' : r.error).join(', '));

      this._closeSession(socket);
      return results;
    });
  }

  async sendCommandWithRetry(command, options = {}, maxRetries = 1) {
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.sendCommand(command, options);
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError;
  }

  sanitizeModelName(fileName) {
    return fileName
      .replace(/[\r\n]/g, '')
      .trim();
  }

  formatModelNameForCommand(modelName) {
    const cleanedName = modelName.replace(/[\r\n]/g, '').trim();
    return cleanedName.includes(' ') ? `"${cleanedName}"` : cleanedName;
  }

  normalizeModelPath(modelName) {
    const cleanedName = String(modelName || '').replace(/[\r\n]/g, '').trim();
    if (!cleanedName) {
      return '';
    }

    if (/^(\d+:\/|\/)/.test(cleanedName)) {
      return cleanedName;
    }

    return `0:/user/${cleanedName}`;
  }

  isLikelyErrorResponse(response = '') {
    return /\berror\b|\bfailed\b|\binvalid\b|\bunknown\b/i.test(response);
  }

  isTransientSocketError(error) {
    const transientCodes = ['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'];

    if (!error) {
      return false;
    }

    if (error.code && transientCodes.includes(String(error.code).toUpperCase())) {
      return true;
    }

    const message = String(error.message || error).toUpperCase();
    return transientCodes.some((code) => message.includes(code));
  }

  formatFileSize(sizeBytes) {
    if (typeof sizeBytes !== 'number' || Number.isNaN(sizeBytes) || sizeBytes < 0) {
      return '--';
    }

    if (sizeBytes < 1024) {
      return `${sizeBytes} B`;
    }

    if (sizeBytes < 1024 * 1024) {
      return `${(sizeBytes / 1024).toFixed(1)} KB`;
    }

    return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  parseModelList(response) {
    const models = this.parseM661ModelList(response);
    if (models.length > 0) {
      return models;
    }

    return this.parsePlainTextModelList(response);
  }

  parseM661ModelList(response) {
    const seen = new Set();
    const models = [];
    const entryRegex = /\/data\/([^:\r\n]+?)(?=::|$)/gi;
    let match = entryRegex.exec(response);

    while (match) {
      const fullPath = `/data/${match[1].trim()}`;
      const fileName = path.basename(fullPath);

      if (fileName && !seen.has(fullPath.toLowerCase()) && /\.(gcode|gx|g|x3g|fcode|3mf)$/i.test(fileName)) {
        seen.add(fullPath.toLowerCase());
        models.push({
          name: fullPath,
          display_name: fileName,
          size_bytes: null,
          size: '--'
        });
      }

      match = entryRegex.exec(response);
    }

    return models.sort((a, b) => a.display_name.localeCompare(b.display_name));
  }

  parsePlainTextModelList(response) {
    const lines = response
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const models = [];
    const seen = new Set();

    for (const line of lines) {
      if (/^(ok|cmd|echo:|begin file list|end file list|filesize|wait|busy|received)/i.test(line)) {
        continue;
      }

      let entry = line.replace(/^\/+/, '').trim();
      if (!entry) {
        continue;
      }

      let sizeBytes = null;
      const sizeMatch = entry.match(/^(.*?)(?:\s+(\d+))$/);
      if (sizeMatch) {
        entry = sizeMatch[1].trim();
        sizeBytes = parseInt(sizeMatch[2], 10);
      }

      if (!/\.(gcode|gx|g|x3g|fcode|3mf)$/i.test(entry)) {
        continue;
      }

      const displayName = path.basename(entry);
      const dedupeKey = entry.toLowerCase();
      if (seen.has(dedupeKey)) {
        continue;
      }

      seen.add(dedupeKey);
      models.push({
        name: entry,
        display_name: displayName,
        size_bytes: sizeBytes,
        size: this.formatFileSize(sizeBytes)
      });
    }

    return models.sort((a, b) => a.display_name.localeCompare(b.display_name));
  }

  normalizeModelKey(modelPath) {
    return String(modelPath || '').trim().toLowerCase();
  }

  cacheModelThumbnail(modelPath, thumbnailDataUrl) {
    const modelKey = this.normalizeModelKey(modelPath);
    if (!modelKey || !thumbnailDataUrl) {
      return;
    }

    modelThumbnailCache.set(modelKey, thumbnailDataUrl);
  }

  clearModelThumbnail(modelPath) {
    const modelKey = this.normalizeModelKey(modelPath);
    if (modelKey) {
      modelThumbnailCache.delete(modelKey);
    }
  }

  extractThumbnailDataUrlFromGcodeText(gcodeText) {
    const blockRegex = /;\s*THUMBNAIL_BLOCK_START([\s\S]*?);\s*THUMBNAIL_BLOCK_END/i;
    const blockMatch = gcodeText.match(blockRegex);
    if (!blockMatch || !blockMatch[1]) {
      return null;
    }

    const blockLines = blockMatch[1].split(/\r?\n/);
    const base64Parts = [];
    let insideThumbnail = false;

    for (const rawLine of blockLines) {
      let line = rawLine.trim();
      if (line.startsWith(';')) {
        line = line.slice(1).trim();
      }

      if (!line) {
        continue;
      }

      if (/^thumbnail\s+begin/i.test(line)) {
        insideThumbnail = true;
        continue;
      }

      if (/^thumbnail\s+end/i.test(line)) {
        break;
      }

      if (!insideThumbnail) {
        continue;
      }

      const payload = line.replace(/\s+/g, '');
      if (/^[A-Za-z0-9+/=]+$/.test(payload)) {
        base64Parts.push(payload);
      }
    }

    if (base64Parts.length === 0) {
      return null;
    }

    const base64Data = base64Parts.join('');
    return `data:image/png;base64,${base64Data}`;
  }

  async extractThumbnailDataUrlFromLocalFile(localFilePath) {
    const cacheKey = path.resolve(localFilePath).toLowerCase();
    if (localFileThumbnailCache.has(cacheKey)) {
      return localFileThumbnailCache.get(cacheKey);
    }

    let fileHandle;
    try {
      fileHandle = await fs.promises.open(localFilePath, 'r');
      const scanBuffer = Buffer.alloc(THUMBNAIL_SCAN_BYTES);
      const { bytesRead } = await fileHandle.read(scanBuffer, 0, THUMBNAIL_SCAN_BYTES, 0);
      const scannedText = scanBuffer.toString('utf8', 0, bytesRead);
      const thumbnailDataUrl = this.extractThumbnailDataUrlFromGcodeText(scannedText);
      localFileThumbnailCache.set(cacheKey, thumbnailDataUrl);
      return thumbnailDataUrl;
    } catch {
      localFileThumbnailCache.set(cacheKey, null);
      return null;
    } finally {
      if (fileHandle) {
        await fileHandle.close();
      }
    }
  }

  async hydrateModelThumbnails(models, checkCode = '') {
    const localFileIndex = await buildLocalModelFileIndex();

    for (const model of models) {
      const modelKey = this.normalizeModelKey(model.name);
      const cachedThumbnail = modelThumbnailCache.get(modelKey);
      if (cachedThumbnail) {
        model.thumbnail_data_url = cachedThumbnail;
        continue;
      }

      // Try local file extraction first
      const displayName = (model.display_name || path.basename(model.name || '')).toLowerCase();
      const localFilePath = localFileIndex.get(displayName);
      if (localFilePath) {
        const thumbnailDataUrl = await this.extractThumbnailDataUrlFromLocalFile(localFilePath);
        if (thumbnailDataUrl) {
          model.thumbnail_data_url = thumbnailDataUrl;
          this.cacheModelThumbnail(model.name, thumbnailDataUrl);
          continue;
        }
      }

      // Try HTTP API if serial number and check code are available
      if (this._serialNumber && checkCode) {
        const fileName = path.basename(model.display_name || model.name || '');
        if (fileName) {
          const httpThumbnail = await this.fetchHttpThumbnail(fileName, checkCode);
          if (httpThumbnail) {
            model.thumbnail_data_url = httpThumbnail;
            this.cacheModelThumbnail(model.name, httpThumbnail);
          }
        }
      }
    }
  }

  /**
   * Fetch a model thumbnail from the printer's HTTP API on port 8898.
   * POST /gcodeThumb with {serialNumber, checkCode, fileName} → {imageData: base64}
   */
  fetchHttpThumbnail(fileName, checkCode) {
    return new Promise((resolve) => {
      const http = require('http');
      const payload = JSON.stringify({
        serialNumber: this._serialNumber,
        checkCode,
        fileName
      });

      const req = http.request({
        hostname: this.printerIp,
        port: 8898,
        path: '/gcodeThumb',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 5000
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (body && body.code === 0 && body.imageData) {
              resolve(`data:image/png;base64,${body.imageData}`);
            } else {
              dbg('fetchHttpThumbnail: API returned non-success for', fileName, body?.message || '');
              resolve(null);
            }
          } catch (err) {
            dbg('fetchHttpThumbnail: parse error for', fileName, err.message);
            resolve(null);
          }
        });
      });

      req.on('error', (err) => {
        dbg('fetchHttpThumbnail: request error for', fileName, err.message);
        resolve(null);
      });

      req.on('timeout', () => {
        dbg('fetchHttpThumbnail: timeout for', fileName);
        req.destroy();
        resolve(null);
      });

      req.write(payload);
      req.end();
    });
  }

  async runFlashforgeHandshake() {
    // Handshake is now automatic in sendCommand/sendCommands; this is a no-op for compat
  }

  isSelectionFailureResponse(response = '') {
    if (this.isLikelyErrorResponse(response)) {
      return true;
    }

    return /size:\s*0\b/i.test(response);
  }

  async testConnection() {
    return this._withExclusiveAccess(async () => {
      let socket;
      try {
        dbg('testConnection...');
        socket = await this._openSession();
        dbg('testConnection: SUCCESS');
        return true;
      } catch (err) {
        dbg('testConnection FAILED:', err.message);
        return false;
      } finally {
        this._closeSession(socket);
      }
    });
  }

  async getPrinterStatus() {
    const status = {
      bed_temp: '--',
      nozzle_temp: '--',
      progress: '--',
      connected: false,
      timestamp: new Date().toLocaleTimeString(),
      machine_status: '--',
      move_mode: '--',
      current_file: '--',
      endstops: '--',
      led_status: '--',
      machine_type: '--',
      machine_name: '--',
      firmware: '--',
      build_area: '--',
      tool_count: '--',
      mac_address: '--'
    };

    try {
      this.machineInfoPollCounter += 1;
      const shouldPollMachineInfo = !this.lastStatus || this.machineInfoPollCounter % 6 === 1;

      // Build command batch — one connection for all commands
      const commandBatch = [];
      if (shouldPollMachineInfo) {
        commandBatch.push({ command: '~M115\r\n', options: { timeoutMs: 10000 } });
      }
      commandBatch.push({ command: '~M119\r\n', options: { timeoutMs: 10000 } });
      commandBatch.push({ command: '~M105\r\n', options: { timeoutMs: 10000 } });
      commandBatch.push({ command: '~M27\r\n', options: { timeoutMs: 10000 } });

      dbg('getPrinterStatus: polling', commandBatch.length, 'commands (poll #' + this.machineInfoPollCounter + ')');
      const results = await this.sendCommands(commandBatch);
      let resultIdx = 0;

      // Process M115 result
      if (shouldPollMachineInfo) {
        const m115Result = results[resultIdx++];
        if (m115Result.success) {
          status.connected = true;
          if (m115Result.response !== this.lastResponses.m115) {
            this.lastResponses.m115 = m115Result.response;
            Object.assign(status, this.parseM115MachineInfo(m115Result.response));
          } else if (this.lastStatus) {
            Object.assign(status, {
              machine_type: this.lastStatus.machine_type, machine_name: this.lastStatus.machine_name,
              firmware: this.lastStatus.firmware, build_area: this.lastStatus.build_area,
              tool_count: this.lastStatus.tool_count, mac_address: this.lastStatus.mac_address
            });
          }
        } else {
          console.log('M115 machine info command failed:', m115Result.error, '- using cached data');
          if (this.lastStatus) {
            Object.assign(status, {
              machine_type: this.lastStatus.machine_type, machine_name: this.lastStatus.machine_name,
              firmware: this.lastStatus.firmware, build_area: this.lastStatus.build_area,
              tool_count: this.lastStatus.tool_count, mac_address: this.lastStatus.mac_address
            });
          }
        }
      } else if (this.lastStatus) {
        Object.assign(status, {
          machine_type: this.lastStatus.machine_type, machine_name: this.lastStatus.machine_name,
          firmware: this.lastStatus.firmware, build_area: this.lastStatus.build_area,
          tool_count: this.lastStatus.tool_count, mac_address: this.lastStatus.mac_address
        });
      }

      // Process M119 result
      const m119Result = results[resultIdx++];
      if (m119Result.success) {
        status.connected = true;
        if (m119Result.response !== this.lastResponses.m119) {
          this.lastResponses.m119 = m119Result.response;
          Object.assign(status, this.parseM119Status(m119Result.response));
        } else if (this.lastStatus) {
          Object.assign(status, {
            machine_status: this.lastStatus.machine_status, move_mode: this.lastStatus.move_mode,
            current_file: this.lastStatus.current_file, endstops: this.lastStatus.endstops,
            led_status: this.lastStatus.led_status
          });
        }
      } else {
        console.log('M119 status command failed:', m119Result.error, '- using cached data');
        if (this.lastStatus) {
          Object.assign(status, {
            machine_status: this.lastStatus.machine_status, move_mode: this.lastStatus.move_mode,
            current_file: this.lastStatus.current_file, endstops: this.lastStatus.endstops,
            led_status: this.lastStatus.led_status
          });
        }
      }

      // Process M105 result
      const m105Result = results[resultIdx++];
      if (m105Result.success) {
        status.connected = true;
        if (m105Result.response !== this.lastResponses.m105) {
          this.lastResponses.m105 = m105Result.response;
          Object.assign(status, this.parseTemperature(m105Result.response));
        } else if (this.lastStatus) {
          Object.assign(status, { bed_temp: this.lastStatus.bed_temp, nozzle_temp: this.lastStatus.nozzle_temp });
        }
      } else {
        console.log('Temperature command failed:', m105Result.error, '- using cached data');
        if (this.lastStatus) {
          Object.assign(status, { bed_temp: this.lastStatus.bed_temp, nozzle_temp: this.lastStatus.nozzle_temp });
        }
      }

      // Process M27 result
      const m27Result = results[resultIdx++];
      if (m27Result.success) {
        status.connected = true;
        if (m27Result.response !== this.lastResponses.m27) {
          this.lastResponses.m27 = m27Result.response;
          Object.assign(status, this.parseProgress(m27Result.response));
        } else if (this.lastStatus) {
          status.progress = this.lastStatus.progress;
        }
      } else {
        console.log('Progress command failed:', m27Result.error, '- using cached data');
        if (this.lastStatus) {
          status.progress = this.lastStatus.progress;
        }
      }

      if (!status.connected) {
        if (this.lastStatus) {
          return { ...this.lastStatus, connected: false, timestamp: new Date().toLocaleTimeString() };
        }

        return status;
      }

      this.lastStatus = { ...status };
      return status;
    } catch (error) {
      console.log('Status check failed:', error.message);
      if (this.lastStatus) {
        return { ...this.lastStatus, connected: false, timestamp: new Date().toLocaleTimeString() };
      }
      return status;
    }
  }

  async getMachineInfo() {
    try {
      const response = await this.sendCommandWithRetry("~M115\r\n", {
        timeoutMs: 5000
      }, 1);
      const machineData = this.parseM115MachineInfo(response);
      
      return { 
        success: true, 
        data: machineData,
        raw_response: response
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async getDetailedStatus() {
    try {
      const response = await this.sendCommandWithRetry("~M119\r\n", {
        timeoutMs: 5000
      }, 1);
      const statusData = this.parseM119Status(response);
      
      return { 
        success: true, 
        data: statusData,
        raw_response: response
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  parseM115MachineInfo(response) {
    const machineData = {};

    // Parse Machine Type
    const machineTypeMatch = response.match(/Machine Type:\s*([^\r\n]+)/i);
    if (machineTypeMatch) {
      machineData.machine_type = machineTypeMatch[1].trim();
    }

    // Parse Machine Name
    const machineNameMatch = response.match(/Machine Name:\s*([^\r\n]+)/i);
    if (machineNameMatch) {
      machineData.machine_name = machineNameMatch[1].trim();
    }

    // Parse Firmware version
    const firmwareMatch = response.match(/Firmware:\s*([^\r\n]+)/i);
    if (firmwareMatch) {
      machineData.firmware = firmwareMatch[1].trim();
    }

    // Parse Build area (X, Y, Z dimensions)
    const buildAreaMatch = response.match(/X:\s*(\d+)\s*Y:\s*(\d+)\s*Z:\s*(\d+)/i);
    if (buildAreaMatch) {
      machineData.build_area = `${buildAreaMatch[1]}×${buildAreaMatch[2]}×${buildAreaMatch[3]}mm`;
    }

    // Parse Tool Count
    const toolCountMatch = response.match(/Tool Count:\s*(\d+)/i);
    if (toolCountMatch) {
      machineData.tool_count = toolCountMatch[1];
    }

    // Parse MAC Address
    const macAddressMatch = response.match(/Mac Address:\s*([^\r\n]+)/i);
    if (macAddressMatch) {
      machineData.mac_address = macAddressMatch[1].trim();
    }

    // Parse Serial Number (returned as "SN:" or "Serial Number:" by some firmware)
    const snMatch = response.match(/(?:^|\n)\s*(?:SN|Serial Number):\s*([^\r\n]+)/i);
    if (snMatch) {
      const sn = snMatch[1].trim();
      if (sn) {
        machineData.serial_number = sn;
        this._serialNumber = sn;
        dbg('parseM115: serial number =', sn);
      }
    }

    return machineData;
  }

  parseM119Status(response) {
    const statusData = {};

    // Parse MachineStatus
    const machineStatusMatch = response.match(/MachineStatus:\s*([^\r\n]+)/i);
    if (machineStatusMatch) {
      statusData.machine_status = machineStatusMatch[1].trim();
    }

    // Parse MoveMode
    const moveModeMatch = response.match(/MoveMode:\s*([^\r\n]+)/i);
    if (moveModeMatch) {
      statusData.move_mode = moveModeMatch[1].trim();
    }

    // Parse CurrentFile
    const currentFileMatch = response.match(/CurrentFile:\s*([^\r\n]+)/i);
    if (currentFileMatch) {
      statusData.current_file = currentFileMatch[1].trim();
    }

    // Parse Endstop positions
    const endstopMatch = response.match(/Endstop:\s*([^\r\n]+)/i);
    if (endstopMatch) {
      statusData.endstops = endstopMatch[1].trim();
    }

    // Parse LED status
    const ledMatch = response.match(/LED:\s*(\d+)/i);
    if (ledMatch) {
      statusData.led_status = ledMatch[1] === '1' ? 'ON' : 'OFF';
    }

    return statusData;
  }

  parseTemperature(response) {
    const temps = {};

    // Look for nozzle temperature
    const nozzlePatterns = [
      /T0:(\d+\.?\d*)/i,
      /T:(\d+\.?\d*)/i,
      /nozzle_temperature:(\d+\.?\d*)/i
    ];

    for (const pattern of nozzlePatterns) {
      const match = response.match(pattern);
      if (match) {
        temps.nozzle_temp = `${Math.round(parseFloat(match[1]))}°C`;
        break;
      }
    }

    // Look for bed temperature
    const bedPatterns = [
      /B:(\d+\.?\d*)/i,
      /bed.*?(\d+\.?\d*)/i,
      /platform.*?(\d+\.?\d*)/i
    ];

    for (const pattern of bedPatterns) {
      const match = response.match(pattern);
      if (match) {
        temps.bed_temp = `${Math.round(parseFloat(match[1]))}°C`;
        break;
      }
    }

    return temps;
  }

  parseProgress(response) {
    const progressData = {};

    // Look for progress patterns
    const progressPatterns = [
      /SD printing byte (\d+)\/(\d+)/i,
      /print.*?(\d+\.?\d*)%/i,
      /progress.*?(\d+\.?\d*)%/i,
      /(\d+)\/(\d+) bytes/i
    ];

    for (const pattern of progressPatterns) {
      const match = response.match(pattern);
      if (match) {
        if (match.length === 3 && match[2]) { // byte format
          const current = parseInt(match[1]);
          const total = parseInt(match[2]);
          if (total > 0) {
            const progress = (current / total) * 100;
            progressData.progress = `${progress.toFixed(1)}%`;
          }
        } else { // percentage format
          const progress = parseFloat(match[1]);
          progressData.progress = `${progress.toFixed(1)}%`;
        }
        break;
      }
    }

    // Extract layer info
    const layerMatch = response.match(/Layer:\s*(\d+)\/(\d+)/i);
    if (layerMatch) {
      progressData.current_layer = parseInt(layerMatch[1]);
      progressData.total_layers = parseInt(layerMatch[2]);
    }

    return progressData;
  }

  async sendPrintCommand(command) {
    try {
      const response = await this.sendCommand(`~${command}\r\n`, { allowEmptyResponse: true });
      return { success: true, response };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async getPrinterModelEntries() {
    const response = await this.sendCommandWithRetry('~M661\r\n', {
      timeoutMs: 10000,
      encoding: 'latin1'
    }, 1);

    let parsedModels = this.parseModelList(response);
    let rawResponse = response;

    // Fallback for printers that only support classic M20 listings.
    if (parsedModels.length === 0) {
      const fallbackResponse = await this.sendCommandWithRetry('~M20\r\n', {
        timeoutMs: 10000
      }, 1);

      parsedModels = this.parseModelList(fallbackResponse);
      rawResponse = fallbackResponse;
    }

    return {
      models: parsedModels,
      rawResponse
    };
  }

  async listModels(checkCode = '') {
    try {
      // Ensure serial number is available for HTTP thumbnail fetching
      if (!this._serialNumber && checkCode) {
        try {
          const m115Response = await this.sendCommandWithRetry('~M115\r\n', { timeoutMs: 5000 }, 1);
          if (m115Response) {
            this.parseM115MachineInfo(m115Response);
          }
        } catch (err) {
          dbg('listModels: M115 pre-fetch failed:', err.message);
        }
      }

      const { models, rawResponse } = await this.getPrinterModelEntries();
      const parsedModels = [...models];

      await this.hydrateModelThumbnails(parsedModels, checkCode);

      return {
        success: true,
        data: parsedModels,
        raw_response: rawResponse
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async printModel(modelName, options = {}) {
    try {
      const normalizedPath = this.normalizeModelPath(modelName);
      if (!normalizedPath) {
        return { success: false, error: 'Invalid model name' };
      }

      // Auto-level before print if requested
      if (options.levelBeforePrint) {
        dbg('printModel: running auto-level (G29) before print');
        try {
          await this.sendCommandWithRetry('~G29\r\n', { timeoutMs: 120000 }, 0);
          dbg('printModel: auto-level complete');
        } catch (levelErr) {
          dbg('printModel: auto-level failed:', levelErr.message);
          return { success: false, error: `Auto-level failed: ${levelErr.message}` };
        }
      }

      const commandModelName = this.formatModelNameForCommand(normalizedPath);
      const selectResponse = await this.sendCommandWithRetry(`~M23 ${commandModelName}\r\n`, {
        timeoutMs: 5000,
        allowEmptyResponse: true
      }, 1);

      if (this.isSelectionFailureResponse(selectResponse)) {
        return {
          success: false,
          error: selectResponse.trim() || 'Failed to select model for printing'
        };
      }

      return {
        success: true,
        response: {
          select: selectResponse
        }
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async deleteModel(modelName) {
    try {
      const normalizedPath = this.normalizeModelPath(modelName);
      if (!normalizedPath) {
        return { success: false, error: 'Invalid model name' };
      }

      const commandModelName = this.formatModelNameForCommand(normalizedPath);
      const response = await this.sendCommandWithRetry(`~M30 ${commandModelName}\r\n`, {
        timeoutMs: 5000,
        allowEmptyResponse: true
      }, 1);

      if (this.isLikelyErrorResponse(response)) {
        return { success: false, error: response.trim() || 'Delete command failed' };
      }

      this.clearModelThumbnail(normalizedPath);

      return { success: true, response };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async uploadFileToPrinter(remoteModelName, fileBuffer) {
    return new Promise((resolve, reject) => {
      const client = new net.Socket();
      const responseChunks = [];
      const remotePath = `0:/user/${remoteModelName}`;

      const commandQueue = [
        `~M601 S1`,
        `~M640`,
        `~M119`,
        `~M28 ${fileBuffer.length} ${remotePath}`,
        fileBuffer,
        `~M29`
      ];

      let settled = false;
      let waitingForCommandAck = null;
      let lineBuffer = '';

      const finish = (error, payload) => {
        if (settled) {
          return;
        }

        settled = true;
        client.destroy();

        if (error) {
          reject(error);
          return;
        }

        resolve(payload);
      };

      const uploadTimeoutMs = Math.max(10 * 60 * 1000, Math.ceil(fileBuffer.length / 20000) * 1000 + 20000);
      client.setTimeout(uploadTimeoutMs);

      const sendNextQueueEntry = () => {
        if (settled) {
          return;
        }

        if (commandQueue.length === 0) {
          finish(null, { success: true, response: Buffer.concat(responseChunks).toString('utf8') });
          return;
        }

        const nextEntry = commandQueue.shift();

        if (Buffer.isBuffer(nextEntry)) {
          waitingForCommandAck = null;
          client.write(nextEntry, (writeError) => {
            if (writeError) {
              finish(writeError);
              return;
            }

            sendNextQueueEntry();
          });
          return;
        }

        waitingForCommandAck = nextEntry;
        client.write(`${nextEntry}\r\n`, (writeError) => {
          if (writeError) {
            finish(writeError);
          }
        });
      };

      const processIncomingLines = (chunk) => {
        lineBuffer += chunk.toString('latin1').replace(/\r/g, '\n');
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop();

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) {
            continue;
          }

          if (this.isLikelyErrorResponse(line)) {
            finish(new Error(line));
            return;
          }

          if (waitingForCommandAck && /^ok\b/i.test(line)) {
            waitingForCommandAck = null;
            sendNextQueueEntry();
          }
        }
      };

      client.connect(this.printerPort, this.printerIp, () => {
        sendNextQueueEntry();
      });

      client.on('data', (data) => {
        responseChunks.push(Buffer.from(data));
        processIncomingLines(data);
      });

      client.on('timeout', () => {
        finish(new Error(`Upload timed out while waiting for response to: ${waitingForCommandAck || 'data transfer'}`));
      });

      client.on('error', (error) => {
        finish(error);
      });

      client.on('close', () => {
        if (settled) {
          return;
        }

        const trailingLine = lineBuffer.trim();
        if (trailingLine) {
          if (this.isLikelyErrorResponse(trailingLine)) {
            finish(new Error(trailingLine));
            return;
          }

          if (waitingForCommandAck && /^ok\b/i.test(trailingLine)) {
            waitingForCommandAck = null;
          }
        }

        const response = Buffer.concat(responseChunks).toString();
        if (this.isLikelyErrorResponse(response)) {
          finish(new Error(response.trim() || 'Printer reported upload failure'));
          return;
        }

        if (waitingForCommandAck) {
          finish(new Error(`Connection closed before acknowledgement for: ${waitingForCommandAck}`));
          return;
        }

        finish(null, { success: true, response });
      });
    });
  }

  async uploadModel(localFilePath, printAfterUpload = false, options = {}) {
    try {
      if (!localFilePath) {
        return { success: false, error: 'No file selected for upload' };
      }

      registerLocalModelDirectory(path.dirname(localFilePath));

      const fileBuffer = await fs.promises.readFile(localFilePath);
      if (!fileBuffer || fileBuffer.length === 0) {
        return { success: false, error: 'Selected file is empty' };
      }

      const remoteModelName = this.sanitizeModelName(path.basename(localFilePath));
      const localThumbnailDataUrl = await this.extractThumbnailDataUrlFromLocalFile(localFilePath);

      let existedBeforeUpload = false;
      try {
        const { models: beforeModels } = await this.getPrinterModelEntries();
        if (Array.isArray(beforeModels)) {
          const targetName = remoteModelName.toLowerCase();
          existedBeforeUpload = beforeModels.some((model) => {
            const candidate = path.basename(model.display_name || model.name || '').toLowerCase();
            return candidate === targetName;
          });
        }
      } catch {
        // Best-effort check; continue even if listing fails.
      }

      let uploadError = null;
      const uploadAttempts = 3;

      for (let attempt = 0; attempt < uploadAttempts; attempt += 1) {
        try {
          await this.uploadFileToPrinter(remoteModelName, fileBuffer);
          uploadError = null;
          break;
        } catch (error) {
          uploadError = error;

          if (!this.isTransientSocketError(error) || attempt === uploadAttempts - 1) {
            break;
          }

          await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
        }
      }

      if (uploadError && this.isTransientSocketError(uploadError)) {
        try {
          const { models: afterModels } = await this.getPrinterModelEntries();
          if (Array.isArray(afterModels)) {
            const targetName = remoteModelName.toLowerCase();
            const existsOnPrinter = afterModels.some((model) => {
              const candidate = path.basename(model.display_name || model.name || '').toLowerCase();
              return candidate === targetName;
            });

            if (existsOnPrinter && !existedBeforeUpload) {
              uploadError = null;
            }
          }
        } catch {
          // Keep original upload error if verification cannot be completed.
        }
      }

      if (uploadError) {
        return { success: false, error: uploadError.message };
      }

      if (localThumbnailDataUrl) {
        this.cacheModelThumbnail(`0:/user/${remoteModelName}`, localThumbnailDataUrl);
        this.cacheModelThumbnail(`/data/${remoteModelName}`, localThumbnailDataUrl);
      }

      if (!printAfterUpload) {
        return {
          success: true,
          model_name: remoteModelName,
          bytes_uploaded: fileBuffer.length,
          printed: false
        };
      }

      // Give firmware a brief settle window after M29 before starting print.
      await new Promise((resolve) => setTimeout(resolve, 500));

      let printError = null;
      const printAttempts = 3;

      for (let attempt = 0; attempt < printAttempts; attempt += 1) {
        const printResult = await this.printModel(remoteModelName, options);
        if (printResult.success) {
          return {
            success: true,
            model_name: remoteModelName,
            bytes_uploaded: fileBuffer.length,
            printed: true
          };
        }

        printError = printResult.error || 'Failed to start print';

        if (!this.isTransientSocketError({ message: printError }) || attempt === printAttempts - 1) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
      }

      return {
        success: false,
        uploaded: true,
        error: `File uploaded but print start failed: ${printError || 'Unknown error'}`,
        model_name: remoteModelName,
        bytes_uploaded: fileBuffer.length,
        printed: false
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}

async function inspectDiscoveryTarget(target) {
  const reachable = await probeTcpEndpoint(target.ip, target.port, DISCOVERY_CONNECT_TIMEOUT_MS);
  if (!reachable) {
    if (target.source !== 'manual') {
      return null;
    }

    return {
      ...target,
      state: 'offline',
      connected: false,
      machine_name: '',
      machine_type: '',
      firmware: '',
      build_area: ''
    };
  }

  const monitor = new FlashforgeMonitor(target.ip, target.port);

  try {
    const machineInfoResponse = await monitor.sendCommandWithRetry('~M115\r\n', {
      timeoutMs: DISCOVERY_IDENTIFY_TIMEOUT_MS
    }, 0);

    const machineInfo = monitor.parseM115MachineInfo(machineInfoResponse || '');

    return {
      ...target,
      state: 'online',
      connected: true,
      machine_name: machineInfo.machine_name || '',
      machine_type: machineInfo.machine_type || '',
      firmware: machineInfo.firmware || '',
      build_area: machineInfo.build_area || ''
    };
  } catch {
    return {
      ...target,
      state: 'reachable',
      connected: true,
      machine_name: '',
      machine_type: '',
      firmware: '',
      build_area: ''
    };
  }
}

function mergeDiscoveryResults(entries) {
  const mergedEntries = new Map();

  for (const entry of entries) {
    if (!entry) {
      continue;
    }

    const entryKey = `${entry.ip}:${entry.port}`;
    const existing = mergedEntries.get(entryKey);
    if (!existing || discoveryStatePriority(entry.state) > discoveryStatePriority(existing.state)) {
      mergedEntries.set(entryKey, entry);
    }
  }

  return Array.from(mergedEntries.values()).sort((left, right) => {
    const stateDiff = discoveryStatePriority(right.state) - discoveryStatePriority(left.state);
    if (stateDiff !== 0) {
      return stateDiff;
    }

    if (left.source !== right.source) {
      return left.source === 'manual' ? -1 : 1;
    }

    if (left.mode !== right.mode) {
      return left.mode === 'LAN' ? -1 : 1;
    }

    const ipSort = left.ip.localeCompare(right.ip, undefined, { numeric: true, sensitivity: 'base' });
    if (ipSort !== 0) {
      return ipSort;
    }

    return left.port - right.port;
  });
}

async function discoverFlashforgeDevices({ ip, port } = {}) {
  const { targets, subnetPrefix } = buildDiscoveryTargets(ip, port);

  if (targets.length === 0) {
    return {
      success: true,
      data: [],
      scanned_targets: 0,
      scanned_subnet: subnetPrefix || null
    };
  }

  const inspectedTargets = await mapWithConcurrency(targets, DISCOVERY_CONCURRENCY, inspectDiscoveryTarget);
  const mergedResults = mergeDiscoveryResults(inspectedTargets);

  const devices = mergedResults.map((device) => ({
    id: `${device.ip}:${device.port}`,
    ip: device.ip,
    port: device.port,
    mode: device.mode,
    source: device.source,
    state: device.state,
    connected: device.connected,
    machine_name: device.machine_name,
    machine_type: device.machine_type,
    firmware: device.firmware,
    build_area: device.build_area
  }));

  return {
    success: true,
    data: devices,
    scanned_targets: targets.length,
    scanned_subnet: subnetPrefix || null
  };
}

// IPC event handlers
ipcMain.handle('discover-devices', async (event, payload = {}) => {
  try {
    return await discoverFlashforgeDevices(payload);
  } catch (error) {
    return {
      success: false,
      error: error.message,
      data: []
    };
  }
});

// Shared monitor instance – reused across all IPC calls for the same printer
let sharedMonitor = null;

function getOrCreateMonitor(ip, port) {
  if (sharedMonitor && sharedMonitor.printerIp === ip && sharedMonitor.printerPort === port) {
    return sharedMonitor;
  }
  sharedMonitor = new FlashforgeMonitor(ip, port);
  return sharedMonitor;
}

ipcMain.handle('test-connection', async (event, { ip, port }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.testConnection();
});

ipcMain.handle('get-status', async (event, { ip, port }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.getPrinterStatus();
});

ipcMain.handle('start-monitoring', async (event, { ip, port, interval }) => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
  }

  const monitor = getOrCreateMonitor(ip, port);
  let isPolling = false;
  
  // Immediately get status when monitoring starts
  const initialStatus = await monitor.getPrinterStatus();
  mainWindow.webContents.send('status-update', initialStatus);
  
  monitorInterval = setInterval(async () => {
    if (isPolling) {
      return;
    }

    isPolling = true;
    try {
      const status = await monitor.getPrinterStatus();
      mainWindow.webContents.send('status-update', status);
    } finally {
      isPolling = false;
    }
  }, interval * 1000);

  return true;
});

ipcMain.handle('stop-monitoring', async () => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  return true;
});

ipcMain.handle('send-print-command', async (event, { ip, port, command }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.sendPrintCommand(command);
});

ipcMain.handle('get-detailed-status', async (event, { ip, port }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.getDetailedStatus();
});

ipcMain.handle('get-machine-info', async (event, { ip, port }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.getMachineInfo();
});

ipcMain.handle('list-models', async (event, { ip, port, checkCode }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.listModels(checkCode || '');
});

ipcMain.handle('upload-model', async (event, { ip, port, filePath, printAfterUpload, levelBeforePrint }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.uploadModel(filePath, Boolean(printAfterUpload), { levelBeforePrint: Boolean(levelBeforePrint) });
});

ipcMain.handle('print-model', async (event, { ip, port, modelName, levelBeforePrint }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.printModel(modelName, { levelBeforePrint: Boolean(levelBeforePrint) });
});

ipcMain.handle('delete-model', async (event, { ip, port, modelName }) => {
  const monitor = getOrCreateMonitor(ip, port);
  return await monitor.deleteModel(modelName);
});

ipcMain.handle('toggle-debug', async () => {
  DEBUG = !DEBUG;
  console.log(`[DEBUG] Debug logging ${DEBUG ? 'ENABLED' : 'DISABLED'}`);
  return DEBUG;
});

ipcMain.handle('get-debug-state', async () => {
  return DEBUG;
});

ipcMain.on('get-user-data-path', (event) => {
  event.returnValue = app.getPath('userData');
});

ipcMain.on('save-settings', (event, settings) => {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
  event.returnValue = settingsPath;
});

ipcMain.on('load-settings', (event) => {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  try {
    if (fs.existsSync(settingsPath)) {
      const data = fs.readFileSync(settingsPath, 'utf-8');
      event.returnValue = { settings: JSON.parse(data), path: settingsPath };
    } else {
      event.returnValue = { settings: null, path: settingsPath };
    }
  } catch {
    event.returnValue = { settings: null, path: settingsPath };
  }
});

// Window control handlers
ipcMain.handle('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.handle('window-close', async () => {
  // Stop monitoring interval
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  sharedMonitor = null;
  if (mainWindow) mainWindow.close();
});
