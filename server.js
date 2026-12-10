const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, execSync } = require('child_process');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = 8080;
const HOME = process.env.HOME;
const SERVERS_DIR = path.join(HOME, 'servers');
const TMP_DIR = path.join(HOME, '.librehost_tmp');
const configPath = path.join(__dirname, 'config.json');
const localConfig = fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
  : {};

const PLAYIT_SECRET = process.env.PLAYIT_SECRET || localConfig.playitSecret || '';
const TUNNEL_DOMAIN = process.env.TUNNEL_DOMAIN || localConfig.tunnelDomain || '';

fs.mkdirSync(SERVERS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

let mcProcess = null;
let activeServer = null;
let restartTarget = null;
let playitProcess = null;
let logBuffer = [];
let onlinePlayers = new Set();

function detectJavaVersion() {
  try {
    const out = execSync('java -version 2>&1').toString();
    const m = out.match(/version "(\d+)/);
    if (m) return `Java ${m[1]}`;
  } catch (_) {}
  return 'Java';
}
const JAVA_VERSION = detectJavaVersion();

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function getLocalIP() {
  const nets = os.networkInterfaces();
  if (nets.wlan0) {
    const wifi = nets.wlan0.find(n => (n.family === 'IPv4' || n.family === 4) && !n.internal);
    if (wifi) return wifi.address;
  }
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if ((net.family === 'IPv4' || net.family === 4) && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

function broadcast(data) {
  const msg = JSON.stringify(data);
  if (data.type === 'log') {
    logBuffer.push(data.entry);
    if (logBuffer.length > 500) logBuffer.shift();
  }
  wss.clients.forEach(c => {
    if (c.readyState === WebSocket.OPEN) c.send(msg);
  });
}

function sanitizeName(name) {
  return (name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getServerPath(name) {
  const safe = sanitizeName(name);
  if (!safe) throw new Error('Invalid server name');
  return path.join(SERVERS_DIR, safe);
}

function resolveSafe(baseDir, relPath = '') {
  const target = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) {
    throw new Error('Path traversal denied');
  }
  return target;
}

function offlineUUID(username) {
  const hash = crypto.createHash('md5').update('OfflinePlayer:' + username).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function findJarFile(dir, metaJar) {
  if (metaJar && fs.existsSync(path.join(dir, metaJar))) return metaJar;
  if (fs.existsSync(path.join(dir, 'paper.jar'))) return 'paper.jar';
  if (fs.existsSync(dir)) {
    const jars = fs.readdirSync(dir).filter(f => f.endsWith('.jar'));
    if (jars.length > 0) return jars[0];
  }
  return metaJar || '';
}

function readMeta(dir) {
  const p = path.join(dir, 'librehost.json');
  let meta = { minRam: 4, maxRam: 6, software: 'Paper', version: '26.3', jarFile: '' };
  if (fs.existsSync(p)) {
    try {
      meta = { ...meta, ...JSON.parse(fs.readFileSync(p, 'utf8')) };
    } catch (_) {}
  }
  meta.jarFile = findJarFile(dir, meta.jarFile);
  return meta;
}

function parseProps(dir) {
  const p = path.join(dir, 'server.properties');
  const defaults = {
    motd: 'Welcome to a Librehost server!',
    'online-mode': 'false',
    gamemode: 'survival',
    difficulty: 'normal',
    'max-players': '20',
    pvp: 'true',
    'view-distance': '7',
    'allow-nether': 'true',
    'enable-command-block': 'false',
    'level-seed': '',
    'white-list': 'true'
  };
  if (!fs.existsSync(p)) return defaults;
  const props = { ...defaults };
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return props;
}

function writeProps(dir, updates) {
  const p = path.join(dir, 'server.properties');
  let lines = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n') : [];
  const handled = new Set();
  lines = lines.map(line => {
    if (!line || line.startsWith('#') || !line.includes('=')) return line;
    const key = line.slice(0, line.indexOf('=')).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      handled.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!handled.has(k)) lines.push(`${k}=${v}`);
  }
  fs.writeFileSync(p, lines.join('\n'));
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val < 10 && i > 0 ? val.toFixed(2) : val.toFixed(1)} ${units[i]}`;
}

function getDirSizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  try {
    const out = execSync(`du -sk "${dirPath}" 2>/dev/null`).toString().trim();
    const kb = parseInt(out.split(/\s+/)[0], 10);
    if (!isNaN(kb)) return kb * 1024;
  } catch (_) {}
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) total += getDirSizeBytes(full);
      else total += fs.statSync(full).size;
    }
  } catch (_) {}
  return total;
}

function getProcessRssMB(pid) {
  if (!pid) return 0;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
    if (m) return Math.round(parseInt(m[1], 10) / 1024);
  } catch (_) {}
  try {
    const out = execSync(`ps -o rss= -p ${pid} 2>/dev/null`).toString().trim();
    const kb = parseInt(out, 10);
    if (!isNaN(kb)) return Math.round(kb / 1024);
  } catch (_) {}
  return 0;
}

function nowTime() {
  return new Date().toTimeString().split(' ')[0];
}

function parseLogLine(rawLine) {
  const clean = rawLine.replace(/\r$/, '');
  const mcMatch = clean.match(/^\[(\d{2}:\d{2}:\d{2})\]\s+\[[^\]]+\/(INFO|WARN|ERROR|FATAL)\]:\s*(.*)$/);
  if (mcMatch) {
    return {
      time: mcMatch[1],
      level: mcMatch[2] === 'FATAL' ? 'ERROR' : mcMatch[2],
      msg: mcMatch[3]
    };
  }
  let level = 'INFO';
  if (/\b(WARN|WARNING)\b/i.test(clean)) level = 'WARN';
  if (/\b(ERROR|Exception|FATAL)\b/i.test(clean)) level = 'ERROR';
  return { time: nowTime(), level, msg: clean };
}

function pushLog(entry) {
  broadcast({ type: 'log', entry });
}

function handleChunk(chunk, isErr = false) {
  const lines = chunk.toString().split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parseLogLine(line);
    if (isErr && entry.level === 'INFO') entry.level = 'WARN';

    const joinMatch = entry.msg.match(/^([a-zA-Z0-9_]{1,16}) joined the game$/);
    if (joinMatch) {
      onlinePlayers.add(joinMatch[1]);
      broadcast({ type: 'players_online', players: Array.from(onlinePlayers) });
    }
    const leftMatch = entry.msg.match(/^([a-zA-Z0-9_]{1,16}) left the game$/);
    if (leftMatch) {
      onlinePlayers.delete(leftMatch[1]);
      broadcast({ type: 'players_online', players: Array.from(onlinePlayers) });
    }
    pushLog(entry);
  }
}

function ensurePlayitRunning() {
  if (!playitProcess && fs.existsSync(path.join(HOME, 'playit-linux-aarch64'))) {
    playitProcess = spawn(
      'termux-chroot',
      ['./playit-linux-aarch64', '--secret', PLAYIT_SECRET, '-l', 'playit.log'],
      { cwd: HOME }
    );
    playitProcess.on('close', () => {
      playitProcess = null;
      broadcast({ type: 'playit', running: false });
    });
    broadcast({ type: 'playit', running: true });
  }
}

function startMcProcess(name) {
  const dir = getServerPath(name);
  const meta = readMeta(dir);
  if (!meta.jarFile || !fs.existsSync(path.join(dir, meta.jarFile))) {
    throw new Error('No server .jar executable found. Upload one in Options first.');
  }

  logBuffer = [];
  onlinePlayers.clear();
  activeServer = name;

  broadcast({ type: 'status', running: true, activeServer });
  pushLog({
    time: nowTime(),
    level: 'INFO',
    msg: `[LibreHost] Starting "${name}" using ${meta.jarFile} (${meta.minRam}G - ${meta.maxRam}G RAM)...`
  });

  mcProcess = spawn(
    'java',
    [`-Xms${meta.minRam}G`, `-Xmx${meta.maxRam}G`, '-XX:+UseG1GC', '-jar', meta.jarFile, '--nogui'],
    { cwd: dir }
  );

  mcProcess.stdout.on('data', d => handleChunk(d, false));
  mcProcess.stderr.on('data', d => handleChunk(d, true));

  mcProcess.on('close', code => {
    pushLog({
      time: nowTime(),
      level: 'WARN',
      msg: `[LibreHost] Server "${name}" stopped (exit code ${code}).`
    });
    mcProcess = null;
    activeServer = null;
    onlinePlayers.clear();
    broadcast({ type: 'status', running: false, activeServer: null });
    if (restartTarget) {
      const next = restartTarget;
      restartTarget = null;
      setTimeout(() => {
        try { startMcProcess(next); } catch (_) {}
      }, 1200);
    }
  });

  ensurePlayitRunning();
}

// ---------------------------------------------------------------------------
// REST API ENDPOINTS
// ---------------------------------------------------------------------------

app.get('/api/status', (req, res) => {
  const dirs = fs.readdirSync(SERVERS_DIR).filter(f => fs.statSync(path.join(SERVERS_DIR, f)).isDirectory());
  const servers = dirs.map(name => {
    const dir = path.join(SERVERS_DIR, name);
    const props = parseProps(dir);
    const meta = readMeta(dir);
    const iconPath = path.join(dir, 'server-icon.png');
    const icon = fs.existsSync(iconPath)
      ? `data:image/png;base64,${fs.readFileSync(iconPath).toString('base64')}`
      : null;
    return {
      id: name,
      name,
      motd: props.motd || name,
      status: activeServer === name && Boolean(mcProcess) ? 'online' : 'offline',
      minRam: meta.minRam,
      maxRam: meta.maxRam,
      software: meta.software || 'Paper',
      version: meta.version || '26.3',
      jarFile: meta.jarFile || '',
      hasJar: Boolean(meta.jarFile && fs.existsSync(path.join(dir, meta.jarFile))),
      icon
    };
  });

  const rssMB = mcProcess ? getProcessRssMB(mcProcess.pid) : 0;

  res.json({
    servers,
    running: Boolean(mcProcess),
    activeServer,
    playitRunning: Boolean(playitProcess),
    localIP: getLocalIP(),
    port: PORT,
    tunnelDomain: TUNNEL_DOMAIN,
    javaVersion: JAVA_VERSION,
    rssMB,
    onlinePlayers: Array.from(onlinePlayers)
  });
});

app.post('/api/servers', (req, res) => {
  try {
    const name = sanitizeName(req.body.name);
    const dir = getServerPath(name);
    if (fs.existsSync(dir)) return res.status(400).json({ error: 'A server with that name already exists' });

    const minRam = Math.max(1, parseInt(req.body.minRam, 10) || 2);
    const maxRam = Math.max(minRam, parseInt(req.body.maxRam, 10) || 4);
    const software = (req.body.software || 'Paper').trim();
    const version = (req.body.version || '26.3').trim();
    const motd = (req.body.motd || 'Welcome to a Librehost server!').trim();

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'eula.txt'), 'eula=true\n');

    let jarFile = '';
    if (!req.body.expectUpload) {
      const donor = fs.readdirSync(SERVERS_DIR).find(s => {
        const d = path.join(SERVERS_DIR, s);
        const m = readMeta(d);
        return m.jarFile && fs.existsSync(path.join(d, m.jarFile));
      });
      if (donor) {
        const donorMeta = readMeta(path.join(SERVERS_DIR, donor));
        jarFile = donorMeta.jarFile;
        fs.copyFileSync(path.join(SERVERS_DIR, donor, jarFile), path.join(dir, jarFile));
      }
    }

    fs.writeFileSync(
      path.join(dir, 'librehost.json'),
      JSON.stringify({ minRam, maxRam, software, version, jarFile }, null, 2)
    );
    const defaultProps = parseProps(dir);
    defaultProps.motd = motd;
    writeProps(dir, defaultProps);

    res.json({ ok: true, id: name, name });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/import', express.raw({ type: 'application/octet-stream', limit: '600mb' }), (req, res) => {
  try {
    const name = sanitizeName(req.query.name || 'Restored_' + Date.now());
    const dir = getServerPath(name);
    if (fs.existsSync(dir)) return res.status(400).json({ error: 'A server with that name already exists' });

    fs.mkdirSync(dir, { recursive: true });
    const tmpZip = path.join(TMP_DIR, `imp_${Date.now()}.zip`);
    fs.writeFileSync(tmpZip, req.body);

    execFile('unzip', ['-q', tmpZip, '-d', dir], err => {
      fs.rmSync(tmpZip, { force: true });
      if (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        return res.status(500).json({ error: 'Invalid or corrupted .zip archive' });
      }
      const items = fs.readdirSync(dir);
      if (items.length === 1 && fs.statSync(path.join(dir, items[0])).isDirectory()) {
        const inner = path.join(dir, items[0]);
        for (const f of fs.readdirSync(inner)) {
          fs.renameSync(path.join(inner, f), path.join(dir, f));
        }
        fs.rmdirSync(inner);
      }
      fs.writeFileSync(path.join(dir, 'eula.txt'), 'eula=true\n');
      const meta = readMeta(dir);
      fs.writeFileSync(path.join(dir, 'librehost.json'), JSON.stringify(meta, null, 2));
      res.json({ ok: true, id: name, name });
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/servers/:name', (req, res) => {
  try {
    if (activeServer === req.params.name && mcProcess) {
      return res.status(400).json({ error: 'Stop the server before deleting it' });
    }
    fs.rmSync(getServerPath(req.params.name), { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/servers/:name', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Server not found' });
    const iconPath = path.join(dir, 'server-icon.png');
    const icon = fs.existsSync(iconPath)
      ? `data:image/png;base64,${fs.readFileSync(iconPath).toString('base64')}`
      : null;
    const meta = readMeta(dir);
    const isOnline = activeServer === req.params.name && Boolean(mcProcess);
    const rssMB = isOnline ? getProcessRssMB(mcProcess.pid) : 0;
    const backupSize = formatBytes(getDirSizeBytes(dir));

    res.json({
      id: req.params.name,
      name: req.params.name,
      status: isOnline ? 'online' : 'offline',
      meta,
      props: parseProps(dir),
      hasJar: Boolean(meta.jarFile && fs.existsSync(path.join(dir, meta.jarFile))),
      icon,
      backupSize,
      localIP: getLocalIP(),
      tunnelDomain: TUNNEL_DOMAIN,
      javaVersion: JAVA_VERSION,
      rssMB,
      onlinePlayers: isOnline ? Array.from(onlinePlayers) : []
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/config', (req, res) => {
  try {
    let currentName = sanitizeName(req.params.name);
    let dir = getServerPath(currentName);
    if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Server not found' });

    const requestedName = req.body.newName ? sanitizeName(req.body.newName) : currentName;
    if (requestedName && requestedName !== currentName) {
      if (activeServer === currentName && mcProcess) {
        return res.status(400).json({ error: 'Stop the server before renaming it' });
      }
      const newDir = getServerPath(requestedName);
      if (fs.existsSync(newDir)) {
        return res.status(400).json({ error: 'Target server name already exists' });
      }
      fs.renameSync(dir, newDir);
      dir = newDir;
      currentName = requestedName;
    }

    if (req.body.meta) {
      const existing = readMeta(dir);
      const merged = { ...existing, ...req.body.meta };
      fs.writeFileSync(path.join(dir, 'librehost.json'), JSON.stringify(merged, null, 2));
    }
    if (req.body.props) {
      writeProps(dir, req.body.props);
    }

    res.json({ ok: true, id: currentName, name: currentName });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/icon', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const b64 = (req.body.dataUrl || '').replace(/^data:image\/png;base64,/, '');
    if (!b64) return res.status(400).json({ error: 'Invalid PNG image' });
    fs.writeFileSync(path.join(dir, 'server-icon.png'), Buffer.from(b64, 'base64'));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/jar', express.raw({ type: 'application/octet-stream', limit: '300mb' }), (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const rawName = path.basename(req.query.filename || 'server.jar').replace(/[^a-zA-Z0-9._-]/g, '_');
    const jarName = rawName.endsWith('.jar') ? rawName : `${rawName}.jar`;

    const meta = readMeta(dir);
    if (meta.jarFile && meta.jarFile !== jarName && fs.existsSync(path.join(dir, meta.jarFile))) {
      fs.rmSync(path.join(dir, meta.jarFile), { force: true });
    }

    fs.writeFileSync(path.join(dir, jarName), req.body);
    meta.jarFile = jarName;
    fs.writeFileSync(path.join(dir, 'librehost.json'), JSON.stringify(meta, null, 2));
    res.json({ ok: true, jarFile: jarName });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Power & Console
app.post('/api/servers/:name/start', (req, res) => {
  try {
    if (mcProcess) return res.status(400).json({ error: 'Another server instance is already running' });
    startMcProcess(req.params.name);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/stop', (req, res) => {
  if (!mcProcess) return res.status(400).json({ error: 'No active server running' });
  restartTarget = null;
  mcProcess.stdin.write('stop\n');
  res.json({ ok: true });
});

app.post('/api/servers/:name/restart', (req, res) => {
  try {
    if (!mcProcess) {
      startMcProcess(req.params.name);
      return res.json({ ok: true });
    }
    restartTarget = req.params.name;
    mcProcess.stdin.write('stop\n');
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/command', (req, res) => {
  if (!mcProcess) return res.status(400).json({ error: 'Server is offline' });
  const cmd = (req.body.cmd || '').trim();
  if (!cmd) return res.status(400).json({ error: 'Empty command' });
  pushLog({ time: nowTime(), level: 'INFO', msg: `> ${cmd}` });
  mcProcess.stdin.write(`${cmd}\n`);
  res.json({ ok: true });
});

// Logs (latest.log + archived .log.gz)
app.get('/api/servers/:name/logs', (req, res) => {
  try {
    const logsDir = path.join(getServerPath(req.params.name), 'logs');
    let latestEntries = [];
    const latestPath = path.join(logsDir, 'latest.log');
    if (fs.existsSync(latestPath)) {
      const lines = fs.readFileSync(latestPath, 'utf8').split('\n').filter(Boolean);
      latestEntries = lines.slice(-600).map(parseLogLine);
    } else if (activeServer === req.params.name) {
      latestEntries = logBuffer;
    }

    let archived = [];
    if (fs.existsSync(logsDir)) {
      archived = fs.readdirSync(logsDir)
        .filter(f => f.endsWith('.log.gz'))
        .sort()
        .reverse()
        .map(f => {
          const st = fs.statSync(path.join(logsDir, f));
          return {
            name: f,
            date: st.mtime.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            size: formatBytes(st.size)
          };
        });
    }
    res.json({ latest: latestEntries, archived });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/servers/:name/logs/:file/download', (req, res) => {
  try {
    const filePath = resolveSafe(path.join(getServerPath(req.params.name), 'logs'), req.params.file);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Log file not found' });
    res.download(filePath, path.basename(filePath));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Worlds
app.get('/api/servers/:name/worlds', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const defs = [
      { key: 'world', label: 'Overworld', folder: 'world' },
      { key: 'world_nether', label: 'Nether', folder: 'world_nether' },
      { key: 'world_the_end', label: 'The End', folder: 'world_the_end' }
    ];
    const worlds = {};
    for (const d of defs) {
      const wDir = path.join(dir, d.folder);
      const generated = fs.existsSync(wDir);
      worlds[d.key] = {
        label: d.label,
        folder: d.folder,
        generated,
        size: generated ? formatBytes(getDirSizeBytes(wDir)) : '0 MB'
      };
    }
    res.json({ worlds });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/servers/:name/worlds/:world/download', (req, res) => {
  const wName = req.params.world;
  if (!['world', 'world_nether', 'world_the_end'].includes(wName)) return res.status(400).end();
  const wDir = path.join(getServerPath(req.params.name), wName);
  if (!fs.existsSync(wDir)) return res.status(404).json({ error: 'Dimension not generated yet' });

  const outZip = path.join(TMP_DIR, `${req.params.name}_${wName}_${Date.now()}.zip`);
  execFile('zip', ['-r', '-q', outZip, '.'], { cwd: wDir }, err => {
    if (err) return res.status(500).json({ error: 'Failed to compress world' });
    res.download(outZip, `${wName}.zip`, () => fs.rmSync(outZip, { force: true }));
  });
});

app.post('/api/servers/:name/worlds/:world/upload', express.raw({ type: 'application/octet-stream', limit: '500mb' }), (req, res) => {
  const wName = req.params.world;
  if (!['world', 'world_nether', 'world_the_end'].includes(wName)) return res.status(400).end();
  if (activeServer === req.params.name && mcProcess) {
    return res.status(400).json({ error: 'Stop the server before uploading a world' });
  }

  const wDir = path.join(getServerPath(req.params.name), wName);
  fs.rmSync(wDir, { recursive: true, force: true });
  fs.mkdirSync(wDir, { recursive: true });

  const tmpZip = path.join(TMP_DIR, `w_${Date.now()}.zip`);
  fs.writeFileSync(tmpZip, req.body);

  execFile('unzip', ['-q', tmpZip, '-d', wDir], err => {
    fs.rmSync(tmpZip, { force: true });
    if (err) return res.status(500).json({ error: 'Invalid world .zip archive' });
    const items = fs.readdirSync(wDir);
    if (items.length === 1 && fs.statSync(path.join(wDir, items[0])).isDirectory()) {
      const inner = path.join(wDir, items[0]);
      for (const f of fs.readdirSync(inner)) {
        fs.renameSync(path.join(inner, f), path.join(wDir, f));
      }
      fs.rmdirSync(inner);
    }
    res.json({ ok: true });
  });
});

app.delete('/api/servers/:name/worlds/:world', (req, res) => {
  const wName = req.params.world;
  if (!['world', 'world_nether', 'world_the_end'].includes(wName)) return res.status(400).end();
  if (activeServer === req.params.name && mcProcess) {
    return res.status(400).json({ error: 'Stop the server before resetting a dimension' });
  }
  fs.rmSync(path.join(getServerPath(req.params.name), wName), { recursive: true, force: true });
  res.json({ ok: true });
});

// Players
app.get('/api/servers/:name/players', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const readList = f => {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) return [];
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return []; }
    };
    res.json({
      whitelist: readList('whitelist.json').map(x => x.name).filter(Boolean),
      ops: readList('ops.json').map(x => x.name).filter(Boolean),
      bannedPlayers: readList('banned-players.json').map(x => x.name).filter(Boolean),
      bannedIps: readList('banned-ips.json').map(x => x.ip).filter(Boolean)
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/players', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const { list, action, value } = req.body;
    const val = (value || '').trim();
    if (!val) return res.status(400).json({ error: 'Empty value' });

    const fileMap = {
      whitelist: 'whitelist.json',
      ops: 'ops.json',
      bannedPlayers: 'banned-players.json',
      bannedIps: 'banned-ips.json'
    };
    const fileName = fileMap[list];
    if (!fileName) return res.status(400).json({ error: 'Invalid player list' });

    const filePath = path.join(dir, fileName);
    let arr = [];
    if (fs.existsSync(filePath)) {
      try { arr = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) {}
    }

    if (action === 'add') {
      if (list === 'bannedIps') {
        if (!arr.some(x => x.ip === val)) {
          arr.push({
            ip: val,
            created: new Date().toISOString(),
            source: 'LibreHost',
            expires: 'forever',
            reason: 'Banned via LibreHost Panel'
          });
        }
      } else if (!arr.some(x => (x.name || '').toLowerCase() === val.toLowerCase())) {
        const entry = { uuid: offlineUUID(val), name: val };
        if (list === 'ops') {
          entry.level = 4;
          entry.bypassesPlayerLimit = false;
        }
        if (list === 'bannedPlayers') {
          entry.created = new Date().toISOString();
          entry.source = 'LibreHost';
          entry.expires = 'forever';
          entry.reason = 'Banned via LibreHost Panel';
        }
        arr.push(entry);
      }
    } else {
      arr = arr.filter(x =>
        list === 'bannedIps' ? x.ip !== val : (x.name || '').toLowerCase() !== val.toLowerCase()
      );
    }
    fs.writeFileSync(filePath, JSON.stringify(arr, null, 2));

    if (activeServer === req.params.name && mcProcess) {
      const cmdMap = {
        whitelist: action === 'add' ? `whitelist add ${val}` : `whitelist remove ${val}`,
        ops: action === 'add' ? `op ${val}` : `deop ${val}`,
        bannedPlayers: action === 'add' ? `ban ${val}` : `pardon ${val}`,
        bannedIps: action === 'add' ? `ban-ip ${val}` : `pardon-ip ${val}`
      };
      mcProcess.stdin.write(cmdMap[list] + '\n');
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Files
app.get('/api/servers/:name/files', (req, res) => {
  try {
    const base = getServerPath(req.params.name);
    const rel = req.query.path || '/';
    const target = resolveSafe(base, rel);
    const entries = fs.readdirSync(target).map(item => {
      const full = path.join(target, item);
      const st = fs.statSync(full);
      return {
        name: item,
        type: st.isDirectory() ? 'dir' : 'file',
        size: st.isDirectory() ? '-' : formatBytes(st.size)
      };
    });
    res.json({ path: rel, entries });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/servers/:name/file-content', (req, res) => {
  try {
    const file = resolveSafe(getServerPath(req.params.name), req.query.path || '');
    res.json({ content: fs.readFileSync(file, 'utf8') });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/file-content', (req, res) => {
  try {
    const file = resolveSafe(getServerPath(req.params.name), req.body.path || '');
    fs.writeFileSync(file, req.body.content || '');
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/files/upload', express.raw({ type: 'application/octet-stream', limit: '300mb' }), (req, res) => {
  try {
    const dir = resolveSafe(getServerPath(req.params.name), req.query.dir || '/');
    const fileName = path.basename(req.query.filename || 'file.bin');
    fs.writeFileSync(path.join(dir, fileName), req.body);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/servers/:name/files/mkdir', (req, res) => {
  try {
    const folderName = path.basename(req.body.folderName || 'new_folder').replace(/[\/\\]/g, '');
    const dir = resolveSafe(getServerPath(req.params.name), path.join(req.body.dir || '/', folderName));
    fs.mkdirSync(dir, { recursive: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/servers/:name/files', (req, res) => {
  try {
    const target = resolveSafe(getServerPath(req.params.name), req.query.path || '');
    fs.rmSync(target, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Full Server Backup
app.get('/api/servers/:name/backup', (req, res) => {
  try {
    const dir = getServerPath(req.params.name);
    const dateTag = new Date().toISOString().slice(0, 10);
    const archiveName = `${req.params.name.toLowerCase()}-backup-${dateTag}.zip`;
    const outZip = path.join(TMP_DIR, `backup_${req.params.name}_${Date.now()}.zip`);

    execFile('zip', ['-r', '-q', outZip, '.'], { cwd: dir }, err => {
      if (err) return res.status(500).json({ error: 'Failed to create backup archive' });
      res.download(outZip, archiveName, () => fs.rmSync(outZip, { force: true }));
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

wss.on('connection', ws => {
  ws.send(JSON.stringify({
    type: 'init',
    logs: logBuffer,
    running: Boolean(mcProcess),
    activeServer,
    playitRunning: Boolean(playitProcess),
    onlinePlayers: Array.from(onlinePlayers)
  }));
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log(`\n========================================`);
  console.log(` LibreHost active at: http://${ip}:${PORT}`);
  console.log(`========================================\n`);
});
