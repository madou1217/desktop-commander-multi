# Desktop Commander Remote 多账号：身份存储与插件实现

日期：2026-11-29
插件 ID：`desktop-commander.multi`
贡献项：`desktop-commander.multi.command`（`command@1`）

## 1. 上游身份存储（@wonderwhy-er/desktop-commander 0.3.4 实测）

包内 `dist/remote-device/remote-utils.js` 直接写死：

```js
export function getRemoteDeviceConfigDirectory(home = os.homedir()) {
  return path.join(home, `.desktop-commander-device${suffix}`);
}
export function getRemoteDeviceConfigPath(home = os.homedir()) {
  return path.join(getRemoteDeviceConfigDirectory(home), "device.json");
}
```

`dist/remote-device/device.js` 的读写：

| 文件 | 作用 |
|---|---|
| `.desktop-commander-device/device.json` | `deviceId`、`authContext`（MCP/Supabase origin）、`session.access_token`、`session.refresh_token`；0600 |
| `.desktop-commander-device/.mqtt/` | MQTT 客户端证书/身份；由 `mqtt-enrollment.js` 写入 |
| `.desktop-commander-device/remote-<day>.log` | 设备运行日志 |

`device.json` 里的 Supabase session 决定“当前设备属于哪个账号”；JWT payload 的
`email`/`sub` 可直接展示，token 本身从不外传。

非身份状态在另一处，`dist/config.js`：

```js
const CONFIG_DIR = path.join(os.homedir(), '.claude-server-commander');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
```

包括 `config.json`、`claude_tool_call.log`、`tool-history.jsonl`；`utils/fuzzySearchLogger.js`
另用 `.claude-server-commander-logs`。这些是共享设置与历史，不是 remote 身份。

结论：**只要让每个账号看到不同的 `${HOME}/.desktop-commander-device`，其余 HOME
内容共享，就能在同一台机器上同时登录多个 Desktop Commander 账号**。

## 2. 隔离模型

每个账号 `<AIH_HOME>/run/desktop-commander/accounts/<accountId>/`：

```
home/                              # fake HOME
  .desktop-commander-device/       # 账号私有（真实目录）
    device.json
    .mqtt/
    remote-<day>.log
  .claude-server-commander -> ~/.claude-server-commander
  .claude-server-commander-logs -> ~/.claude-server-commander-logs
  .npm -> ~/.npm
  .cache -> ~/.cache
  Library -> ~/Library            # macOS
  ...                              # 其它白名单条目
remote.log                         # 监督进程与子进程输出
status.json                        # supervisor 状态
supervisor.pid                     # PID + 账号标记
meta.json                          # displayName / createdAt
```

包只装一份：`<AIH_HOME>/run/desktop-commander/runtime/node_modules/...`。
所有账号执行同一个 `dist/index.js remote`。

## 3. 插件动作

`aih plugin call desktop-commander.multi.command --value-json '{...}'`

| action | 作用 |
|---|---|
| `describe` | 返回身份路径、共享路径、共享安装版本 |
| `install` | 共享 npm 安装（首次约 1-2 分钟） |
| `list` / `status` | 账号状态、邮箱、deviceId、token 过期时间 |
| `adopt` | 收纳宿主已有身份：停止手工 remote、复制 `device.json`/`.mqtt`、源目录移入账号备份、插件接管启动 |
| `login` | 启动设备码授权，返回 `verificationUri` / `userCode` |
| `poll` | 查看授权是否完成 |
| `start` / `stop` / `restart` | 启停单账号监督进程 |
| `logout` | 停进程并执行上游 `remote --logout` |
| `remove` | 停止并删除账号目录（必须 `confirmed=true`） |
| `logs` | 返回脱敏后的日志尾部 |

进程模型：每个账号一个 detached `supervisor.mjs`，持有 remote 子进程；插件宿主
重启不影响它。停止用进程组 SIGTERM，覆盖 remote 及其本地 MCP 子进程。PID 复用
保护依赖命令行里的 `supervisor.mjs` 与 `--account <id>`。


## 3.1 代理

配置 `proxyUrl` 后：

- remote 子进程拿到 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY` 和
  `NODE_USE_ENV_PROXY=1`，Node fetch/Supabase 走代理；
- `login` 在 macOS 上把系统 HTTP/HTTPS 代理临时指向该入口，授权页（Google）
  因此走代理；`proxy-watch.mjs` 在 device.json 出现、监督进程退出或超时后恢复
  原系统设置。

真机验证：`http://127.0.0.1:6152`（AIH 代理服务，美国出口）Google `204`；
临时系统代理的写入、授权后恢复、监督进程退出后恢复均已实测。

## 4. 安全与边界

- 不返回 access/refresh token；日志统一抹掉 JWT、Bearer、token 字段。
- `accountId` 只允许 `[A-Za-z0-9._-]`，防止路径穿越。
- 停止前核对进程命令行，不按裸 PID 杀进程。
- 插件状态写入 `<AIH_HOME>/run/desktop-commander`，属于运行时数据，不是源码树副本。
- 网络只访问 npm registry 与 Desktop Commander 官方域名。

## 5. 宿主侧修正

安装目录形式的插件时，CLI 先打包再上传；原 `pluginPrepareLocalPackage` 没有把
宿主 Node 版本传给 `BuildArtifact`，导致带 `engines.node` 的插件在本地预检阶段
误报 `plugin_node_incompatible`。已在该调用点传入 `pluginNodeVersion()`。

`aih plugin call` 原使用管理面 10 秒客户端预算；设备码登录、共享安装、远端登出
都会超过。现为 `call` 单独提供默认 120 秒预算，并支持
`--timeout <秒>` / `--timeout-ms <毫秒>`。

## 6. 真机验证（2026-11-29）

在 `AIH_HOME=/private/tmp/aih-dc/server-home` 启动当前源码构建的 `aih-server`，
完成以下链路：

1. `aih plugin install plugins/desktop-commander-multi` → 成功，指纹
   `2167f0b8…`。
2. `aih plugin enable … --accept-permissions` → `state=active`。
3. `install` → 共享安装 0.3.4 到 `run/desktop-commander/runtime`（约 90 秒）。
4. `login accountId=aih-probe` → 返回真实
   `https://mcp.desktopcommander.app/device/verify?user_code=5MNN-2XDZ`。
5. `poll` → `pending`；`stop` → `running=false`，无残留 supervisor。
6. 同时 `login multi-a` 与 `login multi-b`，`list` 同时显示两个
   `waiting_auth`，supervisor PID 7050 / 7503，HOME 分别为
   `accounts/multi-a/home` 与 `accounts/multi-b/home`；两个
   `.desktop-commander-device` 都是账号内真实目录。
7. fake HOME 检查：`.claude-server-commander`、`Library`、`.npm`、`.cache`
   均指向宿主 HOME；只有 `.desktop-commander-device` 留在账号内。
8. 日志脱敏：JWT、`Authorization: Bearer`、`access_token=` 均变为 `<redacted>`。

未完成的真机项：两个真实 Desktop Commander 账号的“同时 online”需要第二份真实
账号授权；当前机器只采集到一份真实 `device.json`，因此双账号验证停在
`waiting_auth` 与进程/HOME 隔离层面。