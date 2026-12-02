'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  accountPaths,
  accountsRoot
} = require('./paths');
const {
  ensureDir,
  looksLikeSupervisor,
  pathExists,
  readJSON,
  redact,
  stripAnsi,
  tailFile,
  writeJSONAtomic
} = require('./util');

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeAccountId(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (!ACCOUNT_ID_PATTERN.test(text) || text === '.' || text === '..') {
    throw new Error('账号 ID 只能包含字母、数字、点、下划线和短横线，最长 64 个字符');
  }
  return text;
}

function generateAccountId() {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const suffix = Math.random().toString(16).slice(2, 6);
  return `dc-${stamp}-${suffix}`;
}

function decodeJWTPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

// 只返回可以展示/判断的字段，永不返回 token 本身。
async function readIdentity(accountId) {
  const paths = accountPaths(accountId);
  const device = await readJSON(paths.deviceFile);
  if (!device || typeof device !== 'object') {
    return {
      authenticated: false,
      deviceId: '',
      email: '',
      subject: '',
      expiresAt: '',
      expired: false
    };
  }
  const session = device.session && typeof device.session === 'object' ? device.session : {};
  const payload = decodeJWTPayload(session.access_token) || {};
  const expSeconds = Number(payload.exp || 0);
  const expired = expSeconds > 0 ? expSeconds * 1000 <= Date.now() : false;
  return {
    authenticated: Boolean(session.refresh_token || session.access_token),
    deviceId: String(device.deviceId || ''),
    email: String(payload.email || ''),
    subject: String(payload.sub || ''),
    expiresAt: expSeconds > 0 ? new Date(expSeconds * 1000).toISOString() : '',
    expired
  };
}

async function readAccountMeta(accountId) {
  const paths = accountPaths(accountId);
  return (await readJSON(paths.metaFile)) || {};
}

async function writeAccountMeta(accountId, patch) {
  const paths = accountPaths(accountId);
  const existing = (await readJSON(paths.metaFile)) || {};
  const now = new Date().toISOString();
  const next = {
    ...existing,
    ...patch,
    accountId,
    createdAt: existing.createdAt || now,
    updatedAt: now
  };
  await writeJSONAtomic(paths.metaFile, next);
  return next;
}

async function ensureAccount(accountId, displayName = '') {
  const id = normalizeAccountId(accountId);
  const paths = accountPaths(id);
  await ensureDir(paths.root, 0o700);
  await ensureDir(paths.home, 0o700);
  const existing = await readJSON(paths.metaFile);
  if (!existing) {
    await writeAccountMeta(id, { displayName: String(displayName || '').trim() });
  } else if (displayName && String(displayName).trim() !== existing.displayName) {
    await writeAccountMeta(id, { displayName: String(displayName).trim() });
  }
  return id;
}

async function listAccountIds() {
  try {
    const entries = await fsp.readdir(accountsRoot(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && ACCOUNT_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function analyzeLog(text) {
  const clean = stripAnsi(text);
  const marker = clean.lastIndexOf('[supervisor] child started');
  const segment = marker >= 0 ? clean.slice(marker) : clean;
  const ready = /Device ready|Desktop Commander Remote is connected/.test(segment);
  const failedMatch = segment.match(/Device startup failed:[^\n]*|Authorization timeout[^\n]*|Authorization failed[^\n]*/);
  // 只认设备码/验证地址。日志里还有 "Connecting to Remote MCP" 之类的普通 URL，
  // 不能把服务地址误当成登录入口。
  const urls = Array.from(segment.matchAll(/https?:\/\/[^\s"'`]+/g), (match) => match[0].replace(/[.,)]+$/, ''));
  let verificationUri = urls.find((url) => /\/device\b|user_code=/i.test(url)) || '';
  if (!verificationUri) {
    const inline = segment.match(/Verify this device in your browser:\s*\n\s*(https?:\/\/[^\s]+)/i);
    if (inline) verificationUri = inline[1].replace(/[.,)]+$/, '');
  }
  // 设备码优先从授权 URL 的 user_code 取；日志里的 "UNDICI-EHPA" 之类的
  // 警告 token 也符合 WORD-WORD 形状，不能当成用户码。
  let userCode = '';
  const fromUrl = verificationUri.match(/[?&]user_code=([A-Za-z0-9-]+)/i);
  if (fromUrl) userCode = fromUrl[1].toUpperCase();
  if (!userCode) {
    const codeMatch = segment.match(/(?:user\s*code|enter\s+code)[:\s]+([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/i);
    if (codeMatch) userCode = codeMatch[1].toUpperCase();
  }
  const waitingAuth = /Waiting for authorization/i.test(segment) || Boolean(verificationUri);
  return {
    ready,
    failed: Boolean(failedMatch),
    failure: failedMatch ? redact(failedMatch[0]).trim() : '',
    waitingAuth,
    verificationUri,
    userCode
  };
}

async function accountStatus(accountId) {
  const paths = accountPaths(accountId);
  const [meta, identity, status, logText] = await Promise.all([
    readAccountMeta(accountId),
    readIdentity(accountId),
    readJSON(paths.statusFile),
    tailFile(paths.logFile)
  ]);
  const log = analyzeLog(logText);
  const supervisor = status && typeof status === 'object' ? status : {};
  let ready = log.ready;
  if (ready) {
    await fsp.writeFile(paths.readyMarker, `${new Date().toISOString()}\n`, { mode: 0o600 }).catch(() => {});
  } else if (await pathExists(paths.readyMarker)) {
    const marker = await fsp.stat(paths.readyMarker).catch(() => null);
    const since = Date.parse(supervisor.restartedAt || supervisor.startedAt || '') || 0;
    ready = Boolean(marker && marker.mtimeMs >= since);
  }
  const supervisorPid = Number(supervisor.supervisorPid || 0);
  const running = supervisorPid > 0 && await looksLikeSupervisor(supervisorPid, accountId);
  let state = 'not_logged_in';
  if (running && log.failed) {
    state = 'failed';
  } else if (running && ready) {
    state = 'online';
  } else if (running) {
    state = identity.authenticated ? 'starting' : (log.waitingAuth ? 'waiting_auth' : 'starting');
  } else if (supervisor.state === 'failed') {
    state = 'failed';
  } else if (identity.authenticated) {
    state = identity.expired ? 'expired' : 'offline';
  }
  return {
    accountId,
    displayName: String(meta.displayName || identity.email || accountId),
    createdAt: String(meta.createdAt || ''),
    updatedAt: String(meta.updatedAt || ''),
    authenticated: identity.authenticated,
    state,
    running,
    online: running && ready && !log.failed,
    supervisorPid: running ? supervisorPid : 0,
    childPid: running ? Number(supervisor.childPid || 0) || 0 : 0,
    restarts: Number(supervisor.restarts || 0),
    lastExit: supervisor.lastExit || null,
    deviceId: identity.deviceId,
    email: identity.email,
    subject: identity.subject,
    tokenExpiresAt: identity.expiresAt,
    tokenExpired: identity.expired,
    verificationUri: running && !identity.authenticated ? log.verificationUri : '',
    userCode: running && !identity.authenticated ? log.userCode : '',
    failure: log.failure,
    logPath: paths.logFile,
    home: paths.home
  };
}

module.exports = {
  accountStatus,
  analyzeLog,
  ensureAccount,
  generateAccountId,
  listAccountIds,
  normalizeAccountId,
  readAccountMeta,
  readIdentity,
  writeAccountMeta
};