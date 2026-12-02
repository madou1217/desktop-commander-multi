'use strict';

// 通用文件/进程工具。刻意不依赖任何第三方包：插件运行在 AIH 宿主自带的
// Node 里，安装体验不应再要求 npm install。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MAX_CAPTURE_BYTES = 256 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function ensureDir(dir, mode = 0o700) {
  await fsp.mkdir(dir, { recursive: true, mode });
}

async function readJSON(file) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJSONAtomic(file, value, mode = 0o600) {
  const dir = path.dirname(file);
  await ensureDir(dir);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  await fsp.rename(temp, file);
}

async function pathExists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

// 账号 HOME 里可能包含 Go module cache 这类只读目录（0555）。fsp.rm 在删除
// 其中的文件时会因为父目录不可写而 EACCES，所以失败后把整棵树的目录权限
// 恢复正常再删一次。绝不跟随符号链接：共享目录是指向宿主 HOME 的链接，
// chmod 穿透过去会改掉宿主权限。
async function makeTreeRemovable(target) {
  const info = await fsp.lstat(target).catch(() => null);
  if (!info || info.isSymbolicLink()) return;
  try {
    await fsp.chmod(target, info.isDirectory() ? 0o700 : 0o600);
  } catch {
    // 权限修改失败时仍尝试删除，最终错误会带出真实原因。
  }
  if (!info.isDirectory()) return;
  const entries = await fsp.readdir(target).catch(() => []);
  for (const name of entries) {
    await makeTreeRemovable(path.join(target, name));
  }
}

async function removePath(target) {
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
      await makeTreeRemovable(target);
      await fsp.rm(target, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

// 复制目录时保留权限位（device.json 0600、.mqtt 0700 是身份边界的一部分）。
async function copyDirectory(source, target) {
  await ensureDir(path.dirname(target), 0o700);
  await fsp.cp(source, target, {
    recursive: true,
    force: true,
    preserveTimestamps: true,
    verbatimSymlinks: true
  });
}

// 日志行里不应出现 token；即便上游打印了，也在这里统一抹掉再返回给管理面。
function redact(text) {
  if (typeof text !== 'string' || text === '') return '';
  return text
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '<jwt>')
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',}]+/gi, '$1<redacted>')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1<redacted>')
    .replace(/((?:access|refresh|id)_token\s*["'=:]\s*)[^\s"',}]+/gi, '$1<redacted>')
    .replace(/((?:password|secret|api[_-]?key)\s*["'=:]\s*)[^\s"',}]+/gi, '$1<redacted>');
}

async function tailFile(file, maxBytes = 64 * 1024) {
  try {
    const info = await fsp.stat(file);
    const start = Math.max(0, info.size - maxBytes);
    const handle = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.alloc(info.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

// 运行一个短命令并收集输出。stdout/stderr 各自封顶，避免某个进程刷爆插件内存。
function runCommand(argv, options = {}) {
  const {
    env = process.env,
    cwd = undefined,
    timeoutMs = 10 * 60 * 1000,
    input = undefined,
    onOutput = undefined,
    shell = false
  } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: false
      });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(error && error.message), timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const collect = (current, chunk) => {
      if (current.length >= MAX_CAPTURE_BYTES) return current;
      const next = current + chunk.toString('utf8');
      return next.length > MAX_CAPTURE_BYTES ? next.slice(0, MAX_CAPTURE_BYTES) : next;
    };
    child.stdout.on('data', (chunk) => {
      stdout = collect(stdout, chunk);
      if (onOutput) onOutput('stdout', chunk.toString('utf8'));
    });
    child.stderr.on('data', (chunk) => {
      stderr = collect(stderr, chunk);
      if (onOutput) onOutput('stderr', chunk.toString('utf8'));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, 'SIGTERM');
      setTimeout(() => killProcessTree(child.pid, 'SIGKILL'), 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code === null ? -1 : code, signal, stdout, stderr, timedOut });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// 对 POSIX 用进程组，Windows 用 taskkill /T，确保 remote 与它拉起的本地 MCP
// 子进程一起退出，不留下孤儿。
function killProcessTree(pid, signal = 'SIGTERM') {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return;
  if (process.platform === 'win32') {
    const args = ['/PID', String(numeric), '/T'];
    if (signal === 'SIGKILL') args.push('/F');
    const child = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    return;
  }
  try {
    process.kill(-numeric, signal);
    return;
  } catch {
    // 不是进程组或已经退出；再按单进程试一次。
  }
  try {
    process.kill(numeric, signal);
  } catch {
    // 已退出。
  }
}

function processAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

async function processCommandLine(pid) {
  if (process.platform === 'win32') {
    const result = await runCommand([
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`
    ], { timeoutMs: 5000 });
    return result.ok ? result.stdout.trim() : '';
  }
  const result = await runCommand(['ps', '-p', String(Number(pid)), '-o', 'command='], { timeoutMs: 5000 });
  return result.ok ? result.stdout.trim() : '';
}

// 验证 PID 确实是我们的 supervisor，而不是被复用的无关进程。
async function looksLikeSupervisor(pid, accountId) {
  if (!processAlive(pid)) return false;
  const line = await processCommandLine(pid);
  if (!line || !line.includes('supervisor.mjs')) return false;
  if (accountId && !line.includes(`--account ${accountId}`)) return false;
  return true;
}

function randomId(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

function expandHome(value, home = os.homedir()) {
  const text = String(value || '');
  if (text === '~') return home;
  if (text.startsWith('~/')) return path.join(home, text.slice(2));
  return text;
}

module.exports = {
  copyDirectory,
  ensureDir,
  expandHome,
  isObject,
  killProcessTree,
  looksLikeSupervisor,
  pathExists,
  processAlive,
  randomId,
  readJSON,
  redact,
  removePath,
  runCommand,
  sleep,
  stripAnsi,
  tailFile,
  writeJSONAtomic
};