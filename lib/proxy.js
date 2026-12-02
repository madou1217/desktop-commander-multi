'use strict';

// 代理集成：
//   - remote 子进程：HTTP_PROXY/HTTPS_PROXY/ALL_PROXY + NO_PROXY，并打开
//     Node 22 的 NODE_USE_ENV_PROXY，使 fetch/Supabase 也走代理。
//   - 登录浏览器：macOS 上临时把系统 HTTP/HTTPS 代理指向同一入口，由
//     proxy-watch.mjs 在授权完成、进程退出或超时后恢复原设置。

const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  ensureDir,
  pathExists,
  readJSON,
  runCommand,
  sleep,
  writeJSONAtomic
} = require('./util');

const WATCHER = path.join(__dirname, '..', 'proxy-watch.mjs');
const DEFAULT_REMOTE_SERVER_URL = 'https://mcp.desktopcommander.app';
const PROXY_PROBE_TIMEOUT_MS = 4000;

function proxyEnv(config = {}) {
  const raw = String(config.proxyUrl || '').trim();
  if (!raw) return {};
  const bypass = String(config.proxyBypass || '127.0.0.1,localhost,::1').trim();
  const env = {
    NO_PROXY: bypass,
    no_proxy: bypass,
    NODE_USE_ENV_PROXY: '1'
  };
  if (/^socks/i.test(raw)) {
    env.ALL_PROXY = raw;
  } else {
    env.HTTP_PROXY = raw;
    env.HTTPS_PROXY = raw;
    env.ALL_PROXY = raw;
    env.npm_config_proxy = raw;
    env.npm_config_https_proxy = raw;
  }
  return env;
}

// 代理入口可能已经失效（上游租约断开时 CONNECT 直接返回 403）。失效时继续
// 注入代理变量会让 remote 与 logout 都只报 "fetch failed"，因此先做一次
// CONNECT 探测；探测失败且允许回退时改用直连，并把原因写进警告。
function probeProxy(rawProxy, rawTarget = DEFAULT_REMOTE_SERVER_URL, timeoutMs = PROXY_PROBE_TIMEOUT_MS) {
  let proxy;
  let target;
  try {
    proxy = new URL(String(rawProxy || '').trim());
  } catch {
    return Promise.resolve({ ok: false, reason: 'invalid_proxy_url' });
  }
  if (proxy.protocol !== 'http:') {
    return Promise.resolve({ ok: false, reason: `unsupported_scheme:${proxy.protocol.replace(':', '')}` });
  }
  try {
    target = new URL(String(rawTarget || DEFAULT_REMOTE_SERVER_URL).trim());
  } catch {
    return Promise.resolve({ ok: false, reason: 'invalid_target_url' });
  }
  const port = Number(proxy.port || 80);
  const host = proxy.hostname;
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const auth = proxy.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`
    : '';
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok ? { ok: true } : { ok: false, reason });
    };
    socket.setTimeout(Math.max(1000, Number(timeoutMs) || PROXY_PROBE_TIMEOUT_MS));
    socket.on('timeout', () => finish(false, 'timeout'));
    socket.on('error', (error) => finish(false, error.code || error.message));
    socket.on('connect', () => {
      socket.write(
        `CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${target.hostname}:${targetPort}\r\n` +
        auth +
        'Proxy-Connection: keep-alive\r\n\r\n'
      );
    });
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n');
      if (end < 0) return;
      const match = buffer.slice(0, end).match(/^HTTP\/1\.[01]\s+(\d{3})/);
      if (!match) {
        finish(false, 'invalid_proxy_response');
        return;
      }
      const status = Number(match[1]);
      finish(status >= 200 && status < 300, `http_${status}`);
    });
  });
}

// resolveConnectionEnv 决定本次进程要用的代理环境变量。
//   - 未配置 proxyUrl：直连，无警告。
//   - 代理可用：返回 proxyEnv。
//   - 代理不可用：默认回退直连并给出警告；proxyFallback=false 时继续按配置使用。
async function resolveConnectionEnv(config = {}, targetUrl = '') {
  const raw = String(config.proxyUrl || '').trim();
  if (!raw) return { env: {}, warning: '', bypassed: false };
  const target = String(targetUrl || '').trim() || DEFAULT_REMOTE_SERVER_URL;
  const probe = await probeProxy(raw, target, Number(config.proxyProbeTimeoutMs) || PROXY_PROBE_TIMEOUT_MS);
  if (probe.ok) return { env: proxyEnv(config), warning: '', bypassed: false };
  if (config.proxyFallback === false) {
    return {
      env: proxyEnv(config),
      warning: `代理 ${raw} 不可用（${probe.reason}）；按配置继续使用`,
      bypassed: false
    };
  }
  return {
    env: {},
    warning: `代理 ${raw} 不可用（${probe.reason}），本次直连`,
    bypassed: true
  };
}

function parseProxyURL(value) {
  try {
    const url = new URL(String(value || '').trim());
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (url.protocol !== 'http:' || !url.hostname || !port) return null;
    // networksetup 的系统网页代理只支持 HTTP，带凭据也不写进系统设置。
    if (url.username || url.password) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

function parseNetworkSetupProxy(text) {
  const result = { enabled: false, server: '', port: 0 };
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(Enabled|Server|Port):\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'enabled') result.enabled = /^yes$/i.test(value);
    if (key === 'server') result.server = value;
    if (key === 'port') result.port = Number(value) || 0;
  }
  return result;
}

async function captureSystemProxy(service) {
  const [http, https, bypass] = await Promise.all([
    runCommand(['networksetup', '-getwebproxy', service], { timeoutMs: 10000 }),
    runCommand(['networksetup', '-getsecurewebproxy', service], { timeoutMs: 10000 }),
    runCommand(['networksetup', '-getproxybypassdomains', service], { timeoutMs: 10000 })
  ]);
  const bypassDomains = bypass.ok
    ? bypass.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^there aren't/i.test(line))
    : [];
  return {
    service,
    capturedAt: new Date().toISOString(),
    http: parseNetworkSetupProxy(http.stdout),
    https: parseNetworkSetupProxy(https.stdout),
    bypass: bypassDomains
  };
}

async function setProxyState(service, scheme, target) {
  const prefix = scheme === 'https' ? '-setsecurewebproxy' : '-setwebproxy';
  const state = scheme === 'https' ? '-setsecurewebproxystate' : '-setwebproxystate';
  const result = target
    ? await runCommand(['networksetup', prefix, service, target.host, String(target.port)], { timeoutMs: 10000 })
    : await runCommand(['networksetup', state, service, 'off'], { timeoutMs: 10000 });
  if (!result.ok) throw new Error((result.stderr || result.stdout || 'networksetup failed').trim());
}

async function restoreSnapshot(snapshotPath) {
  const snapshot = await readJSON(snapshotPath);
  if (!snapshot) return { restored: false, reason: 'snapshot_missing' };
  const service = snapshot.service;
  if (!service) return { restored: false, reason: 'service_missing' };
  await setProxyState(service, 'http', snapshot.http && snapshot.http.enabled ? snapshot.http : null);
  await setProxyState(service, 'https', snapshot.https && snapshot.https.enabled ? snapshot.https : null);
  const bypass = Array.isArray(snapshot.bypass) && snapshot.bypass.length
    ? snapshot.bypass
    : ['Empty'];
  await runCommand(['networksetup', '-setproxybypassdomains', service, ...bypass], { timeoutMs: 10000 });
  await fsp.rm(snapshotPath, { force: true }).catch(() => {});
  return { restored: true, service };
}

// applyLoginSystemProxy 只在登录过程中临时接管系统代理。已有其它系统代理时
// 默认不抢占；同一个入口已启用时视为已就绪，不重复写快照。
async function applyLoginSystemProxy(config, stateRoot) {
  if (process.platform !== 'darwin') {
    return { applied: false, supported: false, warning: '系统代理自动切换仅支持 macOS；当前只给 remote 子进程注入代理环境变量' };
  }
  const target = parseProxyURL(config.proxyUrl);
  if (!target) {
    return { applied: false, supported: true, warning: 'proxyUrl 不是可用的 HTTP 代理（系统代理不支持 SOCKS 或带凭据的 URL）' };
  }
  const service = String(config.systemProxyService || 'Wi-Fi').trim() || 'Wi-Fi';
  const snapshotPath = path.join(stateRoot, 'system-proxy-snapshot.json');
  const existing = await readJSON(snapshotPath);
  if (existing) {
    return { applied: false, supported: true, reason: 'login_proxy_active', snapshotPath, service };
  }
  const snapshot = await captureSystemProxy(service);
  if (!config.systemProxyForce &&
    (snapshot.http.enabled || snapshot.https.enabled) &&
    !(snapshot.http.enabled && snapshot.http.server === target.host && snapshot.http.port === target.port)) {
    return { applied: false, supported: true, reason: 'system_proxy_in_use', snapshotPath: '', service, warning: '系统代理已被其它程序启用；未抢占（可设 systemProxyForce=true）' };
  }
  if (snapshot.http.enabled && snapshot.http.server === target.host && snapshot.http.port === target.port) {
    return { applied: false, supported: true, reason: 'already_applied', snapshotPath: '', service };
  }
  await ensureDir(stateRoot, 0o700);
  await writeJSONAtomic(snapshotPath, { ...snapshot, target, appliedAt: new Date().toISOString() });
  try {
    await setProxyState(service, 'http', target);
    await setProxyState(service, 'https', target);
    const bypass = String(config.proxyBypass || '127.0.0.1,localhost,::1').split(',').map((item) => item.trim()).filter(Boolean);
    await runCommand(['networksetup', '-setproxybypassdomains', service, ...(bypass.length ? bypass : ['Empty'])], { timeoutMs: 10000 });
    const check = await captureSystemProxy(service);
    if (!check.http.enabled || check.http.server !== target.host || check.http.port !== target.port) {
      throw new Error('系统代理写入后校验不通过');
    }
    return { applied: true, supported: true, snapshotPath, service, target };
  } catch (error) {
    await restoreSnapshot(snapshotPath).catch(() => {});
    return { applied: false, supported: true, reason: 'apply_failed', warning: error.message, service };
  }
}

async function spawnLoginProxyWatcher(options) {
  const configPath = path.join(path.dirname(options.snapshotPath), 'login-proxy-watch.json');
  await writeJSONAtomic(configPath, {
    snapshotPath: options.snapshotPath,
    deviceFile: options.deviceFile,
    supervisorPidFile: options.supervisorPidFile,
    timeoutMs: Number(options.timeoutMs) || 900000,
    logFile: options.logFile
  });
  const child = spawn(process.execPath, [WATCHER, '--config', configPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
  return configPath;
}

async function waitForSystemProxyState(service, target, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await captureSystemProxy(service);
    if (snapshot.http.enabled && snapshot.http.server === target.host && snapshot.http.port === target.port) return true;
    await sleep(300);
  }
  return false;
}

module.exports = {
  DEFAULT_REMOTE_SERVER_URL,
  applyLoginSystemProxy,
  captureSystemProxy,
  parseProxyURL,
  probeProxy,
  proxyEnv,
  resolveConnectionEnv,
  restoreSnapshot,
  spawnLoginProxyWatcher,
  waitForSystemProxyState
};