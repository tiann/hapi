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
| 9 | **手机 -101(ERR_CONNECTION_RESET)** | caddy 广播 `alt-svc: h3`(ma=30d)→ 手机缓存后转 QUIC → **SG 只有 TCP 8443** → UDP 黑洞 → 连接被重置。诊断:caddy access log(默认关,加 `log` 块;坑:validate 以 root 跑会创建 root:root 的 access.log → caddy 用户打不开)+ VPS `tcpdump udp port 8443`。修:`AuthorizeSecurityGroup --IpProtocol udp --PortRange 8443/8443` → 手机 PWA 全量 HTTP/3 加载 + 登录 + SSE + sw.js 全通 |
| 10 | **裸终端 app-server exit 1** | zcode-server 树不带 `provider/zcode-builtin.json`;`W5s` 只搜 `<entry>/provider/` 与 `~/config/provider/`;桌面靠 spawn env 活着。修:从 `~/.zcode/v2/runtime/provider/…/zcode-builtin.json` 复制到两条路径(§10) |
| 11 | **跨进程 turn 取证盲区**(attach 面 CLI log 静默、疑似卡死) | `~/.zcode/cli/rollout/model-io-sess_<id>.jsonl` **两进程按会话共同追加**(sessionId/turnId 字段)→ 直接查 turnId+finishReason+response.text 判决;"卡 305s"实为模型长 reasoning,非死锁。附坑:text delta 分块("REMOTE"+"ATTACH")→ hub `LIKE '%REMOTEATTACH%'` 全文查会漏(§15) |
| 12 | **OpenViking remember 全灭**(任何记忆回写报 `Privacy value mapped to multiple fields`,连几字探针都炸;journal 里 generate_overview 写 .overview.md 同错) | **机器用户名双字段映射**(dashboard#username + mini#user;2026-12-11 04:37 mini 目标首建时起)→ session commit 的 phase1_persist/semantic_processor 写 `sessions/mcp-store-*/.abstract.md`,OKF frontmatter 的 directory URI 必含 `user/<用户名>` → sanitizer 命中(≥6 字符才进 matcher,MIN_PROTECTED_VALUE_CHARS)→ 歧义抛错,**与消息内容无关**。修:用户名折进 note + `DELETE /api/v1/privacy-configs/{cat}/{target}/field?field=…` **两副本都改**(ov-proxy 1933→P910 主 + 本机 1934)。诊断链:privacy_tree 找重复 → 本地构 targets 跑 ragfs PrivacyMatcher 复现 → MCP 直连复现拿 details(uri+candidate_references)。**陷阱:回写内容里字面点名歧义值会二次投毒**(描述性措辞替代原值)。遗留歧义对:Thor 密码×3、sudo 通用密码×3、路由器/dashboard 密码×2、zai key×2(仅写入含原值时炸) |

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
| **P5** | 本地 handoff(`zcode tui --resume` 交接 + space-to-switch 接线) | ✅ 代码 + **TUI 运行时救活**(§10) |
| **C₀** | ZCode 桌面**原生 WebRemoteControl** 手机遥控(见 §11) | ✅ 已验证(asar 解剖 + QR 配对实测) |
| **C/D** | 手机 PWA 登录 + passkey + 双入口验证 | ⏳ 遗留 |
| **P6** | steering / todos / MCP 注入 / usage / fork / compact(见 §12) | ✅ 代码+活体集成完成 |

---

## 8. 常用命令速查

```bash
# ZCode flavor
hapi zcode                                    # 启动远程 ZCode 会话
HAPI_ZCODE_INTEGRATION=1 vitest run src/zcode/zcodeBackend.integration.test.ts  # 集成测试

# Desktop attach(遥控常驻桌面会话,§15)
node ~/.local/bin/zcode-attach.mjs            # PTY runner;RESUME_ID env 换会话;cmd-resume.txt 控制

# git push 应急路(2026-12-11 起 github.com SNI 黑洞:A 记录 20.6.7.17 TCP 死;
# 直连/代理双断时走 SSH——ssh.github.com:443 无 SNI 可活;deploy key master-push-20261211,
# 私钥 ~/.ssh/id_ed25519_github;PAT 传 key 走 api.github.com(repo scope 够))
GIT_SSH_COMMAND="ssh -i ~/.ssh/id_ed25519_github -o IdentitiesOnly=yes" \
  git push ssh://git@ssh.github.com:443/zealotq/hapi.git feat/zcode-flavor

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

# VPS 安全组补 UDP 8443(caddy HTTP/3 QUIC,金坑 #9)
aliyun ecs AuthorizeSecurityGroup --RegionId cn-heyuan --SecurityGroupId sg-f8zfjjx3g0mz7bgbul4i \
  --IpProtocol udp --PortRange 8443/8443 --SourceCidrIp 0.0.0.0/0 --Policy accept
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
| **zcode-server 发行树** | `~/.local/opt/zcode-server/zcode-server-linux-x64/`(363MB,node 22.16 + zcode.cjs + node_modules/@zcode/tui 源码 + 已构建 dist) |
| **zcode PATH wrapper** | `~/.local/bin/zcode`(→ runtime/node + runtime/zcode.cjs) |
| P6 探针工具 | `/tmp/p6probe/{probe.mjs,pty.mjs,srv.mjs,list.mjs}`(协议探针/PTY harness/app-server sanity/session list) |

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

### ⚠️ TUI runtime caveat(环境形态,非代码 bug)→ **✅ 已救活(2026-12-11)**
`zcode tui` 的 **@zcode/tui 是私有 SEA asset**(`zcode-tui-runtime/node_modules/@zcode/tui/dist/index.js`):
- `loadTuiRuntime`:`isSea()` 真 → 从 SEA blob 提取到 `~/.cache/zcode/sea-assets/0.18.4/<target>/<hash>/`;假 → 裸 `import("@zcode/tui")`
- master 的 ZCode 是**桌面 app 形态**:node-bundle `zcode.cjs`(非 SEA,app-server works)+ Electron `ZCode/zcode`(219M GUI)
- **实测**:npmjs 无 @zcode/tui/@zcode/cli(404 私有包)、全盘无 sea-assets 缓存、Electron 二进制的 NODE_SEA_BLOB 只是 node 常量字符串(障眼法)、无独立 SEA CLI ELF
- **结论**:handoff 的 TUI 在**装了 SEA `zcode` CLI 的机器**上生效(resolveZcodeLaunch 命中 PATH → isSea → 提取);master 暂降级(远程遥控全程不受影响)

### ✅ TUI 救活记录(source-server 发行树 + esbuild 自建 dist)
**发现链**:桌面 asar 解剖 → `iye` agent manifest(`bundledResourceDir:"glm"`,native-binary,zcode.cjs node bundle)→ SSH 远程部署流(`[remote-assets]` 组件下载)→ host bundle 取证:`XT/DS` URL 构造 + `bk` 导入别名 `Ub as bk` → chunk-LKOZGWCO `Vre="source-server-release.json"`、`Ln=$i="4.2.0"`、`PN=["linux-x64",…]` → **manifest URL 定案**:

```
https://cdn-zcode.z.ai/zcode/electron/releases/4.2.0/source-server-release.json
  → archives: zcode-server-linux-x64.tar.gz · 97,711,572B · sha256 c7fc9360…4398
  → https://cdn-zcode.z.ai/zcode/electron/releases/4.2.0/zcode-server-linux-x64.tar.gz(200,长度吻合)
```

(踩坑:CDN 根 listing=403 Tengine、OSS bucket listing=AccessDenied、`zcode.z.ai/manifest-*.json`=Next SPA catch-all 283KB 假 200、codegeex.cn 国内 CDN 全境 NXDOMAIN(GSLB 不答)、`latest.yml` 在 `<ver>/<platformDir>/` 下)

**包内结构**:`bin/zcode`(211B shell → runtime/node server-cli.js)+ `runtime/{node 22.16.0, zcode.cjs(与桌面字节级同一:sha256 cef22d5b…), server-cli.js, server-core.js, node_modules/}`——**`node_modules/@zcode/tui` 以源码形态随包**(130 文件:src/*.tsx+scripts/build.mjs,**无 dist/**);依赖 @mbears/opentui-core|react 0.2.15(+linux-x64 原生)、react 19.2.5、shiki、web-tree-sitter、ws、@zcode/contracts|i18n|shared(workspace 源码)全在包内。

**救活三步**:
```bash
# 1. 解压整树(363MB)
tar -xzf server.tar.gz -C ~/.local/opt/zcode-server/
# 2. esbuild 构建 tui dist(build.mjs 同构:bundle src/index.ts,external=非 @zcode 依赖)
cd ~/.local/opt/zcode-server/zcode-server-linux-x64/runtime/node_modules/@zcode/tui
<hapi>/website/node_modules/.bin/esbuild src/index.ts --outfile=dist/index.js \
  --bundle --format=esm --platform=node --target=node22 --sourcemap \
  --external:@mbears/opentui-core --external:@mbears/opentui-react --external:react \
  --external:react-devtools-core --external:shiki --external:web-tree-sitter --external:ws
# → dist/index.js 2.1MB(46ms),export: runTui
# 3. PATH wrapper(resolveZcodeLaunch 第 2 优先级命中)
cat > ~/.local/bin/zcode << 'EOF'
#!/bin/sh
DIR="$HOME/.local/opt/zcode-server/zcode-server-linux-x64"
exec "$DIR/runtime/node" "$DIR/runtime/zcode.cjs" "$@"
EOF
chmod +x ~/.local/bin/zcode
```

**验证**:
- `zcode --version` → **0.18.4** ✓
- **node-pty  harness**(`script -qec` 裸 PTY 不够——opentui 能力协商无响应,只画 splash):`--resume sess_b0a7e1b0` → 状态行 **"Session resumed."** → 打字 "Reply with exactly: PTYOK" → **input promoted → Thinking → Calling model → Streaming reasoning → "Thought Ready. turn …" → 渲染出 "PTYOK."** + qwen4-v100 | 35.8K(18%) 上下文条 ✓
- `zcode app-server --surface terminal` 经 wrapper:session/create ✓(hapi 远程路径同树字节级一致,行为不变)

**含义**:P5 handoff 在 master **全活**——`hapi zcode`(远程)→ 双击空格 → `zcode tui --resume`(真 TUI)→ 手机来消息 → 弹回。§10 caveat 撤销。

**⚠️ wrapper 裸环境依赖(金坑 #10,用户终端实测触发)**:app-server 启动时 `W5s`(resolveBundledZCodeBuiltinProviderConfig)找 **built-in provider config**,搜索路径 = `<entry目录>/provider/zcode-builtin.json` 或 `<entry目录>/../../../../../config/provider/zcode-builtin.json`(即 `~/config/provider/`)——**server 树不带 provider/ 目录**,桌面宿主靠 spawn env(`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 等)活着,裸终端直接 `exit 1`("无法定位 CLI ZCode Built-in Provider Config")。修:从 `~/.zcode/v2/runtime/provider/linux-x86_64/4.2.0/endpoint-*/zcode-builtin.json`(桌面已物化,309KB rev 53)复制到 **两条搜索路径**(`~/config/provider/` + 树内 `runtime/provider/`)→ `env -i` 裸环境探针复验通过。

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

## 12. P6 — steering / todos / MCP 注入 / usage / fork+compact(2026-12-11)

> Ground truth = **活体协议探针**(`/tmp/p6probe/probe.mjs`,NDJSON 直连 app-server)+ **zcode.cjs bundle 取证**(16MB,协议 zod schema + dispatch switch + runtime steerTurn 全链路)。

### 探针判决(协议事实)
| 问题 | 实测结论 |
|---|---|
| wire 有 steer 方法吗 | **没有**——dispatch switch 91 个 method 零 steer;runtime `steerTurn` 仅 host-IPC 可达(desktop/TUI 用) |
| turn 中 `session/send` | **-32010 "A prompt is already running"**(Y8i 守卫,无条件抛) |
| `turn.steerQueued/Drained` | 观测性 envelope(宿主面 steer / compact / goal 路径触发),schema:`{pendingInputId, input, inputPreview, inputSize, commandKind, delivery:"queue"\|"guide", targetTurnId, queueLength}` |
| `session/create` + mcpServers | **原生接受**(strict schema 报 `path:["env"]` 缺字段 = 字段存在);Eve 条目 `{name, command, args, env:[{name,value}], isolation?, scope?}`;`session/resume` 同样接受 |
| `session/usage` | ✅ 累积形状 `{totalTokens, inputTokens, outputTokens, reasoningTokens, cache*, modelRequestCount, modelErrorCount, inputBaselineBySource}` |
| `session/fork` | ✅ `{sessionId, target:{kind:"latestCheckpoint"(默认)}}` → `{forkedSessionId, parentSessionId, targetMessageId/CheckpointId, response:"copied N messages and restored N file", snapshot}`;**前置:会话已持久化 + 有 checkpoint** |
| `session/compact` | ✅ `{sessionId, instructions?}` → `/compact [instructions]` 原生命中;结果 `{response:"", snapshot, compact?:{state}}` |
| `session/subagents` | ✅ `{childSessionIds, running[], ended:{total,items}}`;走 **sessionStore** → 未 prompt 的会话报 "Session not found" |
| 持久化时机 | prompt-less 会话 `persistence:"deferred"`,首次 send 才 `immediate` |
| checkpoint 时机 | **仅工具调用边界**产生——纯文本 turn 后 fork 报 "No workspace checkpoint is available yet" |
| TodoWrite | 内置工具 `input:{todos:[{content,status,priority?,id?}]}`,免审批 → 以普通 tool_call 上过 wire |
| wire 事件家族 | 顶层通知只有 `session/event`+lifecycle/state/telemetry;steer/subagent/todo **不在** envelope enum 与独立通知里(host-IPC 面) |

### 实现(10 文件)
| 文件 | 内容 |
|---|---|
| `types.ts` | +steerQueued/Drained payload、ForkTarget/Result、CompactResult、SubagentsResult |
| `utils/modeHash.ts`(新) | `zcodeBatchModeHash`——queue hasher 与 steer 准入检查同源 |
| `runZcode.ts` | hasher 换用共享函数 |
| `utils/zcodeBackend.ts` | **P3**:newSession/loadSession/recreateSession 转发 `mcpServers`(launcher 早已传、backend 一直丢);**P1**:`turnActive` 跟踪(send 接受→true,turn_complete/turn.completed/steer 观测→false)+ `steerTurn()`(-32010 → `{steered:false,reason:'prompt_running'}`)+ `onSteerEvent`(顶层 `turn.steer*` 通知 + `session/event` payload.type 双形态);**P4**:`getUsage/forkSession/compactSession/getSubagents` |
| `zcodeEventConverter.ts` | **P2**:TodoWrite tool_call → 追加 `{type:'plan', items}` 镜像(hub `extractTodosFromAcpMessage` 现成消费,cursor 先例)+ usage 透传 contextTokens/contextWindow |
| `zcodeRemoteLauncher.ts` | **P1**:`registerSteerHandler`(claude 同款预约流:takeByLocalId→isolate/特殊命令/modeHash 守卫→beginReservationDispatch→setSteerDeliveryState→steerTurn→成功 commit+emitMessagesConsumed{steered}/失败 restore 回队)+ steeringActive agentState 翻转 + steer envelope 状态行;**P4b**:`registerForkHandlers`(ForkConversation:忙守卫→fork latestCheckpoint→`this.zcodeSessionId` 重指向→onSessionFound(同冷驱逐重建路径);loop 每批同步指针;PreviewForkBoundary:无 pin 返回 `{}`)+ `/compact` 特殊命令拦截→`runCompactTurn`;**P4a**:`recordTurnUsage`+`recordSubagentDigest`(每 turn 后,显示行) |
| 测试 ×3 | backend +18(MCP 转发/steerTurn 三态/turnActive/steer envelope/usage/fork/compact/subagents)、converter +5(TodoWrite 镜像/畸形输入/contextTokens)、**launcher steer +10**(整文件新脚手架,镜像 claudeRemoteLauncher.steer.test.ts)、integration +1(活体) |

**验证**:`tsc --noEmit` 0 + 单测 **93 passed | 2 skipped** + 活体集成 **2 passed**(Write-turn 权限审批 + P6 协议面:mcpServers create → 廉价工具 turn → usage>0 → subagents → fork 重指向)。

### 设计注记
- **steer 的诚实语义**:wire 无 steer 请求 → hapi 发起的 turn 中途 steer 必 -32010 → 预约恢复、行留下一轮交付(claude 同款 fallback);**真 steer 生效于桌面/TUI 共享会话库发起的 turn**(Mgi 的 steerable 路径)。`turn.steerQueued/Drained` 事件让 hapi 侧可见宿主面的 steer。
- **fork ≈ 冷驱逐重建**:hub 会话不变,原生指针移动,`onSessionFound` 同步 metadata——同一条路径两种触发。
- **P6 遗留**(下轮):messageLocalId 级 fork 边界(需 hub localId→ZCode message 映射/conversationHistory 服务)、usage/stats 全局聚合、subagent 生命周期实时推送(wire 面没有,只能轮询)。

---

## 13. P5 窗口批次(2026-12-11):TUI 救活 / PR 跟进 / fork 边界 / relay 评估 / 真机 handoff 验收

### a. TUI 救活 ✅(详见 §10 救活记录)
source-server 发行树 + esbuild dist + `~/.local/bin/zcode` wrapper;PTY harness 实测 resume→打字→**PTYOK** 全闭环。

### b. PR #2864 跟进 ✅
`git push origin feat/zcode-flavor`(`58f05c3..0394a1b`,后补 P5-c)→ PR 自动带上;body 追加 **Update (P5+P6)** 章节(handoff/steering/MCP 注入/usage/fork-compact + 测试表)。**现状:10+ commits,30 files,+5284/−2,MERGEABLE,OPEN**。

### c. messageLocalId fork 边界 ✅(`a50adca`)
**探针判决**(`/tmp/p6probe/boundary.mjs`):
- fork target 是判别联合:`{kind:"turn",turnIndex} | {kind:"message",messageId} | {kind:"checkpoint",checkpointId} | {kind:"latestCheckpoint"}`(默认)
- **fork@message 实测通过**:`copied 1 messages` → `sess_1e3ede09`
- `session/messages` 记录**不回显 inputId**(keys: agent,messageId,model,role,semantics,sessionId,time,tools)→ 边界索引必须**客户端自建**
- 每 turn 恰好 1 条 `real_user` user_prompt(+N 条 synthetic system_reminder + assistant 带 cost/tokens/finish)

**实现**:backend `noteBoundarySend(localIds)`(send 时首批 localId 作 inputId 随送)+ `syncTurnBoundaries`(turn 后取最新未索引 real_user 消息映射整批 localId)+ `findBoundaryMessageId`;launcher ForkConversation 解析 messageLocalId → `{kind:"message",messageId}`(未映射回退 latestCheckpoint)+ PreviewForkBoundary 返回 `{cutBeforeLocalId}`。**测试 +8**(backend 4 + launcher 4)→ **101 passed | 2 skipped,tsc 0**。

### d. relay 自托管评估 📋(可行,~1.5-2 周,协议 100% 可读)
**取证面**(桌面 asar main @539k-600k + web client bundle):

```
Web client(静态可镜像):
  https://zcode.z.ai/remote/v4 → HTML shell + 83 个 asset chunks(index 主包 4.8MB,React SPA)
  ★ relayOrigin 是运行时 URL 参数(remoteControlToken + relayOrigin),
    还带 localhost/私网白名单正则(V0t)——官方给自托管留了口子
  登录:VITE_ZCODE_ENDPOINT_ORIGIN(构建期)+ /api/v1/oauth/token + clientId client_P8X5…

Relay 协议(两端 bundle 都在手里):
  桌面设备侧  wss://<origin>/api/v1/remote/ws2?token&mid
              V2Http(Bearer JWT,{code:0,data} 信封):register(device_mid)/token(role:"device")/delete
              /api/v1/remote/notification/events(回执 accepted|ignored|rejected)
              auth_init → auth_challenge → auth_response{proof:calculateProof(passHash,nonce,role,sid)}
              + heartbeat(jitter)/pair_status_query/kicked/reconnect
  手机侧      wss://<origin>/ws/remote-control/window/<token>
              POST /api/remote-control/platform/<token> {method,args}
              GET  /api/remote-control/windows/bootstrap/<token>
              POST /api/remote-control/windows/<token>/workspace-bridge → {wsUrl}(桥 WS)
              POST /api/remote-control/windows/<token>/mobile-view-state
  QR 链接     connectUrl = mD(deviceSid, remoteUrl) = Bb({baseUrl,deviceSid,deviceMid,deviceName,appVersion})
  桌面指向    env:ZCODE_WEB_REMOTE_CONTROL_URL(remoteUrl/客户端 base)+
              ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL(中继 WS)
```

**分期**:P0 帧类型+auth proof 全量提取(2-3d)→ P1 web client 镜像上 VPS caddy(0.5d)→ P2 relay 服务(Bun:2 WS + ~8 HTTP + 路由 + auth,4-7d)→ P3 env override + QR 对自家 relay 实测(1-2d)。
**价值判断**:C₀ 自托管 = 原生 UI 保真 + 自主 infra,但仍要 ZCode 账号 OAuth(登录面留云端,或改 client 构建)+ 每台桌面 363MB 运行时;hapi 线 = 全自主 + 多 flavor + P5 handoff,但 UI 保真靠 P6 级工作。**互补,不互斥。**

### e. 真机 handoff 验收 ✅(E2E 全闭环 + 揪出一个 teardown 竞态)

**Harness**:`/tmp/p6probe/handoff.mjs` —— node-pty 驱动 `bun src/index.ts zcode`(cwd=会话工作区)+ `ping-peer` 发现/注入 + 空格×2 按键,全时序脚本化。

**通过时间线**(v4):
```
boot 15.5KB pressSpace ✓ → ping-peer --list(93400592…,flavor=zcode)
→ send#1 "HANDOFFOK" ✓(remote turn 渲染 + P6 [USAGE] 行实测上屏)
→ space×2 → +321KB TUI 帧、"Type a prompt" ✓(TUI 接管)
→ TUI 打字 → "TUIOK" ✓(TUI 内模型 turn)
→ send#2 → ping-peer 报 "target is controlled locally"(本地模式 hub 侧可见!)
→ doSwitch 弹回 → "BOUNCEOK" ✓
```

**两轮取证(竞态)**:
- **v2 单空格不切**:`useSwitchControls` = **空格×2 确认制**——首空格武装 15s 确认窗("Press space **again**…"),二次空格触发 `onSwitch()`;**任何可打印输入取消确认**(v2 的 TUI 文本恰好吞掉确认态)
- **v3 空格×2 触发了但 5ms 后进程死**:spawn 日志完美(`[ZcodeLocal] Spawning zcode tui --resume sess_…`)→ `[zcode] Unhandled error: {}` → cleanup → socket disconnect;TUI 子进程零帧(PTY master 随进程关闭)。**markCrash 临时补丁**抓栈:
  ```
  error: ZCode backend disconnected
      at disconnect (zcodeBackend.ts:543 ← transport.rejectAll)
      at disconnectBackend ← cleanup ← start finally (RemoteLauncherBase)
  ```
- **根因**:`handleAbort(leavingRemote=true)` **先 abort 后 cancelPrompt**——abort 立刻解锁 runMainLoop 的 `waitForDeferredBatch` → start() finally → cleanup → `disconnectBackend` → `rejectAll` 与**在途 `session/stop`** 竞态 → cancelPrompt 被 reject → 沿 `requestExit` 的 handler await 链上抛 → ink 侧 `onSwitchToLocal: () => this.handleSwitchRequest()` 是 **fire-and-forget** → unhandledRejection → markCrash → cleanupAndExit(1)
- **为何只有空格路径中枪**:claude/grok 的 handleAbort 走进程 kill(无在途 RPC);RPC Switch 路径被 rpcHandlerManager **await**(rejection 变 RPC 错误应答)
- **修复**(zcodeRemoteLauncher.ts +24/−6):① `handleAbort` **先 cancelPrompt 后 abort**(根因);② `handleExitFromUi/handleSwitchRequest` try/catch + debug log(纵深防御)
- **对照实验**:`destroy stdin + inherit spawn` 最小 repro 在 **node/bun 双运行时**下 TUI 均存活(排除 stdinLifecycle 嫌疑);单独 `zcode tui --resume` → PTYOK×4(排除 TUI 侧)

**验收判定**:P5 handoff **双向全闭环**(remote↔local)+ P6 usage 行上屏 + hub 侧 controlled-locally 状态可见。修复后套件 101 passed | 2 skipped,tsc 0。

**常驻 runner 复验(2026-12-11 16:2x,C/D 期间)**:`/tmp/p6probe/runner.mjs` = node-pty 常驻 + **命令文件通道**(`cmd.txt`:space/type:/raw:/kill/status,300ms 轮询)——全程代操作:
```
boot → ping-peer 2135e067 注册 ✓ → send "PHONGOK" → 往返 ✓(+[USAGE] 30693)
→ space×2 → "Switching to local mode" → TUI 接管("Type a prompt")✓
→ type "TUIOK" → input promoted → Calling model → TUIOK ✓
→ send "BOUNCEOK" → ping-peer 报 "controlled locally" → doSwitch 弹回 → BOUNCEOK ✓(+[USAGE] 35596)
```
期间用户裸终端跑 `bun src/index.ts zcode` 撞 **金坑 #10**(provider config,见 §10)→ 修复后 runner 全链复验通过。手机 PWA 经 SSE 全程实况可见。

---

## 14. C/D 手机 PWA + F 批次:runner 守护 / 金坑 #9-10 / G1 Goal(2026-12-11 下午)

### C/D 实况
- 手机 PWA 登录全通:`/api/bind`(token→JWT)→ SSE `/api/events` → `sw.js` 注册 → machines/sessions/usage/voice 全 200
- **-101 根因(金坑 #9)**:caddy `alt-svc: h3`(ma=30d)→ 手机缓存后转 QUIC → SG 只有 TCP 8443 → UDP 黑洞 → RST。修:`AuthorizeSecurityGroup udp 8443/8443` → 319 请求全 HTTP/3
- **金坑 #10**:用户裸终端跑 CLI → app-server `exit 1`「无法定位 Built-in Provider Config」——server 树不带 `provider/zcode-builtin.json`,`W5s` 只搜 `<entry>/provider/` 与 `~/config/provider/`;桌面靠 spawn env 活。修:从 `~/.zcode/v2/runtime/provider/linux-x86_64/4.2.0/endpoint-*/zcode-builtin.json`(309KB rev 53)复制到两条路径
- **队列徽标卡死(a095bd6)**:ZcodeSession `acknowledgeMessagesOnDequeue:false` 但 launcher 只在 steer 路径手动 ACK → 普通批次 commitBatch 后 `onBatchConsumed=null` 永远不 ack。修:去掉 flag(标准接线,dispatch commit 点 ACK)

### F1 runner 守护(systemd)
- `hapi runner start` = machine 守护(WebSocket→hub + RPC `spawn-happy-session`/`stop-session`)——**PWA 创建会话的机器来源**;没起 runner → 「无可用机器」
- `~/.config/systemd/user/hapi-runner.service`:`bun src/index.ts runner start-sync --workspace-root /home/zealotq`,`HAPI_RUNNER_SUPERVISED=1`,Restart=on-failure
- 坑:旧 nohup runner 持锁 → systemd 实例 "already running" 退出 → 先 `runner stop` 再 restart

### F2 对照矩阵 → `ZCODE_UI_PARITY.md`
23 项功能:17 项已通/免费搭车(todos=codex wrap 命中 hub 提取器;subagents=Agent 工具名命中 isSubagentToolName;steer/fork/usage/files/terminal 已接),缺口 G1-G6。

### G1 Goal Mode(a8d40fd,活体验证 ✓)
- 探针:`session/goal {action, objective?}` → `{response, snapshot, startedTurn}`;**goal 对象在 `snapshot.projection.target`**;set 启动 control turn(executionKind controlOnly)+ turn 期间 -32010 守卫;snapshot 附带 goalStats/todos/todoGroups
- 实现:backend 6 方法 + turn-started 事件喂 turnActive;launcher `/goal` 拦截(show/set/replace/clear/pause/resume)+ control-turn 等待 + **diff 发射 `thread_goal_updated`/`thread_goal_cleared`**(web SessionStatusPanel goal 区消费)+ 每 turn 后 goal 轮询 + steer 守卫
- 活体:ping-peer `/goal` → "[GOAL] No goal is set" ✓;`/goal Ship the parity matrix` → "Goal active" ✓ → **control turn 真跑**(模型朝目标干活,Bash 权限请求每 10s 重排队等手机审批)
- 测试:110 passed | 2 skipped,tsc 0
- 小缺口(cosmetic):goal control turn 不走 prompt 路径 → hub thinking 态不置(busy 显示 idle)——**G2.5 已修**(turn-started 喂 turnActive)

### G2 批次:rewind + title sync + turn 加固(a8d40fd 后续)
- **G2 Rewind**:`RewindConversation {messageLocalId}` → 边界索引 → `fork@message` → 指针重指向 → `{success:true, truncateFromLocalId}`(hub 截断转录);未映射 → **`ambiguous_native_boundary_fork_safe`** → web 自动转 fork 对话框(useForkFlow 契约);busy 守卫
- **G-title**:探针发现 **envelope 家族就在 wire 上**(`session/event` payload.type = turn.started/completed/session.titleUpdated;BLr `{previousTitle, source, title}`)→ backend `onTitle`(双形态)→ launcher 写 `metadata.summary`(name/titleLocked/acpManualTitle 锁语义)+ 去重
- **G2.5 turn 加固**:turn-started 事件喂 turnActive;setGoal startedTurn → turnActive;**goal control turn 可链式**(探针:turn-completed 后秒接下一个 turn-started)→ waitForTurnEnd 3s 空闲宽限;`subscribeAndSend` **-32010 busy-wait 重试**(任何面发起的 turn 期间 send 不再直接失败)
- **G3 plumbing**:`usage/stats` = sessionStore 跨会话聚合(totals/turnTotals/toolTotals/models/tools,range+timeZone)→ backend `getUsageStats`;web settings/usage 走 UsageQuery provider 模板(enum ['claude','codex','kimi'])——zcode 接入排队
- 测试:118 passed | 2 skipped,tsc 0(backend +4、launcher +4)

---

## 15. Desktop Attach:遥控常驻桌面会话(2026-12-11 晚,活体验证 ✓)

需求:**手机遥控目前这个 ZCode 桌面端对话**(sess_18054d6e,17M+ tokens 常驻会话)。

### 机制
桌面与 hapi 共享同一 sessionStore → `zcode --resume <sess_…>` 让**第二个进程**挂上去:agentCommandOptions:108(`--resume` → resumeSessionId)→ runZcode:168 → loop onSessionFound → launcher loadSession → `session/resume`。**跨进程 resume 成功**:hub session bd4fe4b0 建立,native id 进 metadata(loadSession 返回同 id,无 fallback 重建)。

### 活体往返(REMOTEATTACH 探针)
- runner:`~/.local/bin/zcode-attach.mjs`(固化副本;源 `/tmp/p6probe/runner-resume.mjs`,node-pty + `cmd-resume.txt` 控制通道,cwd=桌面 workspace 根,`RESUME_ID` env 可换会话,`node` 跑)
- ping-peer 注入 "Reply with exactly: REMOTEATTACH" → 18:24:28 batch collected → session/send → **turn_30d15c75** 跑 305s(reasoning 里认出"这是遥控测试")→ `"text":"REMOTEATTACH"` finishReason=stop
- **hub 落库 44 条**:reasoning deltas + message deltas(分两块 "REMOTE"/"ATTACH")+ 终态 event;TUI 侧 Turn complete + `[USAGE] 17271271 tokens · 1190 requests` digest
- **并发无死锁**:桌面面(本对话 turn_1a196ad1)与 attach 面(turn_30d15c75)同会话并行 turn,共享模型后端,无 foreground lease 互卡
- **ACK 落点**:`messages.invoked_at`(batch 收集时写入);`delivery_state` 留 'queued' 是 dispatch 过滤列,正常路径不迁移——徽章/消费态看 invoked_at

### Resume Backfill(同晚追加:标题一致 + 最近 5 条 + 直播订阅)
- 探针:`session/resume` 响应自带 `session.title/titleSource` + **全历史 messages**(活体 1887 条,visible 1478;record `{info, parts}`,parts 含 text/reasoning/tool/step-*/timeline/compaction)
- 实现:backend `resumeSnapshot` + `getResumeTitle` + `getRecentMessages(5)`(过滤 synthetic/model-only/hidden,text 拼接,tool-only 轮跳过)+ `subscribeToSession`;launcher `applyNativeTitle`(onTitle 闭包提取,锁语义+去重)→ resume 后标题同步 + 回填发射(user→`sendUserMessage` localId `backfill-<messageId>`;assistant→`sendAgentMessage`)+ 订阅(isResume 守卫须在 onSessionFound 前捕获)
- **直播镜像边界**:fan-out 绑定 turn 启动时点——订阅先于 turn → 全程镜像;turn 中途订阅 → 错过整轮,下个 turn 起点自愈。连带修:-32010 busy-retry 加**有界 send-retry 循环**(3s×300s,跨进程 turn 无事件喂 turnActive 时兜底)
- **运维坑**:runner interval 让 node 在 PTY 死后变僵尸抢控制文件(kill 被吞 → 双挂);修 = onExit `process.exit(0)` + 按显式 pid 核对
- 测试:125 passed | 2 skipped(+7),tsc 0;活体:c6e1d716 summary="Hapi GitHub项目" + 5 条回填 ✓

### 运维注记
- attach TUI **space×2 回本地**(handoff 路径,§13e 已验);跨面可见性:store 共享但桌面窗口不 live-mirror attach 面 turn(下一 turn/刷新后同步)——以手机/hub 为准
- 手机 PWA 入口:hub 会话列表的 attach 会话(标题=原生标题)→ 直接聊;细节见 `ZCODE_UI_PARITY.md` §6/§6.1

### G7 批次:模型/权限选择全链(同晚,活体验证 ✓)

手机 picker "没正确的模型选择和权限选择" → 三层断链:web modelOptions 无 zcode case(**Claude 预设兜底投毒**)+ **SetSessionConfig 无 handler**(hub 严格校验 applied 键直接炸)+ 无 ListZcodeModels 路由链。修法照 kimi 模板铺五层:shared RPC 名+类型 / backend resume `settings` 种缓存(归一化 model.current 对象形 + thoughtLevel available/label 形)/ launcher keepAlive config 同步 + registerSessionConfigRpc + ListZcodeModels handler / hub gateway+SyncEngine+路由 / web client+hook+options builder+SessionChat 链+modelOptions case×2。附带修既有 tsc 错(MODEL_OPTIONS 缺 zcode 键)。**活体**:新 attach 会话上线即 model=qwen4-v100 + preferredMode=yolo;REST zcode-models 回 5 真模型+currentMode+thoughtLevel;permission-mode 同值往返 `{"ok":true}` 全链。CLI 129+web 68 测试,tsc 三包 0。细节:`ZCODE_UI_PARITY.md` §6.2。

---

**一句话总结**:ZCode flavor 让 hapi 能远程操控 ZCode 会话(PR #2864 + P5 handoff + P6 特性 + **G1 goal** + **Desktop Attach 遥控常驻桌面会话**),P4 公网入口 + **手机 PWA 全通(QUIC 修复)** + **runner systemd 守护(手机建会话)** + 原生 WebRemoteControl 对照矩阵(`ZCODE_UI_PARITY.md`)——**三条遥控线 + 手机创建会话 + 桌面 attach 就位,剩 G3-G6 缺口与 passkey/tailnet 复验**。