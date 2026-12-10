'use strict';

const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { extname, join, resolve, sep } = require('node:path');
const { resolveCanvasSize } = require('../dist/project-store.js');
const { createCloudGpuManager } = require('./cloud-gpu.cjs');

const sha256 = value => createHash('sha256').update(value).digest('hex');
const idPattern = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const emptyDocument = () => ({ assets: {}, blocks: {}, jobs: {} });
const format = 'wuying-project-v1';
const owner = 'local-workspace';
const backupLimit = 256 * 1024 * 1024;
const mediaLimit = 128 * 1024 * 1024;
const staticTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.avif': 'image/avif', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.otf': 'font/otf'
};

class WorkspaceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireValue(condition, message) {
  if (!condition) throw new WorkspaceError(400, message);
}

function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function nameOf(value) { return typeof value === 'string' && value.trim().slice(0, 80) || '未命名文件'; }
function sanitizeFlowBrief(raw) {
  if (!object(raw)) return null;
  const category = typeof raw.category === 'string' ? raw.category.trim().slice(0, 30) : '';
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 200) : '';
  return (category || text) ? { category, text } : null;
}

function validateDocument(value) {
  requireValue(object(value) && ['assets', 'blocks', 'jobs'].every(key =>
    object(value[key]) && Object.keys(value[key]).every(id => idPattern.test(id))),'工作台数据无效。');
  return JSON.stringify(value);
}

function validateProject(value) {
  requireValue(object(value) && idPattern.test(value.id) &&
    Number.isSafeInteger(value.createdAt) && Number.isSafeInteger(value.updatedAt),
    '项目编号或时间无效。');
  return { ...value, id: value.id.toLowerCase(), name: nameOf(value.name) };
}

function validMediaKey(scope, key) {
  if (scope === 'workspace') return typeof key === 'string' && idPattern.test(key);
  if (scope !== 'project' || typeof key !== 'string') return false;
  const [kind, slot, extra] = key.split('/');
  if (extra !== undefined) return false;
  if (kind === 'reference') return slot === undefined;
  if (kind === 'presentation') return slot === 'selected' || idPattern.test(slot || '');
  return (kind === 'video' || kind === 'image-card') && idPattern.test(slot || '');
}

function validateMedia(items = [], workspaceOnly = false) {
  requireValue(Array.isArray(items) && items.length <= 20000, '素材清单无效。');
  const keys = new Set();
  return items.map(item => {
    requireValue(object(item) && validMediaKey(item.scope, item.key) && (!workspaceOnly || item.scope === 'workspace'),
      '素材编号无效。');
    const { scope } = item;
    const key = item.key.toLowerCase();
    const label = scope + ':' + key;
    requireValue(!keys.has(label), '素材清单中存在重复编号。');
    keys.add(label);
    requireValue(typeof item.data === 'string' && item.data.length <= Math.ceil(mediaLimit / 3) * 4,
      '单个素材超过 128 MiB 或缺少文件内容。');
    const bytes = Buffer.from(item.data, 'base64');
    requireValue(bytes.length > 0 && bytes.length <= mediaLimit && bytes.toString('base64') === item.data,
      '素材文件内容无效。');
    const type = typeof item.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(item.type) && item.type.length <= 120
      ? item.type : 'application/octet-stream';
    const metadata = item.metadata === undefined ? null : item.metadata;
    requireValue(metadata === null || (object(metadata) && !Object.hasOwn(metadata, 'blob')), '素材附加信息无效。');
    return { scope, key, bytes, type, metadata: metadata === null ? null : JSON.stringify(metadata), hash: sha256(bytes) };
  });
}

async function readJson(req, maximum) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw new WorkspaceError(415, '请提交 JSON 数据。');
  }
  if (Number(req.headers['content-length']) > maximum) {
    req.resume();
    throw new WorkspaceError(413, '文件超过单次上传上限。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maximum) chunks.push(chunk);
  }
  if (size > maximum) throw new WorkspaceError(413, '文件超过单次上传上限。');
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new WorkspaceError(400, 'JSON 文件无法读取。'); }
  requireValue(object(data), '请求需要 JSON 对象。');
  return data;
}

const COMFY_PROXY_PREFIXES = [
  '/models/', '/object_info/', '/history/', '/api/jobs/'
];
const COMFY_PROXY_EXACT = new Set([
  '/models', '/object_info', '/upload/image', '/prompt', '/history',
  '/view', '/queue', '/system_stats', '/interrupt', '/free'
]);

function parseComfyTarget(raw, selfHost) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw new WorkspaceError(400, 'ComfyUI 服务地址格式无效。');
  }
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:')) {
    throw new WorkspaceError(400, '远程 ComfyUI 地址必须使用 HTTPS，本机可使用 HTTP。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new WorkspaceError(400, 'ComfyUI 地址请勿包含登录凭据、查询参数或片段。');
  }
  if (selfHost && url.host.toLowerCase() === String(selfHost).toLowerCase()) {
    throw new WorkspaceError(400, 'ComfyUI 地址不能指向工作台自身。');
  }
  return { url, base: url.origin + url.pathname.replace(/\/+$/, ''), isLoopback };
}

function isAllowedComfyPath(comfyPath) {
  if (typeof comfyPath !== 'string' || !comfyPath.startsWith('/')) return false;
  if (comfyPath.includes('..') || comfyPath.includes('\\') || /[\x00-\x1f]/.test(comfyPath)) return false;
  return COMFY_PROXY_EXACT.has(comfyPath) || COMFY_PROXY_PREFIXES.some(prefix => comfyPath.startsWith(prefix));
}

// 本机 ComfyUI 自动拉起与断线自愈：打开工作台或代理遇到 8188 未就绪时自动启动并等待就绪，实现「打开平台即可稳定连接」
function createComfyAutoLauncher(options = {}) {
  const port = Number(options.port) || 8188;
  const logFile = options.logFile || '';
  const candidates = [
    process.env.WUYING_COMFY_DIR,
    options.comfyDir,
    'D:\\Comfy-Desktop\\ComfyUI-Installs\\毕设\\ComfyUI'
  ].filter(Boolean);

  const findInstall = () => {
    for (const dir of candidates) {
      const mainPy = join(dir, 'main.py');
      if (!existsSync(mainPy)) continue;
      const venvPy = join(dir, '.venv', 'Scripts', 'python.exe');
      if (existsSync(venvPy)) return { dir, python: venvPy, mainPy };
    }
    return null;
  };

  const probeOnce = () => new Promise(resolveProbe => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/models/checkpoints',
      method: 'GET',
      timeout: 1500
    }, res => {
      res.resume();
      resolveProbe(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('timeout', () => { req.destroy(); resolveProbe(false); });
    req.on('error', () => resolveProbe(false));
    req.end();
  });

  let bootPromise = null;
  let lastSpawnAt = 0;

  const isLocalTarget = target => {
    try {
      const u = new URL(target.base);
      const tPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && tPort === port;
    } catch {
      return false;
    }
  };

  const ensureRunning = (waitMs = 45_000) => {
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      if (await probeOnce()) return true;
      const install = findInstall();
      if (!install) return false;
      const now = Date.now();
      if (now - lastSpawnAt > 20_000) {
        lastSpawnAt = now;
        let logFd = null;
        try {
          if (logFile) logFd = openSync(logFile, 'w');
          const child = spawn(
            install.python,
            ['main.py', '--listen', '127.0.0.1', '--port', String(port), '--enable-cors-header', '*'],
            {
              cwd: install.dir,
              detached: true,
              windowsHide: true,
              stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
              env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
            }
          );
          child.unref();
        } catch {
          return false;
        } finally {
          if (logFd !== null) { try { closeSync(logFd); } catch {} }
        }
      }
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 800));
        if (await probeOnce()) return true;
      }
      return false;
    })().finally(() => {
      bootPromise = null;
    });
    return bootPromise;
  };

  return {
    port,
    isLocalTarget,
    isBooting: () => !!bootPromise,
    ensureRunning,
    warmStart: () => { void ensureRunning(45_000); }
  };
}

function proxyComfyHttp(req, res, parsedUrl, selfHost, comfyLauncher = null) {
  return new Promise(async resolvePromise => {
    const method = req.method;
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      send(res, 405, { error: '不支持的 ComfyUI 请求方法。' });
      return resolvePromise();
    }
    const comfyPath = parsedUrl.pathname.slice('/api/comfy-proxy'.length) || '/';
    if (!isAllowedComfyPath(comfyPath)) {
      send(res, 400, { error: '不支持的 ComfyUI 接口路径。' });
      return resolvePromise();
    }
    const rawTarget = req.headers['x-comfy-target'] || parsedUrl.searchParams.get('_comfyTarget') || '';
    let target;
    try {
      target = parseComfyTarget(rawTarget, selfHost);
    } catch (error) {
      send(res, error.status || 400, { error: error.message });
      return resolvePromise();
    }
    const canAutoHeal = !!(comfyLauncher && comfyLauncher.isLocalTarget(target));
    // 若本机 ComfyUI 正在自动拉起中（或 POST 请求无法重试流），先等待就绪再转发
    if (canAutoHeal && (comfyLauncher.isBooting() || method === 'POST')) {
      await comfyLauncher.ensureRunning(45_000);
    }
    const forwardParams = new URLSearchParams(parsedUrl.searchParams);
    forwardParams.delete('_comfyTarget');
    const query = forwardParams.toString();
    const upstreamUrl = new URL(target.base + comfyPath + (query ? '?' + query : ''));
    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = { host: upstreamUrl.host };
    for (const key of ['content-type', 'content-length', 'accept']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    const sendProxyError = (status, code, message) => {
      if (res.destroyed || res.writableEnded) return finish();
      if (!res.headersSent) {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Comfy-Proxied': '1',
          'X-Comfy-Proxy-Error': '1'
        });
        res.end(JSON.stringify({ error: { code, message } }));
      } else {
        res.destroy();
      }
      finish();
    };

    const forwardOnce = allowHealRetry => {
      const upstreamReq = transport.request(upstreamUrl, { method, headers }, upstreamRes => {
        if (res.destroyed) {
          upstreamRes.resume();
          return finish();
        }
        const outHeaders = { 'Cache-Control': 'no-store', 'X-Comfy-Proxied': '1' };
        if (upstreamRes.headers['content-type']) outHeaders['Content-Type'] = upstreamRes.headers['content-type'];
        if (upstreamRes.headers['content-length']) outHeaders['Content-Length'] = upstreamRes.headers['content-length'];
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        if (method === 'HEAD') {
          upstreamRes.resume();
          res.end();
          return finish();
        }
        upstreamRes.on('error', () => {
          if (!res.destroyed) res.destroy();
          finish();
        });
        res.once('finish', finish);
        upstreamRes.pipe(res);
      });

      upstreamReq.setTimeout(60_000, () => {
        upstreamReq.destroy(Object.assign(new Error('ComfyUI 响应超时'), { code: 'ETIMEDOUT' }));
      });
      upstreamReq.on('error', error => {
        if (allowHealRetry && canAutoHeal && method !== 'POST' && error?.code !== 'ETIMEDOUT' && !res.destroyed) {
          comfyLauncher.ensureRunning(45_000).then(ok => {
            if (settled || res.destroyed) return finish();
            if (ok) forwardOnce(false);
            else sendProxyError(502, 'UPSTREAM_UNREACHABLE', '无法连接 ComfyUI（' + target.base + '），请确认服务已启动且端口正确。');
          });
          return;
        }
        if (error?.code === 'ETIMEDOUT') {
          sendProxyError(504, 'UPSTREAM_TIMEOUT', '连接 ComfyUI 超时，请检查服务是否可用。');
        } else {
          sendProxyError(502, 'UPSTREAM_UNREACHABLE', '无法连接 ComfyUI（' + target.base + '），请确认服务已启动且端口正确。');
        }
      });
      req.once('aborted', () => { upstreamReq.destroy(); finish(); });
      res.once('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
        finish();
      });

      if (method === 'POST') req.pipe(upstreamReq);
      else upstreamReq.end();
    };

    forwardOnce(true);
  });
}

function send(res, status, content) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(content));
}

function servePage(req, res, path, dist) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let relative;
  try { relative = decodeURIComponent(path === '/' ? '/files.html' : path); }
  catch { return false; }
  if (!relative.split('/').slice(1).every(part => part && !/^[.]|[:\\\x00-\x1f]/.test(part))) return false;
  const type = staticTypes[extname(relative).toLowerCase()];
  if (!type) return false;
  let file, size;
  try {
    file = realpathSync(join(dist, relative));
    if (!file.startsWith(dist + sep)) return false;
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    size = stat.size;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size });
  if (req.method === 'HEAD') res.end();
  else {
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  }
  return true;
}

function createWorkspaceServer({
  directory,
  staticDirectory = join(__dirname, '..', 'dist'),
  autoStartComfy = false,
  autoStartCloud = false,
  cloudGpuManager = null,
  idleShutdownMs = 0,
  comfyDir = '',
  comfyPort = 8188
} = {}) {
  const dataDirectory = resolve(directory || join(__dirname, '..', '.wuying-local', 'workspace'));
  const dist = realpathSync(staticDirectory);
  mkdirSync(dataDirectory, { recursive: true });
  const mediaRoot = join(dataDirectory, 'media');
  mkdirSync(mediaRoot, { recursive: true });

  const db = new DatabaseSync(join(dataDirectory, 'workspace.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      owner TEXT NOT NULL REFERENCES accounts (id), id TEXT NOT NULL, metadata TEXT NOT NULL,
      document TEXT NOT NULL, revision INTEGER NOT NULL, activity INTEGER NOT NULL, PRIMARY KEY (owner, id)
    );
    CREATE TABLE IF NOT EXISTS media (
      owner TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
      digest TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, metadata TEXT,
      PRIMARY KEY (owner, project, scope, key),
      FOREIGN KEY (owner, project) REFERENCES projects (owner, id)
    );
  `);

  const sql = Object.fromEntries(Object.entries({
    list: 'SELECT metadata FROM projects WHERE owner = ? ORDER BY activity DESC, id',
    project: 'SELECT * FROM projects WHERE owner = ? AND id = ?',
    newProject: 'INSERT INTO projects VALUES (?, ?, ?, ?, 1, ?)',
    rename: 'UPDATE projects SET metadata = ?, activity = ? WHERE owner = ? AND id = ?',
    updateDocument: 'UPDATE projects SET document = ?, revision = revision + 1, activity = ? WHERE owner = ? AND id = ? AND revision = ?',
    listMedia: 'SELECT scope, key, digest, type, size, metadata FROM media WHERE owner = ? AND project = ? ORDER BY scope, key',
    media: 'SELECT digest, type, size FROM media WHERE owner = ? AND project = ? AND scope = ? AND key = ?',
    newMedia: 'INSERT INTO media VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    putMedia: `INSERT INTO media VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner, project, scope, key) DO UPDATE
      SET digest = excluded.digest, type = excluded.type, size = excluded.size, metadata = excluded.metadata`,
    dropMedia: 'DELETE FROM media WHERE owner = ? AND project = ? AND scope = ? AND key = ?',
    dropProjectMedia: 'DELETE FROM media WHERE owner = ? AND project = ?',
    dropProject: 'DELETE FROM projects WHERE owner = ? AND id = ?',
    referencedDigests: 'SELECT DISTINCT digest FROM media'
  }).map(([key, value]) => [key, db.prepare(value)]));

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function mediaPath(digest) { return join(mediaRoot, digest.slice(0, 2), digest); }

  function pruneMediaFiles() {
    const referenced = new Set(sql.referencedDigests.all().map(row => row.digest));
    let removed = 0;
    if (!existsSync(mediaRoot)) return removed;
    for (const prefix of readdirSync(mediaRoot)) {
      const bucket = join(mediaRoot, prefix);
      if (!statSync(bucket).isDirectory()) continue;
      for (const digest of readdirSync(bucket)) {
        if (referenced.has(digest)) continue;
        rmSync(join(bucket, digest), { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function saveMedia(owner, project, items, replace = false) {
    for (const item of items) {
      const path = mediaPath(item.hash);
      if (!existsSync(path)) {
        mkdirSync(join(mediaRoot, item.hash.slice(0, 2)), { recursive: true });
        const temporary = path + '.' + randomUUID() + '.tmp';
        writeFileSync(temporary, item.bytes, { flag: 'wx' });
        renameSync(temporary, path);
      }
      (replace ? sql.putMedia : sql.newMedia).run(
        owner, project, item.scope, item.key, item.hash, item.type, item.bytes.length, item.metadata
      );
    }
  }

  transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS local_migrations (origin TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (origin, id))');
    db.prepare('INSERT OR IGNORE INTO accounts VALUES (?, ?, ?, ?)').run(owner, ':local-workspace', '', Buffer.alloc(0));
    const oldProjects = db.prepare(`
      SELECT p.* FROM projects p LEFT JOIN local_migrations m ON m.origin = p.owner AND m.id = p.id
      WHERE p.owner != ? AND m.id IS NULL ORDER BY p.activity, p.owner, p.id
    `).all(owner);
    const migrated = db.prepare('INSERT INTO local_migrations VALUES (?, ?)');
    for (const project of oldProjects) {
      const id = sql.project.get(owner, project.id) ? randomUUID() : project.id;
      const metadata = { ...JSON.parse(project.metadata), id };
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?)')
        .run(owner, id, JSON.stringify(metadata), project.document, project.revision, project.activity);
      for (const item of sql.listMedia.all(project.owner, project.id)) {
        sql.newMedia.run(owner, id, item.scope, item.key, item.digest, item.type, item.size, item.metadata);
      }
      migrated.run(project.owner, project.id);
    }
  });

  const comfyLauncher = autoStartComfy ? createComfyAutoLauncher({ comfyDir, port: comfyPort, logFile: join(dataDirectory, 'comfy-auto.log') }) : null;
  const cloudGpu = cloudGpuManager || (autoStartCloud ? createCloudGpuManager({ logFile: join(dataDirectory, 'cloud-gpu.log') }) : null);
  let lastHeartbeatAt = 0;
  let shuttingDown = false;
  async function shutdownPlatform({ shutdownCloud = true, exitProcess = false } = {}) {
    if (shuttingDown) return { ok: true, shuttingDown: true };
    shuttingDown = true;
    const cloudResult = cloudGpu ? await cloudGpu.stop({ shutdownHost: shutdownCloud }).catch(err => ({ error: err.message })) : null;
    setTimeout(() => {
      server.close(() => { if (exitProcess) process.exit(0); });
      if (exitProcess) setTimeout(() => process.exit(0), 1500).unref();
    }, 120).unref();
    return { ok: true, shuttingDown: true, cloud: cloudResult };
  }
  let idleTimer = null;
  if (idleShutdownMs > 0) {
    idleTimer = setInterval(() => {
      if (shuttingDown || !lastHeartbeatAt) return;
      if (Date.now() - lastHeartbeatAt >= idleShutdownMs) {
        console.log('[物映] 所有网页已关闭超过空闲阈值，正在自动关闭云端与工作区…');
        void shutdownPlatform({ shutdownCloud: true, exitProcess: true });
      }
    }, Math.min(30_000, Math.max(2000, Math.floor(idleShutdownMs / 4))));
    idleTimer.unref?.();
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const port = server.address().port;
    const host = req.headers.host;
    if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
      return send(res, 403, { error: '物映工作台仅允许本机访问。' });
    }
    const origin = 'http://' + host;
    const { method } = req;
    try {
      const parsedUrl = new URL(req.url, origin);
      const path = parsedUrl.pathname;
      if (!path.startsWith('/api/')) {
        if (!servePage(req, res, path, dist)) send(res, 404, { error: '页面不存在。' });
        return;
      }
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (((method !== 'GET' && method !== 'HEAD') || req.headers.origin) && req.headers.origin !== origin)) {
        throw new WorkspaceError(403, '当前页面来源无法访问项目。');
      }
      if (method === 'GET' && path === '/api/workspace/health') {
        return send(res, 200, { workspace: 2, comfyProxy: true, ...(cloudGpu ? { cloudGpu: cloudGpu.status() } : {}) });
      }
      if (method === 'POST' && path === '/api/workspace/heartbeat') {
        lastHeartbeatAt = Date.now();
        return send(res, 200, { ok: true, lastHeartbeatAt, cloudGpu: cloudGpu ? cloudGpu.status() : null });
      }
      if (method === 'POST' && path === '/api/workspace/cloud/start') {
        if (!cloudGpu) return send(res, 404, { error: '未启用云端算力托管。' });
        cloudGpu.warmStart();
        return send(res, 200, { ok: true, cloudGpu: cloudGpu.status() });
      }
      if (method === 'POST' && path === '/api/workspace/cloud/stop') {
        if (!cloudGpu) return send(res, 404, { error: '未启用云端算力托管。' });
        const body = await readJson(req, 4096).catch(() => ({}));
        const result = await cloudGpu.stop({ shutdownHost: body?.shutdownHost !== false });
        return send(res, 200, { ok: true, result, cloudGpu: cloudGpu.status() });
      }
      if (method === 'POST' && path === '/api/workspace/shutdown') {
        const body = await readJson(req, 4096).catch(() => ({}));
        const result = await shutdownPlatform({
          shutdownCloud: body?.shutdownCloud !== false,
          exitProcess: require.main === module
        });
        return send(res, 200, result);
      }
      if (path.startsWith('/api/comfy-proxy/')) {
        await proxyComfyHttp(req, res, parsedUrl, host, comfyLauncher);
        return;
      }
      if (path === '/api/projects' && method === 'GET') {
        return send(res, 200, { projects: sql.list.all(owner).map(row => JSON.parse(row.metadata)) });
      }
      if (path === '/api/projects' && method === 'POST') {
        const data = await readJson(req, 4096);
        let canvas;
        if (Object.hasOwn(data, 'canvas')) {
          try { canvas = resolveCanvasSize(data.canvas); }
          catch (error) { throw new WorkspaceError(400, error.message); }
        }
        const now = Date.now();
        const taken = new Set(sql.list.all(owner).map(row => JSON.parse(row.metadata).name));
        const baseName = nameOf(data.name);
        let finalName = baseName;
        if (taken.has(finalName)) {
          let n = 2;
          while (taken.has(baseName + ' ' + n)) n++;
          finalName = baseName + ' ' + n;
        }
        const flowBrief = sanitizeFlowBrief(data.flowBrief);
        const project = {
          id: randomUUID(), name: finalName, createdAt: now, updatedAt: now, brief: {
            product: '', scenario: '', goal: '', constraints: '', referenceNotes: ''
          }, ...(flowBrief ? { flowBrief } : {}), ...(canvas ? { canvas } : {}),
          directions: [], adopted: [], notes: [], preferences: { enabled: false, text: '' },
          desk: 'brief', editorPanel: 'derive', activeDraftId: null, presentation: null
        };
        sql.newProject.run(owner, project.id, JSON.stringify(project), JSON.stringify(emptyDocument()), now);
        return send(res, 201, { project });
      }
      if (path === '/api/projects/import' && method === 'POST') {
        const data = await readJson(req, backupLimit);
        requireValue(data.format === format && Array.isArray(data.media), '请选择物映项目备份。');
        const project = validateProject(data.project);
        const document = validateDocument(data.document);
        const items = validateMedia(data.media);
        const created = transaction(() => {
          if (sql.project.get(owner, project.id)) return false;
          sql.newProject.run(owner, project.id, JSON.stringify(project), document, project.updatedAt);
          saveMedia(owner, project.id, items);
          return true;
        });
        return send(res, created ? 201 : 200, { created, project: created ? project :
          JSON.parse(sql.project.get(owner, project.id).metadata) });
      }
      const [, prefix, id, section, scope, encodedKey, ...extra] = path.slice(1).split('/');
      if (prefix !== 'projects' || !id || !idPattern.test(id) || extra.length) {
        throw new WorkspaceError(404, '接口不存在。');
      }
      const projectId = id.toLowerCase();
      const row = sql.project.get(owner, projectId);
      if (!row) throw new WorkspaceError(404, '找不到这个物映文件。');
      if (!section && method === 'DELETE') {
        transaction(() => {
          sql.dropProjectMedia.run(owner, projectId);
          sql.dropProject.run(owner, projectId);
        });
        const removedFiles = pruneMediaFiles();
        return send(res, 200, { removed: true, removedFiles });
      }
      if (!section && method === 'GET') return send(res, 200, { project: JSON.parse(row.metadata) });
      if (!section && method === 'PATCH') {
        const data = await readJson(req, 4096);
        const current = sql.project.get(owner, projectId);
        const project = { ...JSON.parse(current.metadata),
          updatedAt: Math.max(Date.now(), current.activity + 1) };
        if (Object.hasOwn(data, 'name')) project.name = nameOf(data.name);
        if (Object.hasOwn(data, 'flowBrief')) {
          const flowBrief = sanitizeFlowBrief(data.flowBrief);
          if (flowBrief) project.flowBrief = flowBrief;
          else delete project.flowBrief;
        }
        sql.rename.run(JSON.stringify(project), project.updatedAt, owner, projectId);
        return send(res, 200, { project });
      }
      if (section === 'document' && !scope && method === 'GET') {
        return send(res, 200, { document: JSON.parse(row.document), revision: row.revision, activity: row.activity });
      }
      if (section === 'document' && !scope && method === 'PUT') {
        const data = await readJson(req, backupLimit);
        requireValue(Number.isSafeInteger(data.revision) && data.revision > 0, '工作台版本无效。');
        const document = validateDocument(data.document);
        const items = validateMedia(data.media, true);
        const activity = Date.now();
        transaction(() => {
          const changed = sql.updateDocument.run(document, activity, owner, projectId, data.revision);
          if (!changed.changes) throw new WorkspaceError(409, '工作台已在另一页面修改，请刷新后重试。');
          if (items.some(item => sql.media.get(owner, projectId, item.scope, item.key))) {
            throw new WorkspaceError(409, '工作台素材编号已经使用。');
          }
          saveMedia(owner, projectId, items);
        });
        return send(res, 200, { revision: data.revision + 1, activity });
      }
      if (section === 'backup' && !scope && method === 'GET') {
        const records = sql.listMedia.all(owner, projectId);
        if (records.reduce((total, item) => total + Math.ceil(item.size / 3) * 4, 0) > backupLimit - 1024 * 1024) {
          throw new WorkspaceError(413, '项目素材超出单次备份上限。');
        }
        const media = records.map(item => ({
          scope: item.scope, key: item.key, type: item.type, metadata: item.metadata === null ? null : JSON.parse(item.metadata),
          data: readFileSync(mediaPath(item.digest)).toString('base64')
        }));
        const payload = JSON.stringify({ format, project: JSON.parse(row.metadata), document: JSON.parse(row.document), media });
        if (Buffer.byteLength(payload) > backupLimit) throw new WorkspaceError(413, '项目超出单次备份上限。');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="' + projectId + '.wuying.json"');
        return res.end(payload);
      }
      if (section === 'media' && encodedKey && ['workspace', 'project'].includes(scope)) {
        let key;
        try { key = decodeURIComponent(encodedKey).toLowerCase(); } catch { key = ''; }
        requireValue(validMediaKey(scope, key), '素材编号无效。');
        if (method === 'GET') {
          const item = sql.media.get(owner, projectId, scope, key);
          if (!item) throw new WorkspaceError(404, '找不到这份素材。');
          const stream = createReadStream(mediaPath(item.digest));
          stream.once('open', () => {
            res.writeHead(200, {
              'Content-Type': item.type, 'Content-Length': item.size, 'Content-Disposition': 'attachment',
              'Content-Security-Policy': "default-src 'none'; sandbox"
            });
            stream.pipe(res);
          });
          stream.on('error', () => res.headersSent ? res.destroy() : send(res, 500, { error: '素材文件不可读。' }));
          res.once('close', () => stream.destroy());
          return;
        }
        if (scope === 'project' && method === 'PUT') {
          const data = await readJson(req, backupLimit);
          const items = validateMedia([{ ...data, scope, key }]);
          transaction(() => saveMedia(owner, projectId, items, true));
          return send(res, 200, { saved: true });
        }
        if (scope === 'project' && method === 'DELETE') {
          sql.dropMedia.run(owner, projectId, scope, key);
          return send(res, 200, { removed: true });
        }
      }
      throw new WorkspaceError(404, '接口不存在。');
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof WorkspaceError) return send(res, error.status, { error: error.message });
      console.error('物映项目服务请求失败', error);
      return send(res, 500, { error: '无法读取或保存项目，请检查工作区服务和磁盘空间。' });
    }
  });
  server.on('upgrade', (req, socket, head) => {
    const port = server.address()?.port;
    const host = req.headers.host;
    if (!port || (host !== '127.0.0.1:' + port && host !== 'localhost:' + port)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const origin = 'http://' + host;
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && req.headers.origin !== origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let parsedUrl;
    try { parsedUrl = new URL(req.url, origin); } catch {
      socket.destroy();
      return;
    }
    if (parsedUrl.pathname !== '/api/comfy-proxy/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let target;
    try {
      target = parseComfyTarget(parsedUrl.searchParams.get('target') || '', host);
      if (!target.isLoopback || target.url.protocol !== 'http:') {
        throw new WorkspaceError(403, '仅允许代理本机 ComfyUI WebSocket 预览。');
      }
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const wsParams = new URLSearchParams();
    const clientId = parsedUrl.searchParams.get('clientId');
    if (clientId) wsParams.set('clientId', clientId);
    const upstreamUrl = new URL(target.base + '/ws' + (wsParams.toString() ? '?' + wsParams.toString() : ''));
    const headers = {
      host: upstreamUrl.host,
      connection: 'Upgrade',
      upgrade: 'websocket'
    };
    for (const key of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    let upgraded = false;
    const upstreamReq = http.request(upstreamUrl, { method: 'GET', headers });
    const abortBeforeUpgrade = () => {
      if (!upgraded) upstreamReq.destroy();
    };
    socket.on('error', abortBeforeUpgrade);
    socket.on('close', abortBeforeUpgrade);
    upstreamReq.setTimeout(15_000, () => {
      upstreamReq.destroy(Object.assign(new Error('ComfyUI WebSocket 连接超时'), { code: 'ETIMEDOUT' }));
    });
    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      upgraded = true;
      if (socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const responseLines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) responseLines.push(`${k}: ${item}`);
        } else if (v !== undefined) {
          responseLines.push(`${k}: ${v}`);
        }
      }
      socket.write(responseLines.join('\r\n') + '\r\n\r\n');
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      const tearDown = () => {
        if (!socket.destroyed) socket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };
      socket.on('error', tearDown);
      upstreamSocket.on('error', tearDown);
      socket.on('close', tearDown);
      upstreamSocket.on('close', tearDown);
    });
    upstreamReq.on('response', upstreamRes => {
      upgraded = true;
      if (!socket.destroyed) {
        socket.write(`HTTP/1.1 ${upstreamRes.statusCode || 502} Bad Gateway\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      }
      upstreamRes.resume();
    });
    upstreamReq.on('error', error => {
      upgraded = true;
      if (!socket.destroyed) {
        const line = error?.code === 'ETIMEDOUT' ? '504 Gateway Timeout' : '502 Bad Gateway';
        socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      }
    });
    upstreamReq.end();
  });
  server.once('close', () => { if (idleTimer) clearInterval(idleTimer); db.close(); });
  server.comfyLauncher = comfyLauncher;
  server.cloudGpu = cloudGpu;
  server.shutdownPlatform = shutdownPlatform;
  return server;
}

if (require.main === module) {
  const autoStartComfy = process.env.WUYING_NO_AUTO_COMFY !== '1';
  const autoStartCloud = process.env.WUYING_NO_AUTO_CLOUD !== '1';
  const idleMinutes = Number(process.env.WUYING_IDLE_SHUTDOWN_MIN || 10);
  const idleShutdownMs = Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60 * 1000 : 0;
  const server = createWorkspaceServer({ autoStartComfy, autoStartCloud, idleShutdownMs });
  server.on('error', error => { console.error('物映工作区启动失败 · ' + error.code); process.exitCode = 1; });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { void server.shutdownPlatform({ shutdownCloud: true, exitProcess: true }); });
  }
  server.listen(8881, '127.0.0.1', () => {
    console.log('物映工作区  http://127.0.0.1:8881/files.html');
    if (server.comfyLauncher) server.comfyLauncher.warmStart();
    if (server.cloudGpu?.isConfigured()) {
      console.log('正在后台连接云端 ComfyUI（wuying-gpu -> http://127.0.0.1:8190）…');
      server.cloudGpu.warmStart();
    }
  });
}
module.exports = { createWorkspaceServer };

