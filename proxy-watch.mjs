// 登录授权代理的恢复监督器。
//
// 插件在 login 时临时把系统代理指向配置的入口；本进程在以下任一条件出现时
// 恢复原设置并退出：
//   - 账号 device.json 写入 refresh_token（授权成功）
//   - remote 监督进程消失（登录失败/被取消）
//   - 超过 loginProxyTimeoutMs（默认 15 分钟）
//   - 收到 SIGTERM/SIGINT
//
// 用法：node proxy-watch.mjs --config <json>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const idx = args.indexOf('--config');
const configPath = idx >= 0 ? args[idx + 1] : '';
if (!configPath) process.exit(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const snapshotPath = config.snapshotPath;
const deviceFile = config.deviceFile;
const supervisorPidFile = config.supervisorPidFile;
const timeoutMs = Number(config.timeoutMs) || 900000;
const logFile = config.logFile || path.join(path.dirname(configPath), 'login-proxy-watch.log');

function log(line) {
  try {
    fs.appendFileSync(logFile, `[proxy-watch] ${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // 日志失败不影响恢复。
  }
}

function run(args) {
  try {
    execFileSync('networksetup', args, { timeout: 10000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function setProxyState(service, scheme, state) {
  const set = scheme === 'https' ? '-setsecurewebproxy' : '-setwebproxy';
  const toggle = scheme === 'https' ? '-setsecurewebproxystate' : '-setwebproxystate';
  if (state && state.enabled && state.server && Number(state.port) > 0) {
    run([set, service, state.server, String(state.port)]);
  } else {
    run([toggle, service, 'off']);
  }
}

let restored = false;
function restore(reason) {
  if (restored) return;
  restored = true;
  let snapshot = null;
  try {
    snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  } catch {
    log(`snapshot missing (${reason})`);
    process.exit(0);
  }
  const service = snapshot.service;
  if (!service) {
    log(`snapshot has no service (${reason})`);
    process.exit(0);
  }
  setProxyState(service, 'http', snapshot.http);
  setProxyState(service, 'https', snapshot.https);
  const bypass = Array.isArray(snapshot.bypass) && snapshot.bypass.length ? snapshot.bypass : ['Empty'];
  run(['-setproxybypassdomains', service, ...bypass]);
  try { fs.rmSync(snapshotPath, { force: true }); } catch { /* ignore */ }
  log(`restored system proxy (${reason})`);
  process.exit(0);
}

process.on('SIGTERM', () => restore('sigterm'));
process.on('SIGINT', () => restore('sigint'));
process.on('uncaughtException', (error) => restore(`error:${error.message}`));

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function readSupervisorPid() {
  try {
    const record = JSON.parse(fs.readFileSync(supervisorPidFile, 'utf8'));
    return Number(record.supervisorPid || 0);
  } catch {
    return 0;
  }
}

const deadline = Date.now() + timeoutMs;
function tick() {
  try {
    const text = fs.readFileSync(deviceFile, 'utf8');
    if (text.includes('refresh_token')) return restore('authorized');
  } catch {
    // 尚未写入 device.json。
  }
  const pid = readSupervisorPid();
  if (!pid || !processAlive(pid)) return restore('supervisor_gone');
  if (Date.now() >= deadline) return restore('timeout');
  setTimeout(tick, 2000);
}

log(`watching login authorization (timeout ${timeoutMs}ms)`);
tick();