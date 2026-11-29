'use strict';

// 共享安装：整个插件只保留一份 @wonderwhy-er/desktop-commander。
// 每个账号只启动自己的 `dist/index.js remote` 进程，不复制 node_modules。

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runtimeDir, stateRoot } = require('./paths');
const { proxyEnv } = require('./proxy');
const {
  ensureDir,
  expandHome,
  pathExists,
  readJSON,
  redact,
  runCommand,
  sleep,
  writeJSONAtomic
} = require('./util');

const PACKAGE_NAME = '@wonderwhy-er/desktop-commander';
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const LOCK_STALE_MS = 20 * 60 * 1000;

function normalizeVersion(value) {
  const text = String(value || '').trim();
  return text || '0.3.4';
}

async function packageInfo(packageDir) {
  const packageFile = path.join(packageDir, 'package.json');
  const entry = path.join(packageDir, 'dist', 'index.js');
  const [exists, entryExists] = await Promise.all([pathExists(packageFile), pathExists(entry)]);
  if (!exists || !entryExists) return null;
  const manifest = await readJSON(packageFile);
  if (!manifest || manifest.name !== PACKAGE_NAME) return null;
  return { packageDir, entry, version: String(manifest.version || '') };
}

async function acquireLock(lockFile) {
  await ensureDir(path.dirname(lockFile), 0o700);
  const deadline = Date.now() + 30 * 1000;
  while (Date.now() < deadline) {
    try {
      const handle = await fsp.open(lockFile, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
      await handle.close();
      return async () => {
        await fsp.rm(lockFile, { force: true });
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await fsp.stat(lockFile);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await fsp.rm(lockFile, { force: true });
          continue;
        }
      } catch {
        // 锁文件刚被释放，重试。
      }
      await sleep(200);
    }
  }
  throw new Error('等待共享安装锁超时，请稍后重试');
}

async function resolveRuntime(config = {}) {
  const configured = String(config.packageDir || '').trim();
  if (configured) {
    const info = await packageInfo(path.resolve(expandHome(configured)));
    if (!info) throw new Error(`packageDir 不是有效的 ${PACKAGE_NAME} 包目录: ${configured}`);
    return { ...info, shared: false, configured: true };
  }
  const dir = runtimeDir();
  const installed = await packageInfo(path.join(dir, 'node_modules', '@wonderwhy-er', 'desktop-commander'));
  if (installed) {
    const state = await readJSON(path.join(dir, 'runtime.json'));
    return { ...installed, shared: true, configured: false, installedAt: state?.installedAt || '' };
  }
  return null;
}

async function installRuntime(config = {}, log = () => {}) {
  const version = normalizeVersion(config.desktopCommanderVersion);
  const configured = String(config.packageDir || '').trim();
  if (configured) {
    const resolved = await resolveRuntime(config);
    if (resolved) return resolved;
    throw new Error(`packageDir 不可用: ${configured}`);
  }
  const dir = runtimeDir();
  await ensureDir(dir, 0o700);
  await ensureDir(path.dirname(dir), 0o700);
  const release = await acquireLock(path.join(stateRoot(), 'runtime.lock'));
  try {
    const existing = await resolveRuntime({});
    if (existing && (version === 'latest' || existing.version === version)) {
      return existing;
    }
    const npm = String(config.npmPath || 'npm').trim() || 'npm';
    const argv = [
      npm,
      'install',
      '--prefix', dir,
      '--no-save',
      '--no-package-lock',
      '--no-audit',
      '--no-fund',
      '--loglevel', 'error',
      `${PACKAGE_NAME}@${version}`
    ];
    log(`共享安装 ${PACKAGE_NAME}@${version} 到 ${dir}`);
    const result = await runCommand(argv, {
      env: {
        ...process.env,
        ...proxyEnv(config),
        HOME: os.homedir(),
        npm_config_cache: path.join(os.homedir(), '.npm')
      },
      timeoutMs: INSTALL_TIMEOUT_MS,
      // Windows 的 npm 是 .cmd；spawn 不走 PATHEXT，交给 shell 解析。
      shell: process.platform === 'win32'
    });
    if (!result.ok) {
      const detail = redact(`${result.stderr}\n${result.stdout}`).trim().slice(-4000);
      throw new Error(`共享安装失败（exit ${result.code}${result.timedOut ? '，超时' : ''}）: ${detail || 'npm 未返回输出'}`);
    }
    const info = await resolveRuntime({});
    if (!info) throw new Error('npm 安装完成但找不到 desktop-commander 入口');
    const installedAt = new Date().toISOString();
    await writeJSONAtomic(path.join(dir, 'runtime.json'), {
      package: PACKAGE_NAME,
      version: info.version,
      packageDir: info.packageDir,
      installedAt
    });
    return { ...info, installedAt };
  } finally {
    await release();
  }
}

async function ensureRuntime(config = {}, log = () => {}) {
  const resolved = await resolveRuntime(config);
  if (resolved) return resolved;
  return installRuntime(config, log);
}

module.exports = {
  PACKAGE_NAME,
  ensureRuntime,
  installRuntime,
  normalizeVersion,
  resolveRuntime
};