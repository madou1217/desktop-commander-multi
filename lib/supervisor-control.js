'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { accountPaths } = require('./paths');
const {
  ensureDir,
  killProcessTree,
  looksLikeSupervisor,
  pathExists,
  processAlive,
  readJSON,
  sleep,
  writeJSONAtomic
} = require('./util');

const SUPERVISOR = path.join(__dirname, '..', 'supervisor.mjs');

async function readSupervisorPid(accountId) {
  const pidFile = accountPaths(accountId).pidFile;
  const record = await readJSON(pidFile);
  const pid = Number(record && record.supervisorPid || 0);
  if (!pid || !processAlive(pid)) return 0;
  return (await looksLikeSupervisor(pid, accountId)) ? pid : 0;
}

async function waitFor(fn, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let value = null;
  while (Date.now() < deadline) {
    value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return value;
}

async function startSupervisor(accountId, options = {}) {
  const paths = accountPaths(accountId);
  await ensureDir(paths.root, 0o700);
  await fsp.rm(paths.readyMarker, { force: true }).catch(() => {});
  const existing = await readSupervisorPid(accountId);
  if (existing) {
    return { started: false, pid: existing };
  }
  const config = {
    accountId,
    home: options.home,
    hostHome: options.hostHome,
    entry: options.entry,
    nodePath: options.nodePath || process.execPath,
    logFile: paths.logFile,
    statusFile: paths.statusFile,
    pidFile: paths.pidFile,
    serverUrl: options.serverUrl || '',
    maxRestarts: Number.isInteger(options.maxRestarts) ? options.maxRestarts : 20,
    env: options.env || {}
  };
  await writeJSONAtomic(paths.supervisorConfig, config);
  const child = require('node:child_process').spawn(
    config.nodePath,
    [SUPERVISOR, '--account', accountId, '--config', paths.supervisorConfig],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ...(options.env || {}),
        AIH_DC_ACCOUNT: accountId
      }
    }
  );
  child.unref();
  const pid = await waitFor(async () => {
    const record = await readJSON(paths.pidFile);
    const candidate = Number(record && record.supervisorPid || 0);
    if (candidate > 0 && processAlive(candidate)) return candidate;
    return 0;
  }, 8000);
  if (!pid) {
    throw new Error('监督进程没有在 8 秒内启动；请查看 remote.log');
  }
  return { started: true, pid };
}

async function stopSupervisor(accountId) {
  const paths = accountPaths(accountId);
  await fsp.rm(paths.readyMarker, { force: true }).catch(() => {});
  const pid = await readSupervisorPid(accountId);
  if (!pid) {
    await fsp.rm(paths.pidFile, { force: true }).catch(() => {});
    return { stopped: false, pid: 0 };
  }
  killProcessTree(pid, 'SIGTERM');
  const exited = await waitFor(async () => !processAlive(pid), 10000);
  if (!exited && processAlive(pid)) {
    killProcessTree(pid, 'SIGKILL');
    await waitFor(async () => !processAlive(pid), 5000);
  }
  await fsp.rm(paths.pidFile, { force: true }).catch(() => {});
  const status = (await readJSON(paths.statusFile)) || {};
  await writeJSONAtomic(paths.statusFile, {
    ...status,
    accountId,
    supervisorPid: 0,
    childPid: 0,
    state: 'stopped',
    updatedAt: new Date().toISOString()
  });
  return { stopped: true, pid };
}

async function supervisorAlive(accountId) {
  return (await readSupervisorPid(accountId)) > 0;
}

async function readSupervisorStatus(accountId) {
  return (await readJSON(accountPaths(accountId).statusFile)) || null;
}

async function logExists(accountId) {
  return pathExists(accountPaths(accountId).logFile);
}

module.exports = {
  logExists,
  readSupervisorPid,
  readSupervisorStatus,
  startSupervisor,
  stopSupervisor,
  supervisorAlive,
  waitFor
};