// 云端 ComfyUI + SSH 隧道（127.0.0.1:8190）生命周期管理器：
// 平台启动时自动检测 ~/.ssh/config 里的 wuying-gpu，拉起远端 ComfyUI 并建立 8190 转发；
// 平台关闭（关闭物映.cmd / 后台关机接口 / 全部网页关闭空闲超时）时自动断隧道、停远端 ComfyUI 并按配置关机止损。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

function hasSshAlias(alias = 'wuying-gpu', configPath = path.join(os.homedir(), '.ssh', 'config')) {
  try {
    if (!fs.existsSync(configPath)) return false;
    const text = fs.readFileSync(configPath, 'utf8');
    const re = new RegExp('^\\s*Host\\s+.*\\b' + alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'im');
    return re.test(text);
  } catch {
    return false;
  }
}

function probeLocalPort(port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/system_stats', timeout: timeoutMs }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function runSshCommand(alias, remoteCmd, { timeoutMs = 12_000, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ConnectTimeout=8',
      alias,
      remoteCmd
    ];
    let stdout = '', stderr = '', settled = false;
    const child = spawnFn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('SSH 命令超时（' + Math.round(timeoutMs / 1000) + 's）'));
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      else reject(new Error((stderr || stdout || ('SSH 退出码 ' + code)).trim()));
    });
  });
}

function createCloudGpuManager({
  alias = process.env.WUYING_CLOUD_SSH_ALIAS || 'wuying-gpu',
  localPort = Number(process.env.WUYING_CLOUD_PORT || 8190),
  remotePort = Number(process.env.WUYING_CLOUD_REMOTE_PORT || 6006),
  startScript = process.env.WUYING_CLOUD_START_CMD || 'bash /root/start-comfyui.sh',
  stopScript = process.env.WUYING_CLOUD_STOP_CMD || 'bash /root/stop-comfyui.sh',
  shutdownHostOnStop = process.env.WUYING_CLOUD_SHUTDOWN_HOST !== '0',
  logFile,
  sshConfigPath,
  spawnFn = spawn,
  probeFn = probeLocalPort,
  runSshFn = runSshCommand
} = {}) {
  let state = 'idle'; // idle | unconfigured | starting | ready | offline | stopping | stopped
  let lastError = '';
  let lastReadyAt = 0;
  let tunnel = null;
  let reconnectTimer = null;
  let stopping = false;
  let startPromise = null;

  function log(msg) {
    const line = '[' + new Date().toISOString() + '] ' + msg + '\n';
    if (logFile) {
      try { fs.appendFileSync(logFile, line, 'utf8'); } catch {}
    }
  }

  function isConfigured() {
    return hasSshAlias(alias, sshConfigPath);
  }

  function spawnTunnel() {
    if (tunnel || stopping) return;
    const args = [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      alias
    ];
    log('启动 SSH 隧道 -> ' + alias + ' (127.0.0.1:' + localPort + ' -> 127.0.0.1:' + remotePort + ')');
    const child = spawnFn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    tunnel = child;
    let errBuf = '';
    child.stderr?.on('data', chunk => { errBuf += String(chunk); });
    child.on('error', err => {
      if (tunnel === child) tunnel = null;
      lastError = err?.message || String(err);
      if (!stopping) state = 'offline';
      log('SSH 隧道启动异常：' + lastError);
    });
    child.on('close', code => {
      if (tunnel === child) tunnel = null;
      if (stopping) return;
      state = 'offline';
      lastError = errBuf.trim() || ('SSH 隧道已断开（code ' + code + '）');
      log(lastError);
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!stopping && isConfigured()) void start();
        }, 15_000);
        reconnectTimer.unref?.();
      }
    });
  }

  async function waitUntilReady(timeoutMs = 45_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !stopping) {
      if (await probeFn(localPort, 1500)) {
        state = 'ready';
        lastError = '';
        lastReadyAt = Date.now();
        log('云端 ComfyUI 已就绪：http://127.0.0.1:' + localPort);
        return true;
      }
      await new Promise(r => setTimeout(r, 1200));
    }
    return false;
  }

  async function start() {
    if (stopping) return false;
    if (startPromise) return startPromise;
    if (!isConfigured()) {
      state = 'unconfigured';
      lastError = '未在 ~/.ssh/config 中配置 ' + alias;
      return false;
    }
    startPromise = (async () => {
      state = 'starting';
      lastError = '';
      try {
        if (await probeFn(localPort, 1200)) {
          state = 'ready';
          lastReadyAt = Date.now();
          return true;
        }
        await runSshFn(alias, startScript, { timeoutMs: 15_000, spawnFn });
        spawnTunnel();
        const ok = await waitUntilReady(45_000);
        if (!ok && !stopping) {
          state = 'offline';
          lastError = '云端 ComfyUI 启动超时（端口 ' + localPort + ' 未就绪）';
        }
        return ok;
      } catch (error) {
        state = 'offline';
        lastError = error?.message || String(error);
        log('连接云端失败：' + lastError);
        return false;
      } finally {
        startPromise = null;
      }
    })();
    return startPromise;
  }

  function warmStart() {
    void start().catch(() => {});
  }

  async function stop({ shutdownHost = shutdownHostOnStop } = {}) {
    stopping = true;
    state = 'stopping';
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (tunnel) {
      try { tunnel.kill(); } catch {}
      tunnel = null;
    }
    let remoteResult = 'skipped';
    if (isConfigured()) {
      const cmd = shutdownHost
        ? `${stopScript}; nohup sh -c 'sleep 2; shutdown -h now || poweroff -f' >/dev/null 2>&1 & echo CLOUD_SHUTDOWN_SCHEDULED`
        : stopScript;
      try {
        const res = await runSshFn(alias, cmd, { timeoutMs: 8000, spawnFn });
        remoteResult = res.stdout || 'ok';
        log('云端关闭指令已下发（shutdownHost=' + shutdownHost + '）：' + remoteResult);
      } catch (error) {
        remoteResult = 'error:' + (error?.message || String(error));
        log('云端关闭指令执行异常（可能云端已关机）：' + remoteResult);
      }
    }
    state = 'stopped';
    return { stopped: true, shutdownHost: !!shutdownHost, remoteResult };
  }

  function status() {
    return {
      configured: isConfigured(),
      alias,
      endpoint: 'http://127.0.0.1:' + localPort,
      localPort,
      remotePort,
      state,
      ready: state === 'ready',
      tunnelActive: !!tunnel,
      shutdownHostOnStop: !!shutdownHostOnStop,
      lastReadyAt,
      lastError
    };
  }

  return { start, warmStart, stop, status, isConfigured };
}

module.exports = { createCloudGpuManager, hasSshAlias, probeLocalPort };
