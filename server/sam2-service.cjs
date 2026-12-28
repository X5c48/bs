'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const WORKER_SCRIPT = path.join(__dirname, 'sam2-worker.py');
const IDLE_TIMEOUT_MS = 60 * 1000;

const DEFAULT_COMFY_DIR = 'D:\\Comfy-Desktop\\ComfyUI-Installs\\毕设\\ComfyUI';

function findPython() {
  if (process.env.WUYING_SAM2_PYTHON && fs.existsSync(process.env.WUYING_SAM2_PYTHON)) {
    return process.env.WUYING_SAM2_PYTHON;
  }
  const comfyDir = process.env.WUYING_COMFY_DIR || DEFAULT_COMFY_DIR;
  const pinned = path.join(comfyDir, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(pinned)) return pinned;
  return null;
}

function createSam2Service() {
  let proc = null;
  let seq = 0;
  let buf = '';
  let idleTimer = null;
  const pending = new Map();
  const pythonPath = findPython();

  function resetIdle() {
    clearTimeout(idleTimer);
    if (!proc) return;
    idleTimer = setTimeout(() => stop(), IDLE_TIMEOUT_MS);
  }

  function rejectAll(reason) {
    for (const [, job] of pending) {
      clearTimeout(job.timer);
      job.reject(new Error(reason));
    }
    pending.clear();
  }

  function stop() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (proc) {
      try { proc.kill(); } catch {}
      proc = null;
    }
    buf = '';
    rejectAll('SAM 2.1 分割服务已停止。');
  }

  function ensureWorker() {
    if (proc && !proc.killed) return proc;
    if (!pythonPath) throw new Error('未找到包含 PyTorch/Transformers 的本机 Python 环境。');
    if (!fs.existsSync(WORKER_SCRIPT)) throw new Error('缺少 sam2-worker.py。');
    const child = spawn(pythonPath, [WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    buf = '';
    child.stdin.on('error', () => {});
    child.on('error', err => {
      if (proc === child) proc = null;
      rejectAll('SAM 2.1 启动失败：' + (err?.message || err));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const job = pending.get(msg.id);
          if (job) {
            pending.delete(msg.id);
            clearTimeout(job.timer);
            if (msg.ok) job.resolve(msg.data);
            else job.reject(new Error(msg.error || 'SAM 2.1 执行失败'));
          }
        } catch {}
      }
      resetIdle();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {});
    child.on('exit', () => {
      if (proc === child) proc = null;
      rejectAll('SAM 2.1 分割进程已退出。');
    });
    proc = child;
    resetIdle();
    return child;
  }

  function call(payload, timeoutMs = 90000) {
    const child = ensureWorker();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('SAM 2.1 分割超时。'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  return {
    available: () => Boolean(pythonPath && fs.existsSync(WORKER_SCRIPT)),
    status: async () => {
      if (!pythonPath) return { available: false, reason: 'python_not_found' };
      return { available: true, running: Boolean(proc && !proc.killed), model: process.env.WUYING_SAM2_MODEL || 'facebook/sam2.1-hiera-small' };
    },
    auto: (opts) => call({ action: 'auto', ...opts }, 120000),
    point: (opts) => call({ action: 'point', ...opts }, 60000),
    stop
  };
}

module.exports = { createSam2Service, findPython };
