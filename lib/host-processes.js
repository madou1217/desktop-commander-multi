'use strict';

// 收纳（adopt）宿主上已经在跑的 Desktop Commander remote。
//
// 现场事实：用户手工执行 `npx @wonderwhy-er/desktop-commander remote` 时，
// npm exec 是进程组 leader，下面依次是 `.bin/desktop-commander remote` 与
// `dist/index.js`（本地 MCP 子进程）。只杀叶子会留下 npm 包装进程，所以按
// 进程组停止，并在动手前核对组 leader 的命令行确实是 desktop-commander。

const { processAlive, redact, runCommand, sleep } = require('./util');

function isRemoteCommand(command) {
  if (typeof command !== 'string' || !command) return false;
  if (!command.includes('desktop-commander')) return false;
  if (command.includes('supervisor.mjs')) return false;
  // 插件自己的 runtime/账号目录不属于“宿主手工进程”。
  if (command.includes('/run/desktop-commander/')) return false;
  // 只匹配 remote 子命令，绝不碰 Claude Desktop 的本地 MCP。
  return /(^|[\s/])desktop-commander(\s|$).*?\bremote\b/.test(command) ||
    /(^|\s)remote(\s|$)/.test(command) && command.includes('desktop-commander');
}

async function listProcessRows() {
  if (process.platform === 'win32') {
    const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*desktop-commander*" } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
    const result = await runCommand(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15000 });
    if (!result.ok || !result.stdout.trim()) return [];
    let decoded;
    try { decoded = JSON.parse(result.stdout); } catch { return []; }
    const items = Array.isArray(decoded) ? decoded : [decoded];
    return items.map((item) => ({
      pid: Number(item.ProcessId || 0),
      pgid: 0,
      ppid: Number(item.ParentProcessId || 0),
      command: String(item.CommandLine || '')
    })).filter((row) => row.pid > 0);
  }
  const result = await runCommand(['ps', '-axo', 'pid=,ppid=,pgid=,command='], { timeoutMs: 10000 });
  if (!result.ok) return [];
  return result.stdout.split(/\r?\n/).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) return null;
    return { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] };
  }).filter(Boolean);
}

async function groupLeaderCommand(pgid) {
  if (process.platform === 'win32' || !pgid) return '';
  const result = await runCommand(['ps', '-p', String(pgid), '-o', 'command='], { timeoutMs: 5000 });
  return result.ok ? result.stdout.trim() : '';
}

// stopHostRemoteProcesses 停止宿主上手跑的 remote 进程树；返回实际停止的 PID。
// 调用方必须先确认用户已同意（adopt confirmed=true），这里不再二次确认。
async function stopHostRemoteProcesses() {
  const rows = await listProcessRows();
  const targets = rows.filter((row) => isRemoteCommand(row.command));
  if (!targets.length) return { stopped: [], errors: [] };

  const stopped = [];
  const errors = [];
  for (const row of targets) {
    if (row.pgid > 1 && row.pgid !== process.pid) {
      const leader = await groupLeaderCommand(row.pgid);
      if (!isRemoteCommand(leader)) {
        // 组 leader 被复用或不是我们的进程：退化为按 PID 停止，宁可少杀。
        try {
          process.kill(row.pid, 'SIGTERM');
          stopped.push({ pid: row.pid, command: redact(row.command) });
        } catch (error) {
          errors.push(`停止 PID ${row.pid} 失败：${error.message}`);
        }
        continue;
      }
      if (stopped.some((item) => item.pgid === row.pgid)) continue;
      try {
        process.kill(-row.pgid, 'SIGTERM');
        stopped.push({ pgid: row.pgid, leader: redact(leader) });
      } catch (error) {
        errors.push(`停止进程组 ${row.pgid} 失败：${error.message}`);
      }
      continue;
    }
    try {
      process.kill(row.pid, 'SIGTERM');
      stopped.push({ pid: row.pid, command: redact(row.command) });
    } catch (error) {
      errors.push(`停止 PID ${row.pid} 失败：${error.message}`);
    }
  }

  // 等进程真正退出；remote 需要时间把设备标记 offline 并写完 device.json。
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && targets.some((row) => processAlive(row.pid))) {
    await sleep(300);
  }
  for (const row of targets) {
    if (!processAlive(row.pid)) continue;
    if (row.pgid > 1 && row.pgid !== process.pid) {
      const leader = await groupLeaderCommand(row.pgid);
      if (leader && isRemoteCommand(leader)) {
        try {
          process.kill(-row.pgid, 'SIGKILL');
          errors.push(`进程组 ${row.pgid} 未在 15 秒内退出，已发送 SIGKILL`);
        } catch { /* 已退出 */ }
        continue;
      }
    }
    try {
      process.kill(row.pid, 'SIGKILL');
      errors.push(`PID ${row.pid} 未在 15 秒内退出，已发送 SIGKILL`);
    } catch { /* 已退出 */ }
  }
  const survivors = targets.filter((row) => processAlive(row.pid));
  if (survivors.length) {
    errors.push(`仍有 ${survivors.length} 个 remote 进程存活：${survivors.map((row) => row.pid).join(', ')}`);
  }
  return { stopped, errors };
}

module.exports = { isRemoteCommand, stopHostRemoteProcesses, listProcessRows };