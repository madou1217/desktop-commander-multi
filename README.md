# Desktop Commander Remote 多账号插件

Plugin ID：`desktop-commander.multi`（唯一身份）；Contribution ID：
`desktop-commander.multi.command`（`command@1`）。

插件名可以重复，但 AIH 以 `pluginId` 识别插件、以 `contributionId` 调用入口。

## 1. 为什么需要它

`npx @wonderwhy-er/desktop-commander@latest remote` 一次只能让一台机器以一个
Desktop Commander 账号上线：身份被写死在同一份
`~/.desktop-commander-device/device.json` 里。第二份进程会复用同一设备身份，
互相顶掉。

本插件把“共享的东西”和“身份”分开：

| 内容 | 位置 | 策略 |
|---|---|---|
| remote 设备身份（deviceId + Supabase session） | `${HOME}/.desktop-commander-device/device.json` | **每账号私有** |
| MQTT 客户端证书 | `${HOME}/.desktop-commander-device/.mqtt/` | **每账号私有** |
| remote 运行日志 | 账号目录 `remote.log` | **每账号私有** |
| Desktop Commander 设置、工具历史 | `${HOME}/.claude-server-commander/` | 全部账号共享（链回宿主） |
| fuzzy 日志 | `${HOME}/.claude-server-commander-logs/` | 共享 |
| npm / 包缓存 / Puppeteer | `${HOME}/.npm`、`${HOME}/.cache` | 共享 |
| 其它 CLI 登录态（Claude/Codex/Gemini…） | 宿主 HOME | 共享（同一系统用户） |
| desktop-commander 包 | `<AIH_HOME>/run/desktop-commander/runtime/` | 全局只装一份 |

实现方式：每个账号一个 fake HOME。除了 `.desktop-commander-device`，其余白名单
目录/文件都用符号链接指回宿主 HOME。因此命令看到的文件系统、设置、缓存和宿主
完全一致，只有 remote 身份不同。

## 2. 安装与启用

```bash
# 本地包
aih plugin install https://github.com/madou1217/desktop-commander-multi/releases/download/v1.1.7/desktop-commander-multi-1.1.7.aih-plugin

# GitHub Release
# aih plugin install https://github.com/madou1217/desktop-commander-multi/releases/download/v1.1.7/desktop-commander-multi-1.1.7.aih-plugin
aih plugin list
aih plugin enable desktop-commander.multi --config-json '{"desktopCommanderVersion":"0.3.4"}' --accept-permissions
```

插件第一次执行 `install`/`login`/`start` 时会把
`@wonderwhy-er/desktop-commander` 安装到
`~/.ai_home/run/desktop-commander/runtime/`，只装一次。

如果 AIH 数据根不是默认的 `~/.ai_home`（例如多实例测试），必须显式设置
`stateRoot`，因为插件宿主不继承 `AIH_HOME_DIR`：

```bash
aih plugin enable desktop-commander.multi \
  --config-json '{"stateRoot":"/data/aih-home/run/desktop-commander"}' --accept-permissions
```

如果本机已有 npx 缓存，可复用而不重新下载：

```bash
aih plugin enable desktop-commander.multi \
  --config-json '{"packageDir":"/Users/me/.npm/_npx/4b4c857f6efdfb61/node_modules/@wonderwhy-er/desktop-commander"}'
```

## 3. 管理命令

所有动作都走同一个 `command` 贡献项；`aih plugin call` 是唯一调度入口。
`call` 默认等待 120 秒；首次共享安装（约 1-2 分钟）建议加 `--timeout 900`。
登录 URL 通常 2 秒内返回，之后的授权由 `poll` 查看。

```bash
# 查看插件事实：身份路径、共享路径、共享安装版本
aih plugin call desktop-commander.multi.command --value-json '{"action":"describe"}'

# 预装共享包（可选）
aih plugin call desktop-commander.multi.command --value-json '{"action":"install"}' --timeout 900

# 收纳宿主上已经在用的账号（会先停掉手工 npx remote 进程）
aih plugin call desktop-commander.multi.command \
  --value-json '{"action":"adopt","accountId":"primary","confirmed":true}'

# 新增第二个账号：启动设备码登录，返回 verificationUri / userCode
aih plugin call desktop-commander.multi.command \
  --value-json '{"action":"login","accountId":"gmail-main"}'

# 轮询登录结果
aih plugin call desktop-commander.multi.command \
  --value-json '{"action":"poll","accountId":"gmail-main"}'

# 启动 / 停止 / 重启
aih plugin call desktop-commander.multi.command --value-json '{"action":"start","accountId":"gmail-main"}'
aih plugin call desktop-commander.multi.command --value-json '{"action":"stop","accountId":"gmail-main"}'
aih plugin call desktop-commander.multi.command --value-json '{"action":"restart","accountId":"gmail-main"}'

# 列表 / 详情 / 日志
aih plugin call desktop-commander.multi.command --value-json '{"action":"list"}'
aih plugin call desktop-commander.multi.command --value-json '{"action":"status","accountId":"gmail-main"}'
aih plugin call desktop-commander.multi.command --value-json '{"action":"logs","accountId":"gmail-main","lines":120}'

# 退出登录（保留账号目录）
aih plugin call desktop-commander.multi.command --value-json '{"action":"logout","accountId":"gmail-main"}'

# 删除账号（含 device.json / .mqtt，必须明确确认）
aih plugin call desktop-commander.multi.command \
  --value-json '{"action":"remove","accountId":"gmail-main","confirmed":true}'
```

`login` 不带 `accountId` 时会生成 `dc-<时间>-<随机>`。登录成功后
`displayName` 自动取 session 里的邮箱。

同一个账号可以同时登录多个不同的 Desktop Commander 账号：它们各自有独立
`device.json` 与 MQTT 证书，互不影响；共享本地设置与缓存。


## 3.1 代理配置（登录自动使用）

插件配置里的 `proxyUrl` 会同时用于两处：

1. remote 子进程：注入 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`，
   并设置 `NODE_USE_ENV_PROXY=1`，让 Node fetch / Supabase 也走代理；
2. 登录浏览器：macOS 上临时把系统 HTTP/HTTPS 代理指向同一入口，授权完成、
   监督进程退出或超时后自动恢复原设置。

```bash
aih plugin enable desktop-commander.multi \
  --config-json '{
    "desktopCommanderVersion":"0.3.4",
    "proxyUrl":"http://127.0.0.1:6152",
    "loginSystemProxy":true,
    "systemProxyService":"Wi-Fi"
  }' --accept-permissions
```

| 配置 | 默认 | 说明 |
|---|---|---|
| `proxyUrl` | 空 | HTTP 代理；为空则完全不使用代理 |
| `proxyFallback` | `true` | 启动/登出前探测代理；CONNECT 失败时本次直连并给出警告 |
| `proxyProbeTimeoutMs` | `4000` | 代理 CONNECT 探测超时（毫秒） |
| `proxyBypass` | `127.0.0.1,localhost,::1` | `NO_PROXY` 与系统代理绕过列表 |
| `loginSystemProxy` | `true` | 登录时临时接管系统代理 |
| `systemProxyService` | `Wi-Fi` | `networksetup -listallnetworkservices` 中的名称 |
| `systemProxyForce` | `false` | 已有其它系统代理时也强制接管 |
| `loginProxyTimeoutMs` | `900000` | 授权等待上限，超时自动恢复 |

系统代理的写入/恢复由 detached `proxy-watch.mjs` 负责：即使插件宿主重启，
授权成功或 15 分钟超时后也会恢复，不会长期占用系统代理。

代理入口失效时（例如上游租约断开导致 `CONNECT` 直接返回 403），启动、登录和
登出都会先做一次隧道探测；探测失败则本次直连并在结果里带回原因，避免只看到
`fetch failed`。需要严格固定出口时把 `proxyFallback` 设为 `false`。

## 3.2 WebUI 添加账号

「开发工具 → 应用与集成 → 插件与资源 → AIH 能力插件」选择
`desktop-commander · multi`，点「管理实例」后右上角的「添加账号」会新建独立
账号并启动设备码登录；弹窗给出授权地址与用户码，完成后点「我已授权，刷新状态」
即可看到 online。

## 4. 状态含义

| state | 含义 |
|---|---|
| `online` | 监督进程存活，本轮日志已出现 `Device ready` |
| `starting` | 进程存活，尚未注册完成 |
| `waiting_auth` | 进程存活，正在等待浏览器设备码授权 |
| `offline` | 已登录，但进程未运行 |
| `expired` | device.json 里的 access token 已过期（refresh token 仍可能可用） |
| `not_logged_in` | 账号目录存在，但没有 device.json |
| `failed` | 启动失败或连续重启达到上限 |
| `stopped` | 监督进程主动停止 |

返回里只包含邮箱、deviceId、过期时间；**任何 token 都不会返回**。

## 5. 进程模型

- 每个账号一个 detached 监督进程（`supervisor.mjs`），它持有
  `node <package>/dist/index.js remote` 子进程。
- 插件宿主重启、插件代次切换不会杀死 remote 进程。
- 子进程崩溃时监督进程指数退避重启；默认最多 20 次。
- 停止时向监督进程所在进程组发 SIGTERM，确保 remote 与它拉起的本地 MCP
  子进程一起退出。
- PID 复用保护：停止前核对命令行里同时包含 `supervisor.mjs` 与
  `--account <id>`，不会误杀无关进程。

## 6. 测试要点

真实机器验证（不新增测试文件）：

1. `install` 后 `<AIH_HOME>/run/desktop-commander/runtime` 只有一份包。
2. 两个账号的 fake HOME 内 `.desktop-commander-device` 是真实目录，
   `.claude-server-commander` 是指向宿主 HOME 的符号链接。
3. 两个账号同时 `start`，两个 `device.json` 的 deviceId 不同，`list` 同时显示
   online。
4. `stop` 一个账号不影响另一个；进程组内无残留。
5. `logout` 只清该账号的 device.json，不触碰另一账号。
6. `logs` 返回内容里没有 JWT / refresh token。