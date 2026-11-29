'use strict';

const fsp = require('node:fs/promises');
const { accountPaths } = require('./paths');
const { ensureDir, sleep } = require('./util');

const STALE_MS = 10 * 60 * 1000;
const WAIT_MS = 15 * 1000;

async function acquireAccountLock(accountId) {
  const file = accountPaths(accountId).lockFile;
  await ensureDir(require('node:path').dirname(file), 0o700);
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await fsp.open(file, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
      await handle.close();
      return async () => {
        await fsp.rm(file, { force: true });
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await fsp.stat(file);
        if (Date.now() - info.mtimeMs > STALE_MS) {
          await fsp.rm(file, { force: true });
          continue;
        }
      } catch {
        // 锁刚释放，重试。
      }
      await sleep(200);
    }
  }
  throw new Error('该账号有另一个操作正在进行，请稍后重试');
}

module.exports = { acquireAccountLock };