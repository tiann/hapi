# 路 A 截 2:ZCode 桌面 host(zcode-host-local-1)@TCP 32875 RPC 协议挖掘

> 调查日期:2026-12-13。只读调查(活体探测 + asar 源码解析),未杀 host-local-1(1908402)/electron(1908007)。
> 前置:截 1 结论 `hapi/docs/PATH_A_ZCODE_DAEMON_SOCKET.md`(daemon @45893 WS /ws + SocketProtocol 13B 帧 + ChannelServer RPC)。
> 活体:pid 1908402(zcode-host-local-1,electron utilityProcess fork)/ 1908007(electron main)/ 1908537·1908538·1909314·1944297(桌面 zcode-cli app-server)/ 1727352(daemon app-server)/ 2553403(hapi runner 的 app-server,ppid 2553343=bun)。

---

## TL;DR(一句话判定)

**@32875 不是 RPC——是 host 进程内 CloudContent 服务的 resourceOrigin HTTP 媒体服务器**(lazy `listen(0,"127.0.0.1")` + `unref()`,发 published content bundle 的 `/<leaseId>/<path>`,未知路径/扩展名一律 `writeHead(404).end()` 空体)。host-local-1 的**真 RPC 面是 ChannelServer(与 daemon 同源 kernel:SocketProtocol 13B 帧 + serialize/VQL),但传输是 MessagePort**——electron main 经 utilityProcess parentPort(SEQPACKET socketpair)持有 base attachment,renderer/web-remote 经 `attach-service-port` 消息拿 MessageChannelMain 的 port。**host 无任何外部可 attach 的 TCP/WS RPC 端口**;WS 在 host 侧只作**客户端**(Source Server 连接器:info GET → capability POST → WS + header)。cli app-server 自己的两个 unix socket 面(endpoint.sock=插件命令反代、znr-*.sock=Node REPL browser broker)也都不是会话 RPC。**路 A 桥要落到活会话引擎(1908538),只能走 ② daemon 路线带 local 身份(或 runner 自 spawn 的 local-labeled app-server 直连 db.sqlite),@32875 方向死路。**

---

## ① @32875 真协议判定:CloudContent resourceOrigin HTTP 媒体服务器

**是什么**:host-local-1 进程内 `createCloudContentService`(minify 名 `NY`,out/host/index.js)的懒起 HTTP server。服务"published media bundle"(云内容/站点资源)的本地读取:`prepare({bundle})` → 解 leaseId → `resourceOrigin()` 首次调用时才 `d.listen(0,"127.0.0.1")`(ephemeral,32875 在 32768–60999 动态段,吻合 fd 57 创建于 Dec 12 11:40 晚于进程启动 Dec 11 10:14)→ `d.unref()`(不保活进程)。URL 形态 `${origin}/${leaseId}/${entry}`。

**为什么不是 media-preview server**(另一个 port:0 的 http server,需判别):
- media-preview 的 404 走 `Jl=writeError`:`writeHead(404,{"Content-Type":"text/plain; charset=utf-8"})` + body `"Not found"`(非 `/__zcode_media/` 前缀路径)。
- CloudContent 的 404 走 `if(!P){f.writeHead(404).end()}`(P=扩展名映射 miss)与 `c.read` throw → `.catch(()=>{f.headersSent||f.writeHead(404),f.end()})`——**无 Content-Type、空 body**。
- 活体探测(2026-12-13 03:55–03:59 GMT):`GET /`、`GET /__zcode_media/`、`GET /foo/bar.html`、`GET /<lease>/index.html`、`GET /<lease>/test.png`、`POST /`(JSON-RPC body)、`HEAD /` **全部** `HTTP/1.1 404 Not Found` + Date/Connection/Keep-Alive/`Transfer-Encoding: chunked`,**零 Content-Type、零 body** → CloudContent 指纹,media-preview 排除。
- 旁证:`~/.zcode/v2/cache/content-bundles/71ecf548-9958-44dc-87f0-d44366f1c83e/` 真实存在(staging + 2 个 lease 目录,mtime Dec 13 00:08)= CloudContent 服务确被 prepare 过;lease 探针 404 因 lease TTL 7200s 已过期(00:08 → 11:59 > 2h),`c.read` 抛 → 空 404,自洽。
- 注册点:`.register(Xu, NY({publishedAssets:Xo, cacheRoot:Vl(pn(),"cache","content-bundles",y9e())}))` —— Xu=CloudContent 服务键,host service collection 单实例 → 单 listener = 32875。

**排除项**:
- off-peak mock gateway(`N.listen(W,"127.0.0.1")`):需 `ZCODE_OFFPEAK_MOCK==="1"`,日志零 mock 行,且其 400/代理指纹不符(日志里只有 `off-peak-task.list` RPC 调用,是任务服务不是 mock 网关)。
- windows-runtime-host 控制 server(`C.listen(n)`,node:net):控制通道是**文本行事件**(`ready <N>`/`started`/`root <N>`/`empty`,"Invalid runtime control event"),HTTP GET 进去不会回 404;且 ss 无 host↔cli TCP 连接。
- CUA transport reservation(`LBe` net server,unix socket + `.host-reservation`/`.pending` 文件):unix socket,host 的 18 个 unix fd 全是无名 socketpair(state=03 connected),无 path listener → 未激活。
- **裸二进制 → `HTTP/1.1 400 Bad Request`**:node:http 请求行解析失败,确认 32875 是纯 HTTP server(非字节嗅探三面体,与 daemon @45893 的 HTTP/WS/raw-TCP 嗅探不同)。

## ② WS/RPC 路径 + 鉴权

**32875 上:无 WS/RPC 路径**(纯媒体 HTTP,盲探 15+ 路径全 404 得证)。host 的真 RPC 面全在 **MessagePort**:

### host ChannelServer 的两个 attachment 入口(均 electron 树内)
1. **base attachment(parentPort)**:host 启动初始化末尾 `ts.attach({requestId:"init-local-<uuid>", attachmentId:"base-<uuid>", clientMode:"desktop-continuous", scope:{kind:"local"}, port:s})` → `uf("base-attachment-ready")` + 日志 "local services ready, all channels registered"。`s` 为 utilityProcess IPC port(parentPort)。
2. **AttachServicePort(renderer/web-remote)**:out/main 侧
   ```js
   let {port1:R, port2:x} = new MessageChannelMain();
   hostProc.postMessage({type:"attach-service-port", requestId, attachmentId,
       clientMode:"desktop-continuous", scope:{kind:"local"}}, [x]);   // port2 → host
   win.webContents.postMessage("zcode:...ServicePort", meta, [R]);      // port1 → renderer
   ```
   host 侧 handler:`if(o.type===Qt.AttachServicePort){ if(!s) error("attach-service-port message missing MessagePort"); ... ts.attach({...o, port:s}); s.once("close",()=>ah.delete(o.attachmentId)) }`(coordinator 未 ready 时进 `ah` 延迟队列)。remote scope 变体:`{kind:"remote", sourceServerId, remoteSessionId, workspacePath, workspaceIdentity}` + `ScopedServicePort`。
3. **attachLocalHost(out/main)**:`w.postMessage({type:"attach-service-port", requestId:"shared-host-request-<n>", attachmentId:"shared-host-attachment-<n>", clientMode:"web-remote-replayable", scope:{kind:"local"}}, [port2])` → 返回 `{entryId:"desktop-host:<windowId>", attachmentId, process, port}`。web-remote(浏览器远程)客户端经 desktop host 拿本地服务——port 仍由 main 持有/转发,**树内**。

Qt 消息枚举(main→host):`…-workspace-session / set-terminal-owner / attach-service-port / detach-service-port / dispose / broadcast / broadcast-claim-result / …`。

### host 的 WS = 客户端面(Source Server 连接器,非服务端)
out/host/index.js `lhe(e,t)`(连接入口)+ `v7e/connectNodeWebSocket` + `h7e/wrapNodeWebSocket` + `dhe`:
```
che(url)            → {infoUrl, hostWsUrl}(http(s)↔ws(s) 协议互换派生,HT() 规整 path)
y7e=fetchServerInfo → GET authenticatedUrl(E$(url,token): token 进 ?token= query param,
                      可选 Bearer header)→ Rx.safeParse(serverInfo)
w7e                 → POST → _x.safeParse({capability})("Host capability request failed")
ahe({url:hostWsUrl, headers:{...r, [Tx]:capability}, onSocketCreated})
dhe(ws,...)         → new Vx(wrapNodeWebSocket(ws))      // SocketProtocol over WS
                    + new $f(o)                           // ProtocolMessage(export _)
                    + new zf(o,"desktop-resource")        // ChannelServer(role=desktop-resource)
                      .registerChannel(z1, topicResourceChannel)
失败文案:"Source Server RPC protocol was not initialized"
```
`wrapNodeWebSocket` 适配:`write(a){ws.readyState===OPEN && ws.send(a.buffer)}`、`end(){ws.close()}`、onData/onClose/onEnd Emitter。**方向:桌面 host 作为客户端连 source server(daemon 类)**;连上后 `n.services.zcodeAgentService.syncD…`(zcode-agent 服务面在客户端侧可用)。

### cli app-server(zcode-cli)自己的两个 unix socket 面
1. **official command endpoint**(`xKn/createOfficialCommandEndpoint`,zcode.cjs):
   - 路径:`mkdtemp(tmpdir(),"zcode-official-")` + `/endpoint.sock`(win32:`\\.\pipe\zcode-official-<pid>-<randomBytes(8)hex>`)。
   - **协议:HTTP over AF_UNIX**(`node:http createServer`)。
   - **鉴权:`Authorization: Bearer <32B base64url session token>`**;`BKc=readBearerToken`(`/^Bearer\s+(\S+)$/i`)→ map `o`(token→sessionId)miss → **403** `{"code":2007,"msg":"unknown session token","data":null,"logid":""}` + 响应头 `X-ZCode-Official-Endpoint-Error: invalid`(常量 VBt)。
   - **路由表**:`bKn=[{prefix:"/api/v1/sites", pluginId:"zcode-site"}]`——仅 sites 前缀;其它 → 403 `path is not allowed: <pathname>`。
   - 转发:`POST` 且匹配 FKc → `a.get(sessionId)?.onSiteDeploymentRequested()`;`resolveHeaders({pluginId,targetOrigin,workspace})`(credential store 取身份)→ 失败 401 `{VBt:"unauthenticated"}`/502 auth;成功则 forward 到 `resolveZCodeApiOrigin()`(z.ai 云)`${A}${pathname}`,带 LKc 白名单透传头 + `X-ZCode-App-Version` + **`X-Zcode-Session-Id: <sessionId>`**,流式回写;网络错 → 502 `network`。
   - **token 分发**:`envForSession(sessionId, workspace, deployHook)` → `{ZCODE_OFFICIAL_ENDPOINT:<sock路径>, ZCODE_OFFICIAL_ENDPOINT_TOKEN:<token>}`(iFe/sFe 常量实锤);服务接线 `officialCommandEnv:r((et,xe,ye)=>Le.envForSession(...))`,同包 `sourceTitle:"electron"`、`ZCODE_CUA_PERMISSION_BROKER_SOCKET` 等。
   - **活体实证**:`curl --unix-socket /tmp/zcode-official-LuEyGg/endpoint.sock http://official-endpoint/` 与 `…/api/v1/sites` 均 → 403 code 2007 unknown session token(无 token 探针;token 由宿主经 env 注入插件命令环境,未泄露)。**注意:盲探曾在 32875 上试过 `/api/v1/sites` → 404,路由真身在 cli 的 endpoint.sock,不在 32875。**
   - 归属(ss -xlp 活体):1908538→LuEyGg(fd49)、1909314→cVxNYp(fd66)、1944297→LMflT3(fd31)、**2553403(hapi runner 的 app-server)→MIp5Hr(fd47)**;1908537 与 daemon app-server 1727352 无 endpoint.sock(懒起,首次 envForSession 才 listen)。
2. **znr-*.sock**:`kAc(platform)` → `/tmp/znr-<uuid>.sock`(win32:`\\.\pipe\zcode-node-repl-<uuid>`),`xAc` = **Node REPL browser broker**(`node_repl.browser_broker.connection.dropped` 日志事件,token 走自定义 header)。每个 cli 一个(1908537→c2619658、1908538→6c65c262、1909314→234b3258、1944297→b53b5671、1727352→54febae6)。/tmp 共 10 个 znr 文件(历史残留 + 在听)。**同样非会话 RPC。**

### host↔cli 链路
- spawn:`zcode-cli` + **`spawnArgs:["app-server","--stdio"]`**(zcode.cjs GLM 配置实锤:`binaryEnvVar:"GLM_BINARY_PATH", bundledResourceDir:"glm", version:"0.13.3", nativeConfigDir:".zcode/cli", nativeConfigFileName:"config.json"`;host 侧变体含 `--prepare-storage --cwd`、env `ELECTRON_RUN_AS_NODE=1`、`ZCODE_AGENT_SERVER_CWD`)。
- 活体:1908538 fd 0/1/2 = 3 对 AF_UNIX socketpair(host fd 50/54/56 ↔ cli,inode 相邻 17718160/61 等);另有 host↔cli 共享 inode 17738698(双方 fd34)/17740197(cli fd48 ↔ host fd48)——spawn 时双端继承的 socketpair。
- 协议 = **ZCode Agent stdio 协议**(与 hapi runner spawn 的是同一命令同一协议;hapi 已会说)。`new Vx(`(SocketProtocol)全 out/host 仅 1 处(dhe/WS)→ **host↔cli 不走 SocketProtocol**。
- cli 1908538 还开着 `~/.zcode/cli/db/db.sqlite`(+wal/shm,fd 26-28)= 共享会话 store;TCP 出站:ov_proxy 127.0.0.1:1933、v100 网关 100.66.84.6:8090 ×2、z.ai 云。**无 32875 回连。**

## ③ 是否 ChannelServer RPC(同 server-core 源码?)——**是,同源 kernel**

out/host/**chunk-SL5IL2MO.js**(18.8KB,rpc kernel chunk)完整类清单(minifier `i(this,"Name")` 保留名):
`SocketProtocol`、`MessagePortProtocol`、`ChannelServer`、`ChannelClient`、`LoggingChannelServer`、`LoggingServerChannel`、`NetworkTelemetryChannelServer`、`NetworkTelemetryServerChannel`、`ProtocolMessage`、`BufferReader`、`BufferWriter`、`ChunkStream`、`serialize`/`deserialize`(VQL)、`encodeRpcJsonValue`/`decodeRpcJsonValue`、`writeProtocolMessage`、`toService`/`fromService`、`isProxyMethodNotFoundError`/`proxyMethodNotFoundMessage`、`isMessagePortFlowControl`、`readIntVQL`/`writeInt32VQL`、`CancellationTokenSource`、`DisposableStore`、`Emitter`。

- **SocketProtocol 帧格式与 daemon 逐字节一致**(截 1 记忆卡对照):`writeUInt8(type,0)` + `writeUInt32BE(id,1)` + `writeUInt32BE(ack,5)` + `writeUInt32BE(data.byteLength,9)`,data 自 13;`send(e){this.writeMessage(new B(1,0,0,e))}`(type 1=Regular)。构造:`V=class{constructor(e){this.socket=e; this.disposables.add(e.onData(t=>{this.chunkStream.acceptChunk(t),this.readMessages()}))}}`。
- 装配链(index.js `Ett(e,t,n,r="desktop-continuous",o={kind:"local"},s,a)`):`u=w$(e)` → `p=new Gh(u)`(传输协议,Gh=kernel export f)→ `new zf(p,"host",1e3,n)`(**zf=ChannelServer**,role="host",timeout=1000ms,deferInit)→ `new R2(f,Ptt)`(LoggingChannelServer,logRpc=Ptt)→ `new A2(g)`(NetworkTelemetryChannelServer)→ `exposeOnChannelServer(server,services,overrides,{allowedChannels,clientMode,…})`。日志 `creating ChannelServer (deferInit=…)` + `[rpc:register] channel "<name>"`(活体:media-preview 通道随每次 attachment 注册)。
- **server-core.js(daemon,5.8MB 未压缩)对照**:SocketProtocol×3、ChannelServer×10、ZCODE_OFFICIAL_ENDPOINT×6、desktop-continuous×48、MessagePortProtocol×0(daemon 无 electron 故无 MessagePort 传输)、`host-local`×1(仅 PromptAttachmentTransfer 通道注释)、`zcode-host`×1(`isLikelyZCodeOwnerCommand` 终端 owner 检测 `/\bzcode-host(?:-|$)/`)、`ZCODE_PROCESS_LABEL`×2(`resolveCapabilities: isDesktopRuntime = options.isDesktopRuntime ?? Boolean(process.env.ZCODE_PROCESS_LABEL)` → userScopeAvailable,**desktop-only 能力判据**)。→ **同一 rpc kernel 两个发行形态**:daemon=SocketProtocol over WS /ws(服务端),desktop host=MessagePortProtocol over electron IPC + SocketProtocol over WS(客户端)。
- **host 侧会话面存在**:out/host bundle 含 App 12 法完整 enum `["listSessions","readSession","createSession","forkSession","sendToSession","waitSessions","interruptSession","renameSession","listProjects","openSession","setSessionArchived","setSessionPinned"]`(zod schema SR/OR…逐法)+ 实现 `async sendToSession(r,o){…e.execution.sendToSession(r,s,a)…}` + appControl 映射(`appControlSendToSession:qe.sendToSession.method` 等)。**即 host ChannelServer 暴露与 daemon zcode-session 同名的会话面——但只在 MessagePort 传输上。**

## ④ electron↔host 连接方式:utilityProcess.fork + parentPort socketpair(非 32875)

- out/main/index.js `rx(e,t,r,o,n)` = spawnHostProcess:
  ```js
  let d = utilityProcess.fork(Eu, [], {
    serviceName: ya(t),                    // t="local-1" → "zcode-host-local-1"
    execArgv: [...Gd?[`--inspect-brk=${Gd}`]:[], "--no-warnings"],
    env: {...hn(o.hostProcessLocalEnv), ...ZP(), ZCODE_PROCESS_LABEL: t,
          ...darwin?{ZCODE_CUA_LAUNCHER_PID}: {}, ...desktopContextPromptEnabled?{[Yd]:"1"}:{}}
  });
  logger.info(`[spawnHostProcess] forked host process for (${t}), pid=${d.pid}`);
  ```
  - 进程名来源:utilityProcess serviceName → comm `zcode-host-loca`(15 字符截断);`OM(e,t){if(t?.startsWith("zcode-host"))return "host"; if(t?.startsWith("zcode-agent"))return "agent"; …}` 按前缀归类。
  - host 模块路径(日志 Dec 10 旧 run 实锤):`[spawnHostProcess] host module path: …/resources/app.asar/out/host/index.js`(zcode-extract 皮肤壳 `resources/app/main.js` 只影响 main 入口,host 仍从 orig/app.asar 加载)。
  - IPC 活体:electron main **fd 41** ↔ host **fd 3** = 同 inode 17738612,`/proc/net/unix` **type=0005(SOCK_SEQPACKET) state=03,抽象名 @af046** = utilityProcess parentPort socketpair。host 侧 `postToMain: e=>{if(!ht)throw new Error("parentPort unavailable"); ht.postMessage(e)}`(ht=parentPort)。
  - host 自报 `[memory] role=utility_host`;main 侧 `[host-log] (local-1) [host] [pid:1908402] [zcode-host] [rpc:call] <channel>.<method> OK` = main↔host IPC RPC 日志(window-controller/remote-projects/project/zcode-task/off-peak-task/marketing-touch/…;`Unknown channel: marketing-touch` 为 main 侧未注册通道报错)。
  - 同族 utility 子进程:zcode-cron-scheduler(`ZCODE_PROCESS_LABEL:"scheduler"`)、zcode-preinstalled-tools(`"preinstalled-tools"`);electron main 共 9 个 utility 子进程。
  - **结论:electron↔host = utilityProcess IPC(socketpair + postMessage),@32875 与之无关**(32875 当前零入站连接,且是 host 自己的 CloudContent 出站媒体面)。

## ⑤ 路 A 桥 attach host-local-1 可行性结论

### 直接 attach:**不能(无外部 RPC 面)**
| 候选面 | 判定 | 依据 |
|---|---|---|
| TCP 32875 | ❌ CloudContent 媒体 HTTP | 空 404 指纹 + cache/content-bundles lease 实证 + 全路径探测 |
| host ChannelServer 会话面(App 12 法) | ❌ 仅 MessagePort | parentPort(base attachment)+ attach-service-port(MessageChannelMain 端口移交,electron 树内);MessagePort 不可从树外 transfer |
| host WS | ❌ 仅客户端 | lhe/connectNodeWebSocket 连 source server;host 无 WS 升级 handler(out/host 零 "sec-websocket") |
| cli endpoint.sock | ❌ 插件命令反代 | 路由表仅 /api/v1/sites→zcode-site;Bearer token 经 envForSession 注入;活体 403 code 2007 |
| cli znr-*.sock | ❌ Node REPL browser broker | kAc/xAc + node_repl.browser_broker 日志事件 |
| host↔cli stdio socketpair | ❌ 树内已建立 | 外部注入需 SCM_RIGHTS/ptrace(自杀级手段) |
| host unix listen | ❌ 无 | 18 个 unix fd 全无名 socketpair(state=03),零 path listener;CUA reservation 未激活 |

### 可行路线(按推荐序)
1. **② daemon 路线带 local 身份(主线)**:daemon @45893 的 app-server 解析 task owner 时带 `local` 身份(绕开 `project.host-mismatch.owner`,ownerHostId 当前=daemon serverId `remote:server:0fd4b358`)。截 2 新线索:server-core `resolveCapabilities` 以 `Boolean(process.env.ZCODE_PROCESS_LABEL)` 判 desktop runtime——**daemon spawn app-server 时注入 `ZCODE_PROCESS_LABEL=local-1`** 可同时拿到 userScopeAvailable(desktop-only skills/agents 能力)并对齐 host 侧环境;host-mismatch 的 ownerHostId 解析是另一半。
2. **runner 自 spawn app-server 直连(现状已在走)**:活体实证 **hapi runner(bun 2553343,`hapi/cli/src/index.ts zcode --resume sess_18054d6e`)已 spawn 2553403(zcode-cli,`ZCODE_PROCESS_LABEL=local-1`,endpoint.sock MIp5Hr)**——runner 侧 app-server 已经带 local-1 标签直读 db.sqlite。双进程缺口不在"runner 没身份",而在**桌面 1908538 与 runner 2553403 各持一份内存会话引擎、own-turn 只写 db.sqlite 无 live 广播**。桥的本质 = 让两边收敛到**同一个 app-server 实例**(路线 1 的 daemon 单例,或 runner 的 2553403 成为唯一引擎 + 桌面经 daemon/source-server 客户端面接入——注意 `lhe` 连接器证明**桌面 host 本来就支持作为 WS 客户端连 source server 的 ChannelServer**,若 daemon 把桌面 workspace 当 source-server 注册,桌面视图即可消费 daemon 引擎的 live 流,这是截 1+截 2 合流的第三形态)。
3. **(理论)ptrace/SCM_RIGHTS 注入 host 的 parentPort socketpair**:能拿到 MessagePortProtocol 会话面,但自杀级(冻 1908402/1908007 风险)。**不推荐,仅记录存在性。**

### 桥 worker 接线要点(若走 1/2)
- daemon WS /ws 协议照截 1:SocketProtocol 13B 帧 + ChannelServer RPC body(`serialize([type,id,channelName,method]) ++ serialize(args[])`,args 必须数组包裹),type 码 100/101/102/103/200–203。
- 会话面方法:zcode-agent 8 法 / zcode-session App 12 法(listSessions/readSession/sendToSession/waitSessions/interruptSession/…)。
- host 侧等价通道名(若将来做 MessagePort 桥):attachment 服务 + zcode-session/appControl(方法名同 enum)。
- endpoint.sock 若要用(站点部署类命令):`ZCODE_OFFICIAL_ENDPOINT`+`ZCODE_OFFICIAL_ENDPOINT_TOKEN` env 对,HTTP over unix socket,`Authorization: Bearer <token>`,路径须 `/api/v1/sites…` 前缀。**token 不在任何落盘文件**(envForSession 内存 map,n.set/o.set),只能从持有 env 的调用方(宿主进程)取。

## ⑥ 证据清单

### 活体(2026-12-13)
- `ss -tlnp`:`127.0.0.1:32875 users:(("zcode-host-loca",pid=1908402,fd=57))`——host **唯一 TCP listen**;fd 57 创建时间 Dec 12 11:40(进程启动 Dec 11 10:14)→ 懒起。
- `ss -tnp`:host 仅 1 条出站 `192.168.1.163:36200 → 182.50.15.221:443`(z.ai);**32875 零入站**。
- `/proc/1908402/fd`:fd 0/1/2→/dev/null(非 stdio 桥);fd 3→socket 17738612;fd 33→orig/app.asar;fd 37/38/42/43/44/59/60→tasks-index.sqlite(+wal/shm);fd 57→27491798(32875)。
- `/proc/net/unix`:17738612 = `type 0005(SEQPACKET) state 03 @af046`;electron main 1908007 **fd 41 同 inode** → utilityProcess IPC 对。
- host 18 个 unix fd 全 `type 0001 state 03` 无名 socketpair(fd16/17/20/40/45-51/53-56/58)→ 无 unix listen。
- cli 1908538 fd 映射:0/1/2=socketpair(17718161/63/65 ↔ host 17718160/62/64);**fd29 LISTEN /tmp/znr-6c65c262….sock;fd49 LISTEN /tmp/zcode-official-LuEyGg/endpoint.sock**;fd26-28=`~/.zcode/cli/db/db.sqlite`;TCP:→127.0.0.1:1933(ov_proxy)、→100.66.84.6:8090(v100 网关)×2、→云。共享 inode:host fd34↔cli fd34(17738698)、host fd48↔cli fd48(17740197)。
- `ss -xlp | grep zcode-official`:4 个 endpoint.sock listener(1908538/1909314/1944297/**2553403**)。
- 2553403:ppid 2553343 = `bun …/hapi/cli/src/index.ts zcode --resume sess_18054d6e-e7ac-4f28-a857-ce93b7e352e1`;environ `ZCODE_PROCESS_LABEL=local-1`。
- `curl --unix-socket /tmp/zcode-official-LuEyGg/endpoint.sock http://official-endpoint/` → `403` + `X-ZCode-Official-Endpoint-Error: invalid` + `{"code":2007,"msg":"unknown session token","data":null,"logid":""}`(/api/v1/sites 同)。
- `curl http://127.0.0.1:32875/{,/__zcode_media/,/foo/bar.html,<lease>/index.html,<lease>/test.png}` + POST + HEAD → 全 `404` 空体无 Content-Type chunked。
- `~/.zcode/v2/cache/content-bundles/71ecf548-…/{staging,570aac77…,d5f34e2c…}`(Dec 11 21:02 / Dec 13 00:08)。
- tasks-index.sqlite(node:sqlite 只读):hosts 表 = `local`(kind=local,target_json=NULL)+ `remote:server:0fd4b358-ac71-43fc-bc2c-0227c7ddc080`(kind=server,target_json=NULL)——**hosts 表不存 endpoint/端口**;projects 表 host_id="local"(Qcode、zcode-HAPI)。
- 日志:`~/.zcode/v2/logs/2026-12-1{0..3}.log`:`[spawnHostProcess] forked host process for (local-1)` + `host module path: …/out/host/index.js`(Dec 10);`[host-log] (local-1) [host] [pid:1908402] [zcode-host] [rpc:call] …`(main↔host IPC);`[memory] role=utility_host`;`[rpc:register] channel "media-preview"`(每 attachment);`creating ChannelServer (deferInit=…)`;"32875" 在日志中仅子串假阳性(328756/1796949532875)。

### 源码(asar 解析:header P=8360784,dataStart=8360792;抽取件在 /tmp/hostdig/{host,main}/)
- `resources/orig/app.asar` → `out/host/` 15 文件(index.js 2.49MB、chunk-SL5IL2MO.js 18.8KB kernel、chunk-CT5CTCKE.js 322KB、chunk-LKOZGWCO.js 929KB 等)+ `out/main/` 24 文件(index.js 1.05MB、chunk-HB6RLGT7.js 895KB 等)。
- `resources/app/{README.txt,main.js,package.json}` = QCode 皮肤注入壳(`require('../orig/app.asar/out/main/index.js')` 转交原应用,内容未改)。
- out/host/index.js 关键符号:`Ett`(ChannelServer 装配工厂)、`Ny/createCloudContentService`、`u()=resourceOrigin`(`d.listen(0,"127.0.0.1")`+`unref`)、`Bge/listen`(media-preview,`port:0`)、`Y()` 媒体 handler(`S$="/__zcode_media/"` 前缀 → Jl writeError 404 text/plain)、`lhe/connectNodeWebSocket`、`h7e/wrapNodeWebSocket`、`dhe`(SocketProtocol over WS + ChannelServer "desktop-resource")、`y7e/fetchServerInfo`、`E$=authenticatedUrl`、`w7e`(capability POST)、`che`(URL 派生)、`xKn/createOfficialCommandEndpoint`+`BKc/readBearerToken`+`HBt/reject`+`TKn/withOfficialCommandEnv`、`iFe="ZCODE_OFFICIAL_ENDPOINT"`、`sFe="ZCODE_OFFICIAL_ENDPOINT_TOKEN"`、`VBt="X-ZCode-Official-Endpoint-Error"`、`bKn=[{prefix:"/api/v1/sites",pluginId:"zcode-site"}]`、`envForSession`、`Qt.AttachServicePort="attach-service-port"`、`postToMain`(ht=parentPort)、`kAc`(znr 路径)/`xAc`(REPL broker)、`spawnArgs:["app-server","--stdio"]`(GLM 0.13.3)、App 12 法 enum + sendToSession 实现 + appControl 映射、`exposeOnChannelServer`、`ts.attach({…port:s})`、`Stt`(local host init 预热)、`connectHost`(URL Server startup reconnect,hosts kind=server)。
- chunk-SL5IL2MO.js(kernel)`export{T as a,u as b,P as c,p as d,V as e,N as f,A as g,_ as h,ne as i,Ce as j,q as k,ge as l,ee as m,z as n}`:V=SocketProtocol(`writeProtocolMessage` 13B 头)、A=ChannelServer、q=LoggingChannelServer、z=NetworkTelemetryChannelServer、N=MessagePortProtocol(`port.start()`+addEventListener("message")+flowState)、_=ProtocolMessage;`serialize/deserialize`(VQL readIntVQL/writeInt32VQL)、`toService/fromService`、`isProxyMethodNotFoundError`。
- out/main/index.js:`rx`(spawnHostProcess,`utilityProcess.fork(Eu,[],{serviceName:ya(t),env:{ZCODE_PROCESS_LABEL:t,…}})`)、`OM`(zcode-host/zcode-agent 前缀归类)、`attachLocalHost`(`desktop-host:<windowId>`)、MessageChannelMain attach 流(port2→host attach-service-port,port1→renderer ServicePort/ScopedServicePort)、`Jx`(cron-scheduler fork)、preinstalled-tools fork。
- server-core.js(daemon,未压缩):`resolveCapabilities`(`ZCODE_PROCESS_LABEL` → desktop runtime)、`isLikelyZCodeOwnerCommand`(`/\bzcode-host(?:-|$)/`)、PromptAttachmentTransfer 注释("host-local 与 remote runtime 之间")、SocketProtocol/ChannelServer/ZCODE_OFFICIAL_ENDPOINT/desktop-continuous 计数(3/10/6/48)。
- 探测/抽取脚本:`/tmp/hostdig/{asarlist,asurextract,asurextract2,asurextract3,sqlread}.mjs`;截 1 探针 `/tmp/rpcprobe{,2,3,4,5}.mjs` 仍在。

### 遗留/未决(不阻塞结论)
- host↔cli stdio 帧格式未逐字节验证(hapi 已会说该协议,非本桥新需求)。
- `Tx`(capability WS header 名)与 `z1`(topicResourceChannel 通道名)常量字面值未抽出(minify 边界),不影响判定。
- 17738698 inode 在 /proc/net/{tcp,unix} 双缺席(读取竞态或特殊态),17740197 为 unix connected——共享 socketpair 结论不变。
- MIp5Hr(2553403)的 token 消费方(hapi 侧是否已读 ZCODE_OFFICIAL_ENDPOINT env)未查——主线桥接线时可确认。