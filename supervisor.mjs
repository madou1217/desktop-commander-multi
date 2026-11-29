// Desktop Commander remote 的常驻监督进程。
//
// 插件宿主可能被代次切换/重启回收，但监督进程是 detached 的：它持有 remote
// 子进程，按需重启，并把状态写入 status.json。插件侧只读写这些小文件。
//
// 用法：node supervisor.mjs --account <id> --config <json>
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : '';
}

const accountId = flag('--account');
const configPath = flag('--config');
if (!accountId || !configPath) {
  process.stderr.write('supervisor: --account and --config are required\n');
  process.exit(2);
}

const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const logFile = config.logFile;
const statusFile = config.statusFile;
const pidFile = config.pidFile;
const maxRestarts = Number.isInteger(config.maxRestarts) ? config.maxRestarts : 20;
const nodePath = config.nodePath || process.execPath;
const entry = config.entry;

let child = null;
let stopping = false;
let restarts = 0;
let restartedAt = '';
let lastExit = null;
let startedAt = new Date().toISOString();
let logFd = null;

function writeAtomic(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function writeStatus(patch) {
  const current = {
    accountId,
    supervisorPid: process.pid,
    childPid: child && child.pid ? child.pid : 0,
    state: 'starting',
    startedAt,
    restartedAt,
    restarts,
    lastExit,
    updatedAt: new Date().toISOString()
  };
  try {
    const previous = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    Object.assign(current, previous);
  } catch {
    // 首次启动没有旧状态。
  }
  Object.assign(current, patch, {
    accountId,
    supervisorPid: process.pid,
    childPid: child && child.pid ? child.pid : 0,
    updatedAt: new Date().toISOString()
  });
  writeAtomic(statusFile, current);
}

function writePidFile() {
  writeAtomic(pidFile, {
    accountId,
    supervisorPid: process.pid,
    childPid: child && child.pid ? child.pid : 0,
    startedAt,
    home: config.home
  });
}

function log(line) {
  const stamped = `[supervisor] ${new Date().toISOString()} ${line}\n`;
  if (logFd !== null) {
    try { fs.writeSync(logFd, stamped); } catch { /* 日志不可写不影响运行 */ }
  }
}

function rotateLog() {
  try {
    const info = fs.statSync(logFile);
    if (info.size > 8 * 1024 * 1024) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
  } catch {
    // 没有旧日志。
  }
}

function openLog() {
  rotateLog();
  logFd = fs.openSync(logFile, 'a', 0o600);
}

function childEnv() {
  const env = {
    ...process.env,
    ...(config.env || {}),
    HOME: config.home,
    AIH_DC_ACCOUNT: accountId,
    AIH_DC_ACCOUNT_HOME: config.home
  };
  if (config.serverUrl) env.MCP_SERVER_URL = config.serverUrl;
  return env;
}

function startChild() {
  const started = new Date().toISOString();
  if (restarts > 0) restartedAt = started;
  writeStatus({ state: restarts > 0 ? 'restarting' : 'starting' });
  log(`child started (${restarts === 0 ? 'initial' : `restart ${restarts}`}) at ${started}`);
  child = spawn(nodePath, [entry, 'remote'], {
    cwd: path.dirname(entry),
    env: childEnv(),
    stdio: ['ignore', logFd, logFd],
    detached: false,
    windowsHide: true
  });
  writePidFile();
  writeStatus({ state: 'running', childPid: child.pid });
  child.on('error', (error) => {
    log(`child spawn error: ${error.message}`);
  });
  child.on('close', (code, signal) => {
    lastExit = {
      code: code === null ? -1 : code,
      signal: signal || '',
      at: new Date().toISOString()
    };
    log(`child exited code=${lastExit.code} signal=${lastExit.signal || '-'}`);
    child = null;
    if (stopping) {
      writeStatus({ state: 'stopped', lastExit });
      cleanupAndExit(0);
      return;
    }
    if (lastExit.code === 0) {
      writeStatus({ state: 'stopped', lastExit });
      cleanupAndExit(0);
      return;
    }
    if (maxRestarts > 0 && restarts >= maxRestarts) {
      writeStatus({ state: 'failed', lastExit });
      log(`max restarts (${maxRestarts}) reached; giving up`);
      cleanupAndExit(1);
      return;
    }
    restarts += 1;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(restarts - 1, 5));
    writeStatus({ state: 'restarting', lastExit });
    log(`restarting in ${delay}ms`);
    setTimeout(() => {
      if (!stopping) startChild();
    }, delay).unref();
  });
}

let cleanedUp = false;
function cleanupAndExit(code) {
  if (cleanedUp) return;
  cleanedUp = true;
  try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  if (logFd !== null) {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    logFd = null;
  }
  process.exit(code);
}

function stopChild() {
  if (stopping) return;
  stopping = true;
  writeStatus({ state: 'stopping' });
  log('stopping child');
  if (!child || !child.pid) {
    writeStatus({ state: 'stopped' });
    cleanupAndExit(0);
    return;
  }
  try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
  const force = setTimeout(() => {
    if (child && child.pid) {
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }, 5000);
  force.unref();
  // child close 处理器会完成收尾。
  setTimeout(() => {
    if (child && child.pid) {
      log('child did not exit in time; forcing shutdown');
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    writeStatus({ state: 'stopped' });
    cleanupAndExit(0);
  }, 8000).unref();
}

process.on('SIGTERM', stopChild);
process.on('SIGINT', stopChild);
process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error && error.stack ? error.stack : error}`);
  writeStatus({ state: 'failed', lastExit: { code: -1, signal: 'uncaught', at: new Date().toISOString(), error: String(error && error.message || error) } });
  cleanupAndExit(1);
});
process.on('unhandledRejection', (error) => {
  log(`unhandled rejection: ${error && error.stack ? error.stack : error}`);
});

startedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(statusFile), { recursive: true, mode: 0o700 });
openLog();
writeStatus({ state: 'starting' });
startChild();