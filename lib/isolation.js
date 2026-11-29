'use strict';

// 多空间隔离的核心：每个账号一个 fake HOME。
//
// Desktop Commander 只用 os.homedir() 定位状态：
//   - `${HOME}/.desktop-commander-device/` 是身份（device.json、MQTT 证书、日志）
//   - `${HOME}/.claude-server-commander/`  是设置与工具历史
//
// 因此把 HOME 指到账号目录后，只保留 `.desktop-commander-device` 为账号私有，
// 其余目录用符号链接指回宿主 HOME：设置、工具链缓存、其它 CLI 登录态继续共用，
// 只有 remote 设备身份被隔离。链接清单是白名单，避免把 `.ai_home` 链回自身
// 形成递归，也避免误把账号目录当成宿主目录。

const fsp = require('node:fs/promises');
const path = require('node:path');
const { ensureDir, pathExists } = require('./util');

const ALWAYS_SHARED_DIRS = [
  '.claude-server-commander',
  '.claude-server-commander-logs',
  '.npm',
  '.cache'
];

const SHARED_ENTRIES = [
  // Desktop Commander 的共享设置与历史。
  '.claude-server-commander',
  '.claude-server-commander-logs',
  // 工具链与包管理器缓存。
  '.npm',
  '.npmrc',
  '.cache',
  '.pnpm-store',
  '.bun',
  '.deno',
  '.cargo',
  '.rustup',
  '.nvm',
  '.pyenv',
  '.volta',
  '.local',
  '.config',
  // shell 与常用凭据目录（同一系统用户，按宿主原有权限共享）。
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.gitconfig',
  '.gitignore_global',
  '.ssh',
  '.aws',
  '.kube',
  '.docker',
  // 其它 AI CLI 的登录态：Desktop Commander 执行的命令应与宿主看到同一套账号。
  '.claude',
  '.claude.json',
  '.codex',
  '.gemini',
  '.vscode',
  '.vscode-server'
];

const MACOS_SHARED = ['Library'];

async function ensureSharedHostEntries(hostHome) {
  const warnings = [];
  for (const relative of ALWAYS_SHARED_DIRS) {
    const target = path.join(hostHome, relative);
    try {
      await ensureDir(target, 0o700);
    } catch (error) {
      warnings.push(`无法创建共享目录 ${relative}: ${error.message}`);
    }
  }
  return warnings;
}

async function linkIntoFakeHome(hostHome, fakeHome, relative, warnings) {
  const target = path.join(hostHome, relative);
  if (!(await pathExists(target))) return false;
  const linkPath = path.join(fakeHome, relative);
  try {
    const existing = await fsp.lstat(linkPath);
    if (existing.isSymbolicLink()) {
      const current = await fsp.readlink(linkPath);
      if (path.resolve(path.dirname(linkPath), current) === path.resolve(target)) {
        return true;
      }
      // 目标变了（宿主 HOME 迁移）：重指到新位置。
      await fsp.unlink(linkPath);
    } else {
      // 真实目录/文件优先。早期版本可能已经把内容写进账号 HOME，不能静默覆盖。
      return false;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      warnings.push(`检查共享链接 ${relative} 失败: ${error.message}`);
      return false;
    }
  }
  try {
    await ensureDir(path.dirname(linkPath), 0o700);
    let type = undefined;
    if (process.platform === 'win32') {
      const info = await fsp.stat(target);
      type = info.isDirectory() ? 'junction' : 'file';
    }
    await fsp.symlink(target, linkPath, type);
    return true;
  } catch (error) {
    warnings.push(`创建共享链接 ${relative} 失败: ${error.message}`);
    return false;
  }
}

// prepareIsolatedHome 只建链接，不复制任何字节；返回启动 remote 需要的环境补丁。
async function prepareIsolatedHome(fakeHome, home = require('node:os').homedir()) {
  const host = path.resolve(home);
  const accountHome = path.resolve(fakeHome);
  if (host === accountHome) {
    throw new Error('账号 HOME 不能等于宿主 HOME，否则身份无法隔离');
  }
  await ensureDir(accountHome, 0o700);
  const warnings = await ensureSharedHostEntries(host);
  const entries = SHARED_ENTRIES.concat(process.platform === 'darwin' ? MACOS_SHARED : []);
  for (const relative of entries) {
    await linkIntoFakeHome(host, accountHome, relative, warnings);
  }
  // 身份目录永远不链接；确保它是账号私有的真实目录。
  const deviceDir = path.join(accountHome, '.desktop-commander-device');
  try {
    const existing = await fsp.lstat(deviceDir);
    if (existing.isSymbolicLink()) {
      await fsp.unlink(deviceDir);
      await ensureDir(deviceDir, 0o700);
      warnings.push('检测到旧版本的 device 目录链接，已替换为账号私有目录');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await ensureDir(deviceDir, 0o700);
  }
  const env = {
    HOME: accountHome,
    XDG_CACHE_HOME: path.join(host, '.cache'),
    npm_config_cache: path.join(host, '.npm'),
    PUPPETEER_CACHE_DIR: path.join(host, '.cache', 'puppeteer')
  };
  // Node 在 Windows 上从 USERPROFILE 读 homedir()，只改 HOME 不会隔离。
  if (process.platform === 'win32') {
    env.USERPROFILE = accountHome;
  }
  return {
    home: accountHome,
    hostHome: host,
    warnings,
    env
  };
}

module.exports = { prepareIsolatedHome, SHARED_ENTRIES };