# hapi × ZCode 项目全览

> 一个把 **ZCode** 变成 hapi 一等公民 flavor、再用 **Tailscale + 自建 DERP + VPS caddy** 打出公网远程控制链路的完整工程。两条主线:**代码侧**(ZCode flavor,PR #2864)与**基础设施侧**(P4 部署)。
>
> 与 [`ZCODE_FLAVOR_PLAN.md`](./ZCODE_FLAVOR_PLAN.md)(方案 + review + ZCode Protocol ground-truth 参考)并列。最后更新:2026-12-11。

---

## 1. 项目定位

**hapi**(tiann/KernelSU 作者)= AI 编码代理的远程控制 App:

```
Clients (Web/PWA · iOS · Android · Telegram)
        │  Socket.IO / SSE / REST
        ▼
   ┌─────────────────────────────────┐
   │  Hub  (port 3006)               │  SQLite + Socket.IO + SSE + REST
   │  会话编排 · 权限审批 · 消息中继    │
   └─────────────────────────────────┘
        ▲│▼  JSON-RPC over stdio
   hapi CLI (flavor 包装 agent)
        ▲│▼
   agent app-server (Claude/Codex/Cursor/OpenCode/Pi/DSH/Antigravity/**ZCode**)
```

**本项目目标**:① 让 ZCode 成为 hapi 的第 N 个 flavor(远程操控 ZCode 会话);② 用 Tailscale 组网 + 阿里云 VPS 自建 DERP 中继 + caddy 公网入口,实现**手机随时随地远程控制 ZCode**。

---

## 2. 代码侧 — ZCode Flavor(PR #2864)

### ZCode Protocol(探针实测)
双向 JSON-RPC over stdio,换行分隔 JSON,**无 `jsonrpc` 字段**。

| 方向 | 方法 |
|---|---|
| client→server | `session/create\|send\|subscribe\|resume\|stop\|list\|usage\|setMode\|setModel\|setThoughtLevel` |
| server→client(须应答) | `interaction/requestPermission\|requestUserInput\|requestOfficialMcpAuthHeaders`、`session/requestRuntimePreferences`、`session/readReplyLanguage` |
| 事件 | `session/event`(reasoning/text delta、9 段工具生命周期、turn-end)、`state.updated`、`computer-use/operation-event`、`session/lifecycle/changed` |

### 新增文件(`cli/src/zcode/`)
| 文件 | 行 | 职责 |
|---|---|---|
| `types.ts` | 278 | 协议类型 + zod schema |
| `zcodeTransport.ts` | 246 | 双向 JSON-RPC 传输(request 关联 + respond) |
| `zcodeEventConverter.ts` | 119 | session/event → AgentMessage |
| `zcodePermissionConverter.ts` | 106 | 权限请求映射(**审批回显 option.response**) |
| `utils/zcodeBackend.ts` | 387 | `ZCodeSdkBackend`(AgentBackend 实现) |
| `utils/config.ts` | 63 | `resolveZcodeLaunch()`(HAPI_ZCODE_PATH→PATH→bundled zcode.cjs) |
| `session.ts` / `zcodeRemoteLauncher.ts` / `loop.ts` / `runZcode.ts` | 90/333/61/194 | 会话·远程启动器·循环·引导 |
| `commands/zcode.ts` | 33 | `hapi zcode` 命令 |

**Touched**:`shared/src/{flavors,schemas,sessionSummary}.ts` + `cli/src/commands/{registry,resume}.ts` + `agentLaunchCommand.ts`。

### 冷驱逐两层修复(实测发现,非臆测)
- **Layer 1 — 闲置卸载**:会话 idle 后 `session/send` 报 `-32004 runtimeNotReady` → `prompt()` 捕获 → `session/resume` 重试。
- **Layer 2 — 冷驱逐删库**:创建但从未 prompt 的会话 ~15-20min 后被**从 DB 删除** → resume 报 "Session not found" → 回退 `session/create` **重建** + `onSessionRecreated` 同步新 id。

### 测试 & PR
**53 tests**(transport 16 / event 16 / permission 9 / backend 11 / 集成 1)+ `tsc --noEmit` clean。
**PR #2864**:24 files,**+3470 / −2**,MERGEABLE。

---

## 3. 基础设施侧 — P4 部署

### 机器地图
| 节点 | tailnet IP | 公网 | 角色 |
|---|---|---|---|
| **zealotq-master** | 100.88.107.112 | — | Hub 宿主 + 编译机 + CLI 控制端 |
| **aliyun-heyuan** (VPS) | 100.121.145.48 | 47.115.228.69 | DERP 中继 + caddy 公网入口 |

### zealotq-master
- **systemd `hapi-hub.service`**:`bun src/index.ts hub`,`HAPI_LISTEN_HOST=0.0.0.0`,`HAPI_PUBLIC_URL=https://hapi.aimi-lab.top:8443`,linger=yes
- **web 构建**:`cd web && bun run build`(否则 503 "Mini App is not built")
- **tailscale serve**:`443 → 127.0.0.1:3006`
- **工具链**:Go 1.27.5(`~/local/go`)+ xcaddy v0.4.7(24 核编译 caddy)+ aliyun CLI v3.6.1 + ve CLI 2.0.6

### aliyun-heyuan VPS(Ubuntu 22.04.5,2 核/1.7GB)
- **derper**:`derp.aimi-lab.top`,`:443`(DERP)+ `:8080`(http-port,原 80 腾给 caddy)+ STUN `:3478`,region 900 self-derp,autocert LE 证书
- **caddy**(自编译 v2.11.9 + volcengine 插件):`:8443` 反代 → `100.88.107.112:3006`,`:80` ACME 挑战
- **安全组** `sg-f8zfjjx3g0mz7bgbul4i`:22/80/443/3478/8443/41641
- **SSH 破局**:云助手 agent 死(10-24 起)→ `ModifyInstanceAttribute --UserData`(cloud-config 注公钥)+ RebootInstance → root 免密
- **DNS 持久化**:netplan `99-dns.yaml`(eth0 → 公共 223.5.5.5/8.8.8.8,`use-dns:false`)
- **apt 源**:`mirrors.cloud.aliyuncs.com`(内网,不可达)→ `mirrors.aliyun.com`(公共)

### DNS(火山引擎云解析,zone `aimi-lab.top`,ZID 250428)
| 记录 | 类型 | 值 |
|---|---|---|
| `derp` | A | 47.115.228.69 |
| `hapi` | A | 47.115.228.69 |
| `@` | TXT×2 / MX×3 | feishu 验证 + SPF + 邮件 |

---

## 4. 双入口(都已验证 200)

```
手机 PWA ──┬─→ https://hapi.aimi-lab.top:8443   (公网:VPS caddy → tailnet → hub)
           └─→ https://zealotq-master.tail0ad71c.ts.net  (tailnet:serve → hub)
```
公网证书:Let's Encrypt production(YE1),**2026-12-10 → 2027-03-10**,caddy DNS-01 自动续期。

---

## 5. 调试金矿(挖出的根因)

| # | 根因 | 解法 |
|---|---|---|
| 1 | **权限审批**回 `{optionId}` 失败 | 回显 **option.response 对象**(`{decision,reason}`) |
| 2 | **冷驱逐**两层 | resume 重试 + session/create 重建 |
| 3 | Web 503 | `bun run build` + hub 重启(findWebappDistDir 启动缓存) |
| 4 | **VPC 内网段 100.100.x.x 不可达** | 云助手 ClientNetworkBlocked + apt 镜像 + 内网 DNS 全断;网关通/tailnet 通/公共网通,唯内网 anycast 段黑洞(阿里云侧)→ 公共 DNS + 公共镜像绕过 |
| 5 | **libdns/volcengine zone bug** | AppendRecords 硬编码 `volcRecord(rec,"",zid)` 丢 zone → TXT 落 apex;补丁传 `zone` |
| 6 | **caddy staging 横跳 + order-pending 竞态** | 清 staging storage + 重启回 production + 复用已 valid authz |
| 7 | **caddy 默认配置坑** | apt postinst 已 start caddy;`enable --now` 对 active 服务 no-op → 必须 `restart` |
| 8 | **derper 占 80+443** | 443 不 offer acme-tls/1 → http-port 挪 8080,腾 80 给 caddy |

---

## 6. 凭据/密钥地图(权威存储 = ov privacy 库)

| target | 字段 | 用途 |
|---|---|---|
| `volcengine` | access_key_id/secret、username、account_id、console_url、password、note | ve CLI(DNS-01 + 云解析)+ 控制台 |
| `github` | pat | gh CLI / PR #2864 |
| `ssh-ed25519` | private_key | master→各机免密 |
| hub access token | (256-bit) | PWA 登录(待入隐私库) |

取用:`privacy_tree` 列目标 → `privacy_resolve` 传引用取值。

---

## 7. 状态 & 路线图

| 阶段 | 内容 | 状态 |
|---|---|---|
| **P0-P1** | 协议后端(transport/converters/backend) | ✅ |
| **P2-P3** | flavor 注册 + 运行时 wiring | ✅ |
| **实测** | hub round-trip(pong1-5)+ 冷驱逐重建 | ✅ |
| **PR** | #2864(24 files +3470) | ✅ MERGEABLE |
| **P4-A** | master:systemd hub + serve + web build | ✅ |
| **P4-B** | VPS:derper 腾口 + caddy + DNS-01 证书 + 公网入口 | ✅ |
| **Toolkit** | 火山引擎 6 技能 + ve CLI | ✅ |
| **P5** | 本地 handoff(`zcode tui --resume` 交接 + space-to-switch 接线) | ✅ 代码完成(见 §10 caveat) |
| **C₀** | ZCode 桌面**原生 WebRemoteControl** 手机遥控(见 §11) | ✅ 已验证(asar 解剖 + QR 配对实测) |
| **C/D** | 手机 PWA 登录 + passkey + 双入口验证 | ⏳ 遗留 |
| **P6** | steering / usage / subagents / todos / fork / compact / wire 镜像 | 🔜 下一站 |

---

## 8. 常用命令速查

```bash
# ZCode flavor
hapi zcode                                    # 启动远程 ZCode 会话
HAPI_ZCODE_INTEGRATION=1 vitest run src/zcode/zcodeBackend.integration.test.ts  # 集成测试

# Hub(master)
systemctl --user status hapi-hub.service
curl -X POST localhost:3006/api/sessions/:id/messages -d '{"text":"...","localId":"..."}'

# VPS
ssh root@100.121.145.48                       # 免密(user-data 注入)
systemctl status derper caddy                 # 中继 + 反代
journalctl -u caddy -f                        # 证书/反代日志

# 火山引擎 DNS
ve sts GetCallerIdentity
ve dns ListRecords --ZID 250428
ve dns CreateRecord --ZID 250428 --Host hapi --Type A --Line default --TTL 600 --Value 47.115.228.69

# caddy 自编译(master)
xcaddy build v2.11.9 --with github.com/caddy-dns/volcengine \
  --replace github.com/libdns/volcengine=~/local/libdns-volcengine --output /tmp/caddy-volc2
```

---

## 9. 关键路径/资产清单

| 资产 | 位置 |
|---|---|
| ZCode flavor 源码 | `hapi/cli/src/zcode/` |
| 方案 + 协议参考 | `hapi/ZCODE_FLAVOR_PLAN.md` |
| 本全览 | `hapi/PROJECT_OVERVIEW.md` |
| Hub systemd unit | `~/.config/systemd/user/hapi-hub.service`(master) |
| Caddyfile | `/etc/caddy/Caddyfile`(VPS) |
| derper unit | `/etc/systemd/system/derper.service`(VPS) |
| netplan DNS drop-in | `/etc/netplan/99-dns.yaml`(VPS) |
| caddy stock 备份 | `/usr/bin/caddy.stock`(VPS) |
| 补丁版 libdns/volcengine | `~/local/libdns-volcengine`(master) |
| 自编译 caddy 二进制 | `/tmp/caddy-volc2`(master)→ `/usr/bin/caddy`(VPS) |
| P5 本地 handoff | `hapi/cli/src/zcode/zcodeLocal.ts` + `zcodeLocalLauncher.ts` + 测试 |

---

## 10. P5 本地 handoff(细节 + caveat)

### 实现(grok 参照,6 文件)
| 文件 | 内容 |
|---|---|
| `zcodeLocal.ts` | `buildZcodeLocalArgs`:`tui` + `--resume <sess_id>`(有会话)/ `--continue`(无)+ `--mode`(PermissionMode→ZCode 映射:default→build、acceptEdits→edit、plan→plan、yolo→yolo、autoReview→guarded,与远端 MODE_MAP 同源);`zcodeLocal`:`resolveZcodeLaunch()` → `spawnWithTerminalGuard`(stdio 直通,TUI 接管终端,abort 杀进程树) |
| `zcodeLocalLauncher.ts` | `BaseLocalLauncher` 包装:`launch`→zcodeLocal;queue 来消息/Abort/Switch RPC → 'switch' 弹回远程;TUI 自然退出 → 'exit' |
| `session.ts` | +`startingMode` 字段(驱动 local-launch 失败策略:getLocalLaunchExitReason) |
| `loop.ts` | runLocal stub(弹回远程)→ `zcodeLocalLauncher`;`mode: startingMode`(去掉硬编码 remote) |
| `zcodeRemoteLauncher.ts` | launch() 补 `onSwitchToLocal: () => this.handleSwitchRequest()` —— 远程显示里**双击空格**接进 handoff(createDisplay 的 `...context` 透传) |
| `zcodeLocal.test.ts` | 10 测试:resume/continue 回退、5 种 mode 映射、无 --model、tui Leading |

**验证**:`tsc --noEmit` exit 0 + vitest src/zcode **62 passed | 1 skipped**(integration 门控)。

### 交接机制
```
远程模式(hapi zcode)──双击空格──→ onSwitchToLocal → requestExit('switch')
  → loopBase mode='local' → zcodeLocalLauncher → zcode tui --resume <sess_id>
  → TUI 直通终端(共享会话库,本地操作)
  → 手机来消息(queue.setOnMessage)→ doSwitch → 杀 TUI → 'switch' → 回远程(app-server loadSession 接上)
```
ZCode TUI 与 app-server **共享持久化会话库** → handoff 无需 kimi 式 wire 镜像(切回远程时 loadSession 自然接续)。镜像留 P6 可选。

### ⚠️ TUI runtime caveat(环境形态,非代码 bug)
`zcode tui` 的 **@zcode/tui 是私有 SEA asset**(`zcode-tui-runtime/node_modules/@zcode/tui/dist/index.js`):
- `loadTuiRuntime`:`isSea()` 真 → 从 SEA blob 提取到 `~/.cache/zcode/sea-assets/0.18.4/<target>/<hash>/`;假 → 裸 `import("@zcode/tui")`
- master 的 ZCode 是**桌面 app 形态**:node-bundle `zcode.cjs`(非 SEA,app-server works)+ Electron `ZCode/zcode`(219M GUI)
- **实测**:npmjs 无 @zcode/tui/@zcode/cli(404 私有包)、全盘无 sea-assets 缓存、Electron 二进制的 NODE_SEA_BLOB 只是 node 常量字符串(障眼法)、无独立 SEA CLI ELF
- **结论**:handoff 的 TUI 在**装了 SEA `zcode` CLI 的机器**上生效(resolveZcodeLaunch 命中 PATH → isSea → 提取);master 暂降级(远程遥控全程不受影响)
- **救活路径**:ZCode 发行版的 SEA CLI 装到 PATH,或 HAPI_ZCODE_PATH 指向它

---

## 11. ZCode 桌面解剖 + 原生 WebRemoteControl(C₀,已验证)

> 素材:`~/.local/opt/zcode-extract/opt/ZCode/resources/orig/app.asar`(405MB,v4.2.0,Linux)。
> asar 解析法:header JSON 在 offset 16,长度 `readUInt32LE(12)`,数据基址 `16+len`。

### 桌面架构
```
out/renderer(2859+ chunks React SPA:lexical/xterm/radix/ACP SDK/MCP SDK)
  │ window.zcode 预加载桥(157 方法 / 96 IPC channels)
  ▼
out/main(WebRemoteControlManager、设备存储、updater、deep-link)
  ▼
out/host(spawn `app-server --stdio --prepare-storage`,presentationSurface:"desktop")
  ▲│▼ 同一个 ZCode Protocol —— hapi flavor 包的也是它(--surface terminal)
```

### 原生 WebRemoteControl(relay-V2)
- **URL 推导**(chunk-HB6RLGT7 `Tf()`):web 客户端 `${origin}/remote/v4`,中继 `wss://<host>/api/v1/remote/ws2`;origin = 登录 endpoint(**zcode.z.ai**)
- **流程**:桌面用 JWT 向云中继注册设备(持久化 `~/.zcode/v2/setting.json` → `webRemoteControlRelayV2Device{deviceSid,userId,endpointOrigin}`)→ QR 配对 → 手机开 `/remote/v4` → `bindRemoteWorkspaceSessionContext` 把窗口 renderer 桥给手机(**活镜像原生 UI**,非协议重实现)
- **Linux 入口**:侧边栏顶栏小图标(tooltip「移动端远程控制」,i18n key `webRemoteControl.trigger`)。门控链 `kOt enabled={props.webRemoteControlFeatureEnabled}`——入口不传 → 解构默认 `DOt=true`;trigger 渲染条件 `isDesktop && workspacePath`(入口 `isDesktop:!0`,开着工作区即显)。**不是设置菜单项,容易漏看**
- **自托管开关(env)**:`ZCODE_WEB_REMOTE_CONTROL_URL`(web 客户端)、`ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL`(中继)
- **devtools 直启**(打包版无 UI 入口时):`zcode --remote-debugging-port=9222` → console 调 `window.zcode.startWebRemoteControl({workspacePath})` / `getWebRemoteControlStatus()`(status 带 qrUrl/connectUrl)

### 2026-12-11 实测(日志 `~/.zcode/v2/logs/`)
```
09:44:31 connecting → token acquired → authenticating → waiting_terminal(QR)
09:46:26 paired(手机扫码,同账号)
09:46:28 attaching workspace bridge(window=1)
09:47:00 bridge → draft-967de56a(本工作区)  ✅ 全链路通
```

### 两条遥控线定位(互补不冲突)
| | C₀ 原生 WebRemoteControl | hapi 线 |
|---|---|---|
| 依赖 | ZCode 云 relay + 同账号 JWT | 全自主:tailnet/DERP/caddy + PWA + passkey |
| UI | 原生桌面活镜像(零开发) | hapi web SPA(需 P6 事件转换补保真度) |
| 增值 | 扫码即用 | P5 本地交接、多 agent flavor、256-bit token |
| 终局选项 | env 自托管 relay = 原生 UI + 自建 infra | — |

---

**一句话总结**:ZCode flavor 让 hapi 能远程操控 ZCode 会话(53+10 测试,PR #2864 + P5 handoff),P4 打出 `https://hapi.aimi-lab.top:8443` 公网入口,外加 **ZCode 桌面原生 WebRemoteControl 已解剖并实测配对成功**(§11)——**双入口全通 + 本地/远程无缝交接 + 原生手机遥控三路就位,剩 C/D(手机 PWA)与 P6(高级特性)**。