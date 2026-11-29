'use strict';

const os = require('node:os');
const path = require('node:path');

const PLUGIN_ID = 'desktop-commander.multi';
const CONTRIBUTION_ID = 'desktop-commander.multi.command';
const RUNTIME_CONTRIBUTION_ID = 'desktop-commander.multi.instances';
const STATE_DIR_NAME = 'desktop-commander';

// 插件宿主不继承 AIH_HOME_DIR（宿主只放行 POSIX 基础环境变量），生产环境用
// `~/.ai_home` 即可；测试/多实例部署可通过 plugin config `stateRoot` 显式指定。
let stateRootOverride = '';

function setStateRoot(value) {
  const text = String(value || '').trim();
  stateRootOverride = text ? path.resolve(text) : '';
}

function hostHome() {
  return path.resolve(os.homedir());
}

function aiHomeDir() {
  const fromEnv = String(process.env.AIH_HOME_DIR || '').trim();
  return fromEnv || path.join(hostHome(), '.ai_home');
}

function stateRoot() {
  return stateRootOverride || path.join(aiHomeDir(), 'run', STATE_DIR_NAME);
}

// stateHome 是状态根所属的 AIH 数据根；stateRoot 固定为 <home>/run/desktop-commander。
function stateHome() {
  return path.dirname(path.dirname(stateRoot()));
}

function runtimeDir() {
  return path.join(stateRoot(), 'runtime');
}

function accountsRoot() {
  return path.join(stateRoot(), 'accounts');
}

function accountDir(accountId) {
  return path.join(accountsRoot(), accountId);
}

function accountPaths(accountId) {
  const root = accountDir(accountId);
  return {
    root,
    home: path.join(root, 'home'),
    deviceDir: path.join(root, 'home', '.desktop-commander-device'),
    deviceFile: path.join(root, 'home', '.desktop-commander-device', 'device.json'),
    metaFile: path.join(root, 'meta.json'),
    statusFile: path.join(root, 'status.json'),
    pidFile: path.join(root, 'supervisor.pid'),
    supervisorConfig: path.join(root, 'supervisor.json'),
    logFile: path.join(root, 'remote.log'),
    readyMarker: path.join(root, 'ready.marker'),
    lockFile: path.join(root, 'ops.lock')
  };
}

module.exports = {
  CONTRIBUTION_ID,
  PLUGIN_ID,
  RUNTIME_CONTRIBUTION_ID,
  accountDir,
  accountPaths,
  accountsRoot,
  aiHomeDir,
  hostHome,
  runtimeDir,
  setStateRoot,
  stateHome,
  stateRoot
};