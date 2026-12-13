# 路 A 截 1 — ZCode runtime 侧 socket 可行性(已实证)

> 2026-12-13。问题:双 zcode-cli(桌面 app-server + runner app-server)共享 db.sqlite
> 但各持内存会话引擎 → 手机 turn 写库、桌面无实时广播 → 桌面 stale 直到 reload。
> 路 A = runner 改为 attach 共享 daemon(codex 0.154+ shared app-server 模板)。
> 截 1 = 验 ZCode runtime 侧有没有 socket/daemon 可 attach。**结论:有,且端到端打通。**

## 0. 活体激活(已证)

```
node server-cli.js serve --supervisor   # 后台
  → supervisor(1664046) fork → server core(1664106)
  → "ZCode Server ready at 127.0.0.1:45893"
~/.zcode/server/run/
  status.json     {protocolVersion:1, state:ready, pid, port:45893, host, version:4.2.0, generation:1, serviceRegistered:false}
  ingress-token   43B(Bearer 鉴权)
  control.sock    supervisor 生命周期(16 命令,无 session)
  server.lock / update.lock
```

## 1. 45893 三面(按首字节嗅探)

| 面 | 协议 | 用途 |
|---|---|---|
| HTTP | REST + Bearer | `/api/server-info` ✓、Z.AI API 代理、`/messages`、SSE |
| **WS `/ws`** | **SocketProtocol 二进制帧** | **app-server / session-control RPC(路 A 目标)** |
| raw TCP | SocketProtocol 帧 | `proxy-stdio` 桥(纯 `input.pipe(socket)`,无 WS/HTTP 包装) |

- 裸 JSON-RPC text → `HTTP/1.1 400`(被嗅成 HTTP)。WS upgrade `/ws` → `101`。
- `transportKind === "websocket" ? "websocket" : "stdio"`;stdio = legacy/disposable probe。

## 2. SocketProtocol 帧(server-core.js:24018)

```
HEADER_SIZE = 13
ProtocolMessage(type, id, ack, data)
writeProtocolMessage:
  writeUInt8 (type, 0)        // 1 = Regular
  writeUInt32BE(id,   1)
  writeUInt32BE(ack,  5)
  writeUInt32BE(data.byteLength, 9)
  set(data, 13)
SocketProtocol.send(buffer) → ProtocolMessage(1, 0, 0, buffer)
readMessages: peek(13) → type/id/ack/length → read(length) → onMessage(body)
```

## 3. ChannelServer RPC(server-core.js:24104, ../rpc/src/channelServer.ts)

body = `serialize([type, id, channelName, method])` ++ `serialize(args[])`

| type | 含义 |
|---|---|
| 100 | Promise(请求)→ onPromise → channel.call(ctx, name, arg, token) |
| 101 | PromiseCancel |
| 102 | EventListen(订阅,实时事件) |
| 103 | EventDispose |
| 200 | Initialize(连接时服务端主动发) |
| 201 | PromiseSuccess |
| 202 | PromiseError(白名单透传 code/kind/status/retryAfterMs/data/detail/details/taskId/traceId/retryable/profileId) |
| 203 | PromiseErrorObj |

**ProxyChannel.call(:24602)**:`target2.apply(handler, args || [])` → **args 必须是数组**(对象会被当 array-like → 空 → params=undefined)。

## 4. serialize/deserialize codec(:23863)

tagged 二进制,每值 1 type 字节 + payload;`writeInt32VQL` = LEB128 变长整数(高位续)。

| tag | 类型 | 编码 |
|---|---|---|
| 0 | Undefined | — |
| 1 | String | VQL(byteLen) + utf8 |
| 2 | Buffer(Uint8Array) | VQL(len) + bytes |
| 3 | VSBuffer | VQL(len) + bytes |
| 4 | Array | VQL(count) + 逐元素 serialize |
| 5 | Object | VQL(jsonLen) + `JSON.stringify(data, encodeRpcJsonValue)` |
| 6 | Int((n\|0)===n) | VQL(n) |

## 5. 通道 + 方法(ServiceChannels :17193)

- **`zcode-agent`**(CLI 作用域,8 法)、**`zcode-session`**(App 作用域,12 法)存活。
  `app-server` / `controller` = Unknown channel(1000ms 超时)。
- actionSchema(:8752)App 12 法:
  `listSessions · readSession · createSession · forkSession · sendToSession · waitSessions · interruptSession · renameSession · listProjects · openSession · setSessionArchived · setSessionPinned`
- zcodeProtocolMethods(:13338):appControl* + `session/lifecycle/{changed,getState,ensureReady,stop,restart}` + runtime/capabilities。
- listSessions 实现:App :30405(assertActive+authorize+discoveryScopes)、discovery :35398、agent-client :67102(`getReadOnlyClient(params, params.runtimePolicy)` → `client.request(sessionList, {workspace:buildWorkspaceRef(params), limit})`)。
- buildWorkspaceRef(:63917) = `{workspacePath, workspaceIdentity, remoteSessionId, workspaceKey}`。

## 6. processManager + runtimePolicy(:62944 / :66555)

`ZCodeAgentProcessManager` 按 workspaceKey 管 app-server 子进程。
- `runtimePolicy:"existing-only"` → 复用已存在 client,无则 `createRuntimeUnavailableError`("ZCode Agent runtime is not running")。
- `runtimePolicy:"start-if-needed"`(默认)→ 起一个。

## 7. 压轴实证(WS /ws → listSessions → 真会话)

请求:`zcode-agent / listSessions`,args=`[{runtimePolicy:"start-if-needed", workspacePath:"/home/zealotq/.zcode/workspace/draft-967de56a-61f0-43f5-a069-f6415d562bc6", limit:50}]`

响应:
```
<< 200 Initialize
<< 201 PromiseSuccess  sessions=2
   - sess_18054d6e-e7ac-4f28-a857-ce93b7e352e1 | interactive | Hapi GitHub项目
   - sess_a0e86d95-91c0-47ba-ab9c-aece1a80b99d | interactive | F4 probe5 subagents_updated(忽略)
```
**daemon 经 WS 返回桌面真实会话列表**(读共享 store)。无新 app-server 子进程(server core 内嵌会话引擎/client)。

## 8. 路 A 结论 + 截 2

**可行性:PROVEN。** runner 不再 spawn 独立 `zcode app-server --stdio`,改连 daemon WS `/ws`、说 ChannelServer RPC、调 `sendToSession`(带 workspace)→ 共享会话引擎 → 实时广播 → 同步缺口闭合。

**截 2(bridge worker,codex attached.ts/launch.ts 模板):**
1. WS /ws 客户端 + SocketProtocol/ChannelServer codec(移植 §2–§4 的 ser/deser/VQL,或复用 @zcode/contracts)。
2. `commands/zcodeAttach.ts` + `zcode/shared/attached.ts`:initializeSharedClient → connect + Initialize(200)握手。
3. 方法映射:hapi `session/send`→`sendToSession`、`session/read`→`readSession`、`session/subscribe`→EventListen(102)、`session/stop`→`interruptSession`、`session/list`→`listSessions`。
4. params:`[{runtimePolicy, workspacePath, …}]`(数组包裹)。
5. **截 2 验证**:sendToSession 发一 turn → 桌面(连同一 daemon)实时可见,无需 reload。

**遗留疑点(截 2 验)**:桌面当前是否连 daemon、还是自 spawn app-server?若桌面自 spawn,需让桌面也走 daemon(existing-only 路由到桌面 client)才能真广播。capstone 只证了 list(读 store),live 广播待截 2 实证。

## 9. 探测脚本

`/tmp/rpcprobe{,2,3,4,5}.mjs`(ser/deser/VQL + WS 客户端);daemon 清理 `node server-cli.js stop` 或 kill 1664046。

---

# 截 2 — 桥 worker 骨架 + linchpin 破解(2026-12-13)

## A. 三个 socket 面终判(① subagent 挖 host-local-1)

| 面 | 真身 | attach? |
|---|---|---|
| **@32875**(host-local-1) | CloudContent **resourceOrigin HTTP 媒体服务器**(`createCloudContentService` 懒起 listen(0)+unref,发 published bundle `/<leaseId>/<path>`) | ❌ 媒体,非 RPC |
| host ChannelServer 会话面 | 仅 **MessagePort**(parentPort `desktop-continuous` + attach-service-port;electron `MessageChannelMain` port2→host/port1→renderer) | ❌ 树内 |
| host WS | 仅**客户端**(Source Server 连接器 `lhe`/connectNodeWebSocket;host 无 WS 升级 handler) | ❌ |
| **cli endpoint.sock** `zcode-official-<rand>` | 插件命令反代,路由表仅 `/api/v1/sites`→zcode-site;`ZCODE_OFFICIAL_ENDPOINT`+`_TOKEN` env 分发(32B base64url,envForSession 内存 map),Bearer 鉴权 | ❌ 仅 sites |
| cli znr-*.sock | Node REPL browser broker | ❌ |
| host↔cli stdio socketpair | 树内已建立(外部注入需 SCM_RIGHTS/ptrace,自杀级) | ❌ |
| host unix listen | 无(18 unix fd 全无名 socketpair state=03) | ❌ |

**electron↔host** = `utilityProcess.fork`(serviceName=ya("local-1")→zcode-host-local-1,env ZCODE_PROCESS_LABEL=local-1)+ parentPort SEQPACKET AF_UNIX socketpair(electron fd41↔host fd3,同 inode 17738612)。**同源 kernel**:chunk-SL5IL2MO.js(18.8KB)含 SocketProtocol(13B 帧头逐字节同 daemon)/ChannelServer/ChannelClient/MessagePortProtocol/serialize VQL + App 12 法会话面。

## B. linchpin 破解(② host-mismatch 根因)

会话 sess_18054d6e **local-host-bound**:tasks 行 host_id=**"local"**(桌面 host-local-1 登记)。daemon @45893 是 **Source Server 模式**:
```
caller @147703: sourceServerId = resolveCoreServerId() ?? hostname ?? "zcode-server"  // = 0fd4b358
createServerHostServices @137168:
  projectStorageHostId = remoteHostIdFromWorkspaceIdentity(
    buildServerRemoteWorkspaceIdentity({serverId, workspacePath:"/"}))               // → "remote:server:0fd4b358"
resolveDirectories(db, task, ownerHostId="local"):
  row.host_id("local") !== ownerHostId("remote:server:0fd4b358") → hostMismatch("owner")
assertRemoteTaskDirectories(ownerHostId, project, cwd):
  ownerHostId 非 local → 需 project → createSession 撞 "project.remote-project-required"
```
**症状链**:daemon WS `sendPrompt(content)`/`readSession` → "Session is not active"(ZCodeProtocolClient @60689);`resumeSession` → "project.host-mismatch.owner";`createSession` → "project.remote-project-required"。ownerHostId 由 ProjectStorage 构造固定(`this.ownerHostId = ownerHostId` @57395),**请求参数改不了**。

**ZCODE_PROCESS_LABEL**:全部 app-server(1727352/1730581/1866118/2553403/1908538)都带 `local-1`(非 host-mismatch 变量);`resolveCapabilities` @108924 `Boolean(ZCODE_PROCESS_LABEL)` → userScopeAvailable(用户级 skills,非 host 身份)。

## C. 桥 worker 骨架(已建+验+typecheck 0)

- **`cli/src/zcode/zcodeDaemonClient.ts`** — WS /ws + ChannelServer codec 客户端。codec:vql(LEB128)/ser/deser(tagged 0-6)/frame(13B)/encodeRequest(100)/encodeListen(102)/decodeBody。client:connect(Bearer 握手)/waitInitialized(200)/request(method,args,channel)→Promise(201/202)/listen→204 EventFire/dispose(103)/onEvent·onClose·onError/disconnect。ZCodeDaemonRpcError(rpcType+data)。**实跑:listSessions→真会话 ✓**。
- **`cli/src/zcode/shared/attached.ts`** — 桥 worker(codex runAttachedRuntime 同构)。ZcodeAttachedOptionsSchema{endpoint?,token?,sessionId,workspacePath,channel?,startedBy?}/resolveZcodeDaemonEndpoint(status.json+ingress-token,loopback+same-user 600 校验)/validateZcodeAttachEndpoint/loadedSessionIds/requireLoadedSession("Open it in the owning desktop first; HAPI will not cold-resume")/**ZcodeAttachedSession 门面**(sendPrompt/readSession/readSessionMessages/readSessionEvents/listSessionSubagents/interruptSession/getAppUsageStats/subscribe)/runZcodeAttachedRuntime 生命周期(connect→requireLoadedSession→onReady→stop loop)。**实跑:endpoint✓ connect✓ 门面 readSession→"not active"✓ 生命周期→codex 式错误✓**。

### 方法映射(hapi session/* → daemon ChannelServer zcode-agent)
session/send→**sendPrompt** · session/read→readSession · session/messages→readSessionMessages · session/subagents→listSessionSubagents · session/stop→interruptSession · session/usage→getAppUsageStats · session/subscribe→subscribeSession(EventListen 102,待验外部名)

### 探测脚本
`/tmp/p6probe/daemontest/{codec,verify,verify2,verify3,send,send2,send3,host,selfcreate,hostws}.mjs` · `cli/src/zcode/{zcodeDaemonClient,shared/attached}.probe.ts`(bun 跑)

## D. 截 2 待办

1. **② local 身份破解**(主线):daemon app-server 解析 local task 时带 ownerHostId="local"(绕 createServerHostServices 的 source-server remote 派生)。两攻法:⑴ 请求层(正确 project ref + local workspaceIdentity)⑵ daemon 层(改 spawn 配置/sourceServerId 解析)。
2. **hapi binding/runtime 接线**:withThreadOwnership / startAttachedControl / saveRuntime / conversationHistoryDiverged guard(codex attached.ts 同构)。
3. **loadedSessionIds 发现 tune**:existing-only → [](app-server 未加载会话);discovery 宜 start-if-needed。
4. **subscribeSession 外部方法名 + EventListen 推送验**(zcode-agent 无 subscribeSession,会话事件走 readSessionEvents 拉 或 EventListen 102 推)。
5. **commands/zcodeAttach.ts**(`hapi zcode-attach <session>`)+ runner 接线(zcodeRemoteLauncher 用 attached runtime 替 spawn)。

---

# 截 2 终章 — ② 破解(社区源码路径)+ 收官(2026-12-13)

## ② 破解 = env 开关 patch(社区源码定案)

**金矿**:[zai-org/ZCode 已开源](https://github.com/zai-org/ZCode)(Agent CLI + runtime 源码)。`packages/services/src/node.ts` `createServerHostServices`:options 接口**已有** `projectStorageHostId?: string`(注释:"可信 Server Core 注入"),但函数体无视它、无条件派生 remote —— **接口在、接线缺**。

**Patch**(本地 `~/.local/opt/zcode-server/zcode-server-linux-x64/runtime/server-core.js` 赋值行,唯一):
```js
const projectStorageHostId = process.env.ZCODE_SERVER_STORAGE_HOST_ID
  || remoteHostIdFromWorkspaceIdentity(buildServerRemoteWorkspaceIdentity({ serverId: options2.sourceServerId, workspacePath: "/" }));
```
- 备份:`server-core.js.bak-pre-localpatch-1350`;**升级 runtime 需重打**(补丁内注释已写明)
- daemon 启动:`ZCODE_SERVER_STORAGE_HOST_ID=local server-cli.js serve --supervisor`(现常驻 systemd user unit `hapi-zcode-daemon.service`)

**硬验全绿**(port 45325):resumeSession(原参数)→ OK(host-mismatch 消失);sendPrompt → `{accepted:true,stateRevision:1},100`;二次 sendPrompt → "A prompt is already running"(turn 在跑);readSessionMessages → 3 条新建 assistant 消息(2 条 completed)—— daemon 引擎端到端跑通 turn。

## 桥件清单(全 typecheck 0)

`cli/src/zcode/zcodeDaemonClient.ts`(codec+WS client)· `cli/src/zcode/shared/attached.ts`(桥 worker+hapi binding:bootstrapSession+Metadata.zcodeRuntime)· `cli/src/zcode/zcodeDaemonTransport.ts`(ZCodeBackendTransport 适配器+事件尾)· `cli/src/commands/zcodeAttach.ts`(hapi zcode-attach,--list 实跑)· `cli/src/zcode/zcodeRemoteLauncher.ts`(HAPI_ZCODE_ATTACH_DAEMON=1 注入)· `shared/src/schemas.ts`(Metadata.zcodeRuntime)· zcodeBackend transport 注入(options.transport?)。

**用法**:`hapi zcode-attach <sess> --workspace <wp>`(前台桥);launcher:`HAPI_ZCODE_ATTACH_DAEMON=1 hapi zcode …`(手机 turn 经 daemon 引擎)。

## 待办(下一程)

1. **桌面 live 可见**:官方 Source Server 注册(hosts 表已有 remote:server:0fd4b358 行;桌面设置页添加设备 → lhe WS 消费 daemon 流)。
2. **上游 PR**:node.ts 函数体接 options.projectStorageHostId(3 行)—— 草稿 docs/PR_DRAFT_zcode_server_local_identity.md。
