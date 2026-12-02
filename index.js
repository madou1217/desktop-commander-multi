'use strict';

// AIH 能力插件：Desktop Commander Remote 多账号调度。
//
// 身份事实（2026-11 实测 0.3.4）：
//   - `npx @wonderwhy-er/desktop-commander remote` 的逻辑身份是
//     `${HOME}/.desktop-commander-device/device.json`（deviceId + Supabase session）
//     与同目录 `.mqtt/` 客户端证书；两者决定“这台机器以哪个账号上线”。
//   - 设置与工具历史在 `${HOME}/.claude-server-commander/`，不含 remote 身份。
// 因此每个账号只隔离一个 fake HOME 里的 `.desktop-commander-device`，其余目录
// 链回宿主 HOME；包与 caches 全局共享。所有调度入口只有 plugin 本身。

const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  CONTRIBUTION_ID,
  PLUGIN_ID,
  RUNTIME_CONTRIBUTION_ID,
  accountPaths,
  accountsRoot,
  hostHome,
  runtimeDir,
  setStateRoot,
  stateHome,
  stateRoot
} = require('./lib/paths');
const {
  accountStatus,
  ensureAccount,
  generateAccountId,
  listAccountIds,
  normalizeAccountId,
  readAccountMeta,
  readIdentity,
  writeAccountMeta
} = require('./lib/accounts');
const { prepareIsolatedHome } = require('./lib/isolation');
const { stopHostRemoteProcesses } = require('./lib/host-processes');
const { applyLoginSystemProxy, resolveConnectionEnv, restoreSnapshot, spawnLoginProxyWatcher } = require('./lib/proxy');
const { acquireAccountLock } = require('./lib/lock');
const {
  ensureRuntime,
  resolveRuntime
} = require('./lib/runtime');
const {
  startSupervisor,
  stopSupervisor,
  waitFor
} = require('./lib/supervisor-control');
const {
  copyDirectory,
  expandHome,
  pathExists,
  redact,
  removePath,
  runCommand,
  stripAnsi,
  tailFile
} = require('./lib/util');

const ACTIONS = ['describe', 'install', 'list', 'status', 'adopt', 'login', 'poll', 'start', 'stop', 'restart', 'logout', 'remove', 'logs'];

function failure(action, code, message, extra = {}) {
  return { ok: false, action, error: { code, message }, ...extra };
}

function requireAccount(value) {
  const accountId = normalizeAccountId(value.accountId);
  if (!accountId) throw new Error('需要 accountId');
  return accountId;
}

function runtimeSummary(info) {
  if (!info) return null;
  return {
    package: '@wonderwhy-er/desktop-commander',
    version: info.version,
    packageDir: info.packageDir,
    entry: info.entry,
    shared: info.shared,
    installedAt: info.installedAt || ''
  };
}

// Node 的 env 代理实验告警是噪音，管理面只保留真正的失败原因。
function cleanCommandOutput(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/UNDICI-EHPA|trace-warnings/.test(line))
    .join('\n')
    .trim();
}

async function describe(config = {}) {
  const runtime = await resolveRuntime(config);
  return {
    ok: true,
    action: 'describe',
    pluginId: PLUGIN_ID,
    contributionId: CONTRIBUTION_ID,
    stateRoot: stateRoot(),
    accountsRoot: accountsRoot(),
    runtimeDir: runtimeDir(),
    aiHomeDir: stateHome(),
    hostHome: hostHome(),
    runtime: runtimeSummary(runtime),
    proxy: {
      configured: Boolean(String(config.proxyUrl || '').trim()),
      loginSystemProxy: config.loginSystemProxy !== false,
      systemProxyService: String(config.systemProxyService || '').trim() || 'Wi-Fi'
    },
    identity: {
      isolatedPath: '${HOME}/.desktop-commander-device',
      files: ['device.json', '.mqtt/', 'remote-<day>.log'],
      note: 'device.json 与 .mqtt 决定 remote 设备身份；每个账号一份，互不复用'
    },
    shared: {
      localSettings: '${HOME}/.claude-server-commander',
      localLogs: '${HOME}/.claude-server-commander-logs',
      caches: ['${HOME}/.npm', '${HOME}/.cache'],
      note: '这些目录通过符号链接指回宿主 HOME，所有账号共用同一份设置与缓存'
    },
    actions: ACTIONS
  };
}

async function install(config) {
  const info = await ensureRuntime(config, (line) => process.stderr.write(`[${PLUGIN_ID}] ${line}\n`));
  return { ok: true, action: 'install', changed: true, runtime: runtimeSummary(info) };
}

// 没有显式 name 时，用登录后的邮箱回填显示名；已有 name 不覆盖。
async function fillDisplayName(accountId, account) {
  if (!account) return account
  const meta = await readAccountMeta(accountId)
  if (String(meta.displayName || '').trim()) return account
  const email = String(account.email || '').trim()
  if (!email) return account
  await writeAccountMeta(accountId, { displayName: email })
  return { ...account, displayName: email }
}

async function listAccounts() {
  const ids = await listAccountIds();
  const accounts = [];
  for (const accountId of ids) {
    accounts.push(await fillDisplayName(accountId, await accountStatus(accountId)));
  }
  return { ok: true, action: 'list', accounts };
}

async function status(value) {
  const accountId = requireAccount(value);
  return { ok: true, action: 'status', account: await accountStatus(accountId) };
}

async function startAccount(accountId, config, value = {}) {
  await ensureAccount(accountId, value.name);
  const identity = await readIdentity(accountId);
  if (!identity.authenticated && !value.force) {
    return failure('start', 'account_not_authenticated', '该账号尚未登录；请先用 login 完成设备授权', {
      account: await accountStatus(accountId)
    });
  }
  const info = await ensureRuntime(config);
  const paths = accountPaths(accountId);
  const isolation = await prepareIsolatedHome(paths.home, hostHome());
  const connection = await resolveConnectionEnv(config, config.remoteServerUrl);
  const warnings = isolation.warnings.slice();
  if (connection.warning) warnings.push(connection.warning);
  const result = await startSupervisor(accountId, {
    home: isolation.home,
    hostHome: isolation.hostHome,
    entry: info.entry,
    nodePath: String(config.nodePath || '').trim() || process.execPath,
    serverUrl: String(config.remoteServerUrl || '').trim(),
    maxRestarts: config.maxRestarts,
    env: { ...isolation.env, ...connection.env, npm_config_cache: isolation.env.npm_config_cache }
  });
  const waitMs = Number(value.waitMs) > 0 ? Number(value.waitMs) : Number(config.startWaitMs) || 20000;
  const settled = await waitFor(async () => {
    const current = await accountStatus(accountId);
    if (current.online || current.failure) return current;
    if (!current.running && current.state !== 'starting') return current;
    return null;
  }, waitMs, 500);
  const account = await fillDisplayName(accountId, settled || (await accountStatus(accountId)));
  return {
    ok: account.state !== 'failed',
    action: value.force && !identity.authenticated ? 'login' : 'start',
    started: result.started,
    changed: result.started,
    account,
    warnings
  };
}

async function movePath(source, target) {
  try {
    await fsp.rename(source, target);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await copyDirectory(source, target);
    await removePath(source);
  }
}

// adopt 收纳宿主上已有的 `~/.desktop-commander-device`：
//   1. 停掉宿主手工跑的 remote 进程（默认，避免同一 deviceId 两个进程）；
//   2. 复制 device.json + .mqtt 到账号私有 HOME；
//   3. 把原目录移入账号备份区，避免宿主再次手工启动时复用同一身份；
//   4. 由插件的监督进程接管启动。
async function adoptAccount(value, config) {
  if (value.confirmed !== true) {
    return failure('adopt', 'confirmation_required',
      'adopt 会停止宿主上正在运行的 Desktop Commander remote，并移动 ~/.desktop-commander-device；请传 confirmed=true');
  }
  const accountId = normalizeAccountId(value.accountId) || 'primary';
  const sourceDir = path.resolve(expandHome(value.sourceDir || path.join(hostHome(), '.desktop-commander-device'), hostHome()));
  if (!(await pathExists(path.join(sourceDir, 'device.json')))) {
    return failure('adopt', 'source_device_missing', `没有找到 ${sourceDir}/device.json`);
  }
  await ensureAccount(accountId, value.name || 'primary');
  const release = await acquireAccountLock(accountId);
  try {
    const paths = accountPaths(accountId);
    const force = value.force === true;
    if ((await pathExists(paths.deviceFile)) && !force) {
      return failure('adopt', 'account_already_has_identity',
        `账号 ${accountId} 已经有 device.json；如需覆盖请传 force=true`, {
          account: await accountStatus(accountId)
        });
    }

    await stopSupervisor(accountId);
    const warnings = [];
    let stopped = [];
    if (value.stopHost !== false) {
      const stopResult = await stopHostRemoteProcesses();
      stopped = stopResult.stopped;
      warnings.push(...stopResult.errors);
      if (stopResult.errors.some((line) => line.includes('仍有'))) {
        return failure('adopt', 'host_remote_stop_failed',
          '宿主上仍有 remote 进程未退出，已中止收纳以免复制到轮换中的 token', { errors: stopResult.errors });
      }
    }

    const info = await ensureRuntime(config);
    const isolation = await prepareIsolatedHome(paths.home, hostHome());
    await removePath(paths.deviceDir);
    await copyDirectory(sourceDir, paths.deviceDir);
    const identity = await readIdentity(accountId);
    if (!identity.authenticated) {
      return failure('adopt', 'source_identity_invalid',
        '复制后的 device.json 不含可用的 session；原目录未移动', { sourceDir });
    }

    let backupPath = '';
    if (value.keepSource === true) {
      warnings.push('保留源目录：宿主再次手工启动 remote 会复用同一设备身份');
    } else {
      backupPath = path.join(paths.root, `adopted-source-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`);
      try {
        await movePath(sourceDir, backupPath);
      } catch (error) {
        return failure('adopt', 'source_move_failed',
          `身份已复制，但无法移动源目录：${error.message}`, { sourceDir, account: await accountStatus(accountId) });
      }
    }

    let started = null;
    if (value.start !== false) {
      const connection = await resolveConnectionEnv(config, config.remoteServerUrl);
      if (connection.warning) warnings.push(connection.warning);
      const startResult = await startSupervisor(accountId, {
        home: isolation.home,
        hostHome: isolation.hostHome,
        entry: info.entry,
        nodePath: String(config.nodePath || '').trim() || process.execPath,
        serverUrl: String(config.remoteServerUrl || '').trim(),
        maxRestarts: config.maxRestarts,
        env: { ...isolation.env, ...connection.env }
      });
      const waitMs = Number(value.waitMs) > 0 ? Number(value.waitMs) : Number(config.startWaitMs) || 20000;
      started = await waitFor(async () => {
        const current = await accountStatus(accountId);
        if (current.online || current.failure) return current;
        if (!current.running && current.state !== 'starting') return current;
        return null;
      }, waitMs, 500);
    }
    const account = await fillDisplayName(accountId, started || (await accountStatus(accountId)));
    return {
      ok: !account.failure,
      action: 'adopt',
      changed: true,
      accountId,
      adoptedFrom: sourceDir,
      backupPath,
      stopped,
      account,
      warnings: isolation.warnings.concat(warnings)
    };
  } finally {
    await release();
  }
}

async function login(value, config) {
  let accountId = normalizeAccountId(value.accountId);
  if (!accountId) accountId = generateAccountId();
  await ensureAccount(accountId, value.name);
  const release = await acquireAccountLock(accountId);
  try {
    const paths = accountPaths(accountId);
    const before = await readIdentity(accountId);
    if (before.authenticated && !value.force) {
      const started = await startAccount(accountId, config, value);
      return { ...started, action: 'login', alreadyAuthenticated: true, accountId };
    }
    // 强制重新登录：先停进程，再尽力让服务端撤销旧设备；撤销失败也继续本地重配，
    // 但把真实错误带回给调用方，避免“看起来成功、旧设备仍在线”。
    await stopSupervisor(accountId);
    const warnings = [];
    if (before.authenticated && value.force) {
      const logout = await logoutAccount(accountId, config);
      if (!logout.ok) warnings.push(`旧设备撤销未完成：${logout.error?.message || '未知错误'}`);
    }
    await fsp.rm(paths.deviceFile, { force: true }).catch(() => {});
    await fsp.rm(path.join(paths.home, '.desktop-commander-device', '.mqtt'), { recursive: true, force: true }).catch(() => {});
    const info = await ensureRuntime(config);
    const isolation = await prepareIsolatedHome(paths.home, hostHome());
    const connection = await resolveConnectionEnv(config, config.remoteServerUrl);
    if (connection.warning) warnings.push(connection.warning);
    // 浏览器授权页走系统代理；remote 自己的 fetch 走环境代理。
    // 代理探测失败时不再改系统代理，否则授权页也会打不开。
    let loginProxy = { applied: false };
    if (config.proxyUrl && config.loginSystemProxy !== false && !connection.bypassed) {
      loginProxy = await applyLoginSystemProxy(config, stateRoot());
      if (loginProxy.warning) warnings.push(loginProxy.warning);
    }
    try {
      await startSupervisor(accountId, {
        home: isolation.home,
        hostHome: isolation.hostHome,
        entry: info.entry,
        nodePath: String(config.nodePath || '').trim() || process.execPath,
        serverUrl: String(config.remoteServerUrl || '').trim(),
        maxRestarts: config.maxRestarts,
        env: { ...isolation.env, ...connection.env }
      });
    } catch (error) {
      if (loginProxy.applied && loginProxy.snapshotPath) {
        await restoreSnapshot(loginProxy.snapshotPath).catch(() => {});
      }
      throw error;
    }
    if (loginProxy.applied && loginProxy.snapshotPath) {
      await spawnLoginProxyWatcher({
        snapshotPath: loginProxy.snapshotPath,
        deviceFile: paths.deviceFile,
        supervisorPidFile: paths.pidFile,
        timeoutMs: config.loginProxyTimeoutMs,
        logFile: path.join(paths.root, 'login-proxy-watch.log')
      }).catch((error) => warnings.push(`代理恢复监督器启动失败：${error.message}`));
    }
    const waitMs = Number(value.waitMs) > 0 ? Number(value.waitMs) : Number(config.loginWaitMs) || 25000;
    const settled = await waitFor(async () => {
      const current = await accountStatus(accountId);
      if (current.online || current.verificationUri || current.failure) return current;
      return null;
    }, waitMs, 500);
    const account = await fillDisplayName(accountId, settled || (await accountStatus(accountId)));
    return {
      ok: !account.failure,
      action: 'login',
      changed: true,
      accountId,
      status: account.online ? 'online' : account.failure ? 'failed' : account.verificationUri ? 'waiting_user' : 'starting',
      verificationUri: account.verificationUri,
      userCode: account.userCode,
      account,
      warnings: isolation.warnings.concat(warnings)
    };
  } finally {
    await release();
  }
}

async function poll(value) {
  const accountId = requireAccount(value);
  const account = await fillDisplayName(accountId, await accountStatus(accountId));
  let status = 'pending';
  if (account.online) status = 'completed';
  else if (account.failure || account.state === 'failed') status = 'failed';
  else if (!account.running && !account.authenticated) status = 'failed';
  return {
    ok: status !== 'failed',
    action: 'poll',
    status,
    account,
    verificationUri: account.verificationUri,
    userCode: account.userCode
  };
}

async function stopAccount(value) {
  const accountId = requireAccount(value);
  const release = await acquireAccountLock(accountId);
  try {
    const result = await stopSupervisor(accountId);
    return { ok: true, action: 'stop', changed: result.stopped, account: await accountStatus(accountId) };
  } finally {
    await release();
  }
}

async function restartAccount(value, config) {
  const accountId = requireAccount(value);
  const release = await acquireAccountLock(accountId);
  try {
    await stopSupervisor(accountId);
    const started = await startAccount(accountId, config, value);
    return { ...started, action: 'restart' };
  } finally {
    await release();
  }
}

async function logoutAccount(accountId, config) {
  const info = await ensureRuntime(config);
  const paths = accountPaths(accountId);
  const isolation = await prepareIsolatedHome(paths.home, hostHome());
  const nodePath = String(config.nodePath || '').trim() || process.execPath;
  const connection = await resolveConnectionEnv(config, config.remoteServerUrl);
  const result = await runCommand([nodePath, info.entry, 'remote', '--logout'], {
    env: { ...process.env, ...isolation.env, ...connection.env, AIH_DC_ACCOUNT: accountId },
    timeoutMs: 120000
  });
  const output = cleanCommandOutput(redact(stripAnsi(`${result.stdout}\n${result.stderr}`))).slice(-4000);
  const detail = [output, connection.warning].filter(Boolean).join('\n');
  return {
    ok: result.ok,
    action: 'logout',
    changed: result.ok,
    output,
    error: result.ok ? undefined : { code: 'logout_failed', message: detail || `exit ${result.code}${result.timedOut ? '（超时）' : ''}` },
    account: await accountStatus(accountId)
  };
}

async function logout(value, config) {
  const accountId = requireAccount(value);
  const release = await acquireAccountLock(accountId);
  try {
    await stopSupervisor(accountId);
    return await logoutAccount(accountId, config);
  } finally {
    await release();
  }
}

async function removeAccount(value) {
  const accountId = requireAccount(value);
  if (value.confirmed !== true) {
    return failure('remove', 'confirmation_required', '删除账号会永久删除该账号的 device.json 与 .mqtt 证书；请传 confirmed=true');
  }
  const release = await acquireAccountLock(accountId);
  try {
    await stopSupervisor(accountId);
    await removePath(accountPaths(accountId).root);
    process.stderr.write(`[${PLUGIN_ID}] removed account ${accountId}\n`);
    return { ok: true, action: 'remove', changed: true, accountId };
  } finally {
    await release();
  }
}

async function readLogs(value) {
  const accountId = requireAccount(value);
  const paths = accountPaths(accountId);
  const limit = Math.max(1, Math.min(500, Number(value.lines) || 100));
  const text = await tailFile(paths.logFile, 256 * 1024);
  let lines = stripAnsi(text).split(/\r?\n/).map((line) => redact(line).slice(0, 2000));
  if (lines.length > limit) lines = lines.slice(-limit);
  // 单行可能是整段工具调用；RPC metadata 有大小上限，按总字节再裁一次。
  while (lines.length > 1 && lines.join('\n').length > 30000) lines.shift();
  return {
    ok: true,
    action: 'logs',
    accountId,
    logPath: paths.logFile,
    lines,
    tail: lines.join('\n')
  };
}

function runtimeActions(account) {
  const actions = []
  if (!account.authenticated) {
    actions.push({ id: 'login', label: '登录', kind: 'primary' })
  } else if (!account.running) {
    actions.push({ id: 'start', label: '启动', kind: 'primary' })
  } else {
    actions.push({ id: 'restart', label: '重启' })
    actions.push({ id: 'stop', label: '停止' })
  }
  actions.push({ id: 'logs', label: '日志' })
  if (account.authenticated) actions.push({ id: 'logout', label: '登出', kind: 'danger', confirm: true })
  actions.push({ id: 'remove', label: '删除', kind: 'danger', confirm: true })
  return actions
}

async function runtimeInstance(accountId) {
  const account = await accountStatus(accountId)
  const identity = {
    email: account.email || '',
    deviceId: account.deviceId || ''
  }
  if (account.verificationUri) identity.verificationUri = account.verificationUri
  if (account.userCode) identity.userCode = account.userCode
  return {
    instanceId: account.accountId,
    label: account.displayName || account.accountId,
    state: account.state,
    online: Boolean(account.online),
    identity,
    actions: runtimeActions(account),
    updatedAt: account.updatedAt || ''
  }
}

function runtimeResult(account, result) {
  return {
    ok: result.ok !== false && !account.failure,
    changed: Boolean(result.changed),
    message: account.failure || result.status || '',
    verificationUri: result.verificationUri || account.verificationUri || '',
    userCode: result.userCode || account.userCode || ''
  }
}

async function handleRuntime(value, config) {
  setStateRoot(config && config.stateRoot)
  const kind = String(value.kind || 'list').trim().toLowerCase()
  if (kind === 'list') {
    const ids = await listAccountIds()
    const instances = []
    for (const id of ids) instances.push(await runtimeInstance(id))
    // 全局动作与实例无关：宿主据此渲染“添加账号”，不要求先有实例。
    return { instances, actions: [{ id: 'create', label: '添加账号', kind: 'primary' }] }
  }
  if (kind === 'logs') {
    return readLogs({ accountId: value.instanceId, lines: value.lines })
  }
  if (kind === 'operate') {
    const action = String(value.action || '').trim().toLowerCase()
    if (action === 'create') {
      const accountId = generateAccountId()
      await ensureAccount(accountId, value.label || value.name)
      const result = await handle({
        action: 'login',
        accountId,
        name: value.label || value.name,
        force: true,
        waitMs: Number(value.waitMs) || undefined
      }, config)
      if (result && result.error) {
        return { ok: false, changed: false, message: result.error.message || result.error.code || '操作失败' }
      }
      const account = result.account || await accountStatus(accountId)
      return {
        ...runtimeResult(account, result),
        action: 'create',
        instanceId: accountId,
        instance: await runtimeInstance(accountId)
      }
    }
    const accountId = normalizeAccountId(value.instanceId)
    if (!accountId) return failure(action || 'operate', 'account_required', '需要 instanceId')
    if (!['login', 'start', 'stop', 'restart', 'logout', 'remove', 'logs'].includes(action)) {
      return failure(action, 'unknown_action', `未知运行态动作: ${action}`)
    }
    const payload = { action, accountId }
    if (action === 'login') {
      payload.force = Boolean(value.force)
      if (Number(value.waitMs) > 0) payload.waitMs = Number(value.waitMs)
    }
    if (action === 'remove' || action === 'logout') payload.confirmed = Boolean(value.confirmed)
    const result = await handle(payload, config)
    if (result && result.error) {
      return { ok: false, changed: false, message: result.error.message || result.error.code || '操作失败' }
    }
    if (action === 'logs') {
      return { ok: true, changed: false, output: result.lines || [], instance: await runtimeInstance(accountId) }
    }
    const account = result.account || await accountStatus(accountId)
    return {
      ...runtimeResult(account, result),
      instance: await runtimeInstance(accountId)
    }
  }
  return { instances: [] }
}

async function handle(value, config) {
  setStateRoot(config && config.stateRoot);
  const action = String(value.action || 'describe').trim().toLowerCase();
  if (!ACTIONS.includes(action)) {
    return failure(action, 'unknown_action', `未知 action: ${action}；可用：${ACTIONS.join(', ')}`);
  }
  if (action === 'describe') return describe(config);
  if (action === 'install') return install(config);
  if (action === 'list') return listAccounts();
  if (action === 'status') return status(value);
  if (action === 'adopt') return adoptAccount(value, config);
  if (action === 'login') return login(value, config);
  if (action === 'poll') return poll(value);
  if (action === 'start') {
    const accountId = requireAccount(value);
    const release = await acquireAccountLock(accountId);
    try {
      return await startAccount(accountId, config, value);
    } finally {
      await release();
    }
  }
  if (action === 'restart') return restartAccount(value, config);
  if (action === 'stop') return stopAccount(value);
  if (action === 'logout') return logout(value, config);
  if (action === 'remove') return removeAccount(value);
  if (action === 'logs') return readLogs(value);
  return failure(action, 'unknown_action', `未知 action: ${action}`);
}

module.exports = {
  apply(ctx, config) {
    const settings = config && typeof config === 'object' ? config : {};
    ctx.aih.register(RUNTIME_CONTRIBUTION_ID, async (value) => {
      const input = value && typeof value === 'object' ? value : {};
      try {
        return await handleRuntime(input, settings);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        process.stderr.write(`[${PLUGIN_ID}] runtime ${input.kind || 'list'} failed: ${message}\n`);
        return { ok: false, changed: false, message };
      }
    });
    ctx.aih.register(CONTRIBUTION_ID, async (value) => {
      const input = value && typeof value === 'object' ? value : {};
      try {
        return await handle(input, settings);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        process.stderr.write(`[${PLUGIN_ID}] ${input.action || 'describe'} failed: ${message}\n`);
        return failure(String(input.action || 'describe'), 'operation_failed', message);
      }
    });
  },
  // 导出给真实进程级测试使用；插件宿主只调用 apply。
  _internal: { handle, handleRuntime, describe, ACTIONS }
};