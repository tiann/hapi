# ZCode Flavor 封装方案 + Tailscale 集成

> 给 [tiann/hapi](https://github.com/tiann/hapi) 增加一个 **ZCode** agent flavor,让 ZCode 会话能被手机/浏览器/Telegram 远程控制;并用 **Tailscale** 替代内置 tunwg relay 做网络层。
>
> - **分支**:`feat/zcode-flavor`(fork:`zealotq/hapi`,上游:`tiann/hapi`)
> - **依据**:hapi 源码精读 + ZCode `app-server` 活体 probe(4 轮,协议细节均为实测)
> - **状态**:方案已 review,修正内联于正文;变更记录见第二部分;协议参考见附录
> - **日期**:2026-12-10

---

## 0. TL;DR

| 问题 | 答案 |
|---|---|
| ZCode 能封装吗? | 能。`zcode app-server` 是一套**双向 JSON-RPC over stdio** 的完整控制协议,覆盖 hapi 所需全部原语:发消息、流式事件、远程审批、steering、用量、模型切换、子代理、todo |
| 走哪条路? | 仿 **Pi/Kimi flavor**:新建 `ZCodeSdkBackend` 实现 `AgentBackend` 接口 + 传输层 + 事件/权限转换器。**不复用 ACP**(ZCode 不说 ACP),但复用 hapi 全部共享基建(loopBase / sessionBase / runnerLifecycle / permissionAdapter / messageConverter / hub 同步 / Web UI) |
| Tailscale 要改代码吗? | **不用**。纯网络配置:`HAPI_LISTEN_HOST=0.0.0.0 hapi hub` + tailnet IP,或 Tailscale Serve 提供 HTTPS |
| 工作量 | 新增 ~14 文件 + 触碰 5 处注册点。核心新代码是 backend(传输 + 双向请求分发 + 事件/权限转换),约 1000–1500 行 |

---

# 第一部分:封装方案

## 1. 为什么 ZCode 优雅契合(三个关键洞察)

**洞察 ①:app-server 是完整的控制平面,不是只读观察器。**
实测确认:`session/create` 建会话、`session/send` 注入消息、`session/subscribe` 订阅事件流、`interaction/requestPermission` **反向请求审批**、`session/setMode/setModel/setThoughtLevel` 切配置、`session/usage` 查用量、`turn.steer*` 中途插话。

**洞察 ②:协议是双向 JSON-RPC,hapi 已有同构先例。**
ZCode Protocol 与 ACP 结构同构——stdio JSON-line + 服务端反向请求(`session/requestPermission` ↔ `interaction/requestPermission`)。`AcpSdkBackend` 就是干这个的。ZCode 不说 ACP,但传输层和分发模式照搬 Pi 的 `PiTransport`,方法名/事件形状换成 ZCode 的。

**洞察 ③:会话存储与 TUI/桌面共享。**
`session/list` 实测返回 TUI 创建的会话。本地↔远程 handoff 近乎免费:TUI 开的会话,app-server 直接能订阅和控制。

## 2. 架构映射:ZCode Protocol → hapi `AgentBackend`

`AgentBackend` 是契约(`cli/src/agent/types.ts`):

| `AgentBackend` 方法 | ZCode Protocol | 备注 |
|---|---|---|
| `initialize()` | spawn `zcode app-server --surface terminal` | 建传输层 |
| `newSession(config)` | `session/create {workspace:{workspacePath,workspaceKey}}` | **异步**:先推 `lifecycle{starting}`,应答 `requestRuntimePreferences` 后到 `ready` |
| `loadSession(...)` ⭐ | `session/resume` | **不在接口里**(AcpSdkBackend 扩展方法),backend 需自带 |
| `prompt(sessionId, content, onUpdate)` | `session/send {sessionId, content}` + `session/subscribe` | content 转 `{type:'text'}` 块 |
| `cancelPrompt(sessionId)` | `session/stop {sessionId}` | |
| `respondToPermission(...)` | 应答 `interaction/requestPermission` | **回传 option 内嵌的 `response` 对象**(见 §7) |
| `onPermissionRequest(handler)` | 监听 `interaction/requestPermission` | 转发给 hub 远程审批 |
| `setModel(sessionId, modelId)` | `session/setModel` | 模型列表来自 `state.updated` |
| `setConfigOption(...)` | `session/setMode` / `session/setThoughtLevel` | 权限模式 / 推理力度 |
| `getSessionModelsMetadata(...)` | 缓存 `state.updated.model.available` | 实测带 providerId/modelId/contextWindow |
| `getThoughtLevelConfigOption(...)` | 缓存 `state.updated.thoughtLevel` | |
| `disconnect()` | kill 子进程 | |

**服务端 → 客户端反向请求**(backend 必须应答,否则会话 15s 超时 unloaded):

| 方法 | 应答 | 优先级 |
|---|---|---|
| `session/requestRuntimePreferences` | `{nativeSearchEnhancementsEnabled: true, ...}` | **P0**(建会话必需) |
| `session/readReplyLanguage` | `{language: "en-US"}` | P0 |
| `interaction/requestPermission` | option 内嵌的 `response` 对象 | **P0**(远程审批核心) |
| `interaction/requestUserInput` | 用户输入 | P1 |
| `interaction/requestOfficialMcpAuthHeaders` | `{}`(可空) | P1 |
| `subagents/readRuntimeConfig` | `{}` | P2 |

## 3. 文件清单(review 修正版,~14 文件)

```
cli/src/zcode/
├── zcodeTransport.ts          # 双向 JSON-RPC:请求关联 + respond() + 事件分发
├── zcodeEventConverter.ts     # 9 段工具生命周期 + turn/delta → AgentMessage
├── zcodePermissionConverter.ts# interaction/requestPermission ↔ PermissionRequest(含 option.response 映射)
├── utils/zcodeBackend.ts      # ZCodeSdkBackend:AgentBackend + loadSession + state.updated 缓存
├── utils/permissionHandler.ts # ZcodePermissionHandler extends BasePermissionHandler
├── utils/config.ts            # 运行时配置(model/effort 解析)
├── loop.ts                    # zcodeLoop → runLocalRemoteLoop
├── runZcode.ts                # 入口:bootstrap → session → loop
├── session.ts                 # ZcodeSession extends AgentSessionBase
├── zcodeLocalLauncher.ts      # PTY 包 `zcode tui --resume <id>`
├── zcodeRemoteLauncher.ts     # extends RemoteLauncherBase,驱动 backend
├── titleSync.ts               # 会话标题同步(或复用 acpSessionTitle)
└── types.ts                   # 协议类型 + zod schema
cli/src/commands/zcode.ts      # CommandDefinition
```

**触碰点(5 处):**

| 文件 | 改动 |
|---|---|
| `shared/src/flavors.ts` | 加 `zcode` flavor 声明 + 并入 `Flavors` 对象 |
| `cli/src/commands/registry.ts` | 加 `['zcode', async () => (await import('./zcode')).zcodeCommand]` |
| `cli/src/agent/agentLaunchCommand.ts` | `DEFAULT_COMMANDS.zcode` + `HAPI_ZCODE_PATH` + Electron 包探测 |
| `shared/src/modes.ts` | (可选)ZCode 原生模式映射 |
| `cli/src/runner/buildCliArgs.ts` | runner 远程 spawn 时的 `--hapi-*` 内部参数解析 |

> 对照 Kimi 实际目录(`runKimi/loop/session/kimiLocalLauncher/kimiRemoteLauncher/kimiBackend/permissionHandler/config/titleWatcher/wireLocator/wireScanner/types/utils`),ZCode 体量相当。漏掉的必需件:`RemoteLauncherBase` 继承、`buildHapiMcpBridge`、`PermissionHandler`、title sync、`MessageQueue2` deferred batch、RPC effort handlers。

## 4. Flavor 声明

```ts
// shared/src/flavors.ts
const zcode = defineFlavor({
    label: 'ZCode',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'machine' },   // 模型来自 state.updated
    settingsFields: [],
    effort: {
        wireField: 'effort',
        valueSource: 'runtime-first',
        field: { kind: 'select', optionSource: 'model' },
        displayWireField: 'effort',
        defaultWhenUnset: false,
        withModelChange: true,
        launchGatedBySelectedModel: false,
    },
    permissionReplyStyle: 'generic',                            // 审批走 interaction/requestPermission
    permissionModes: ['default', 'acceptEdits', 'plan', 'yolo', 'autoReview'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    steering: { activeTurnState: 'steeringActive' },             // ZCode 有 turn.steerQueued/Drained
})

export const Flavors = { agy, claude, codex, dsh, copilot, cursor, gemini, grok, kimi, opencode, pi, zcode } satisfies ...
```

**权限模式映射**(hapi 枚举 → ZCode 原生,backend `setMode` 里翻译):

| hapi mode | ZCode mode | 语义 |
|---|---|---|
| `default` | `build` | 默认 |
| `acceptEdits` | `edit` | 自动接受编辑 |
| `plan` | `plan` | 规划模式 |
| `yolo` | `yolo` | 全放行 |
| `autoReview` | `guarded` | 危险命令单次确认 |

> 更激进:把 ZCode 原生 5 模式加进 `PERMISSION_MODES` 枚举(更忠实,但要动 web UI label/tone)。v1 先映射。

## 5. 传输层(核心新代码)

```ts
// cli/src/zcode/zcodeTransport.ts
import { JsonLineParser } from '@/utils/jsonLineParser'

type Pending = { resolve: (v: any) => void; reject: (e: any) => void }

export class ZCodeTransport extends JsonLineParser {
    private process: ChildProcessWithoutNullStreams | null = null
    private nextId = 1
    private pending = new Map<string | number, Pending>()   // 客户端请求关联
    private srvHandler: ((method: string, params: any, id: string) => void) | null = null
    private eventHandler: ((event: any) => void) | null = null

    start(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
        this.process = spawn(command, args, { cwd, env, stdio: ['pipe','pipe','pipe'] })
        this.process.stdout.setEncoding('utf8')
        this.process.stdout.on('data', (c: string) => this.feed(c))
        this.process.on('close', (code, signal) => { /* 清理 pending + 上报 */ })
    }

    /** 客户端 → 服务端请求,按 id 关联应答 */
    request<T>(method: string, params: any, timeoutMs = 15000): Promise<T> {
        const id = this.nextId++
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject })
            this.process!.stdin.write(JSON.stringify({ id, method, params }) + '\n')
            setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`timeout: ${method}`)) }, timeoutMs)
        })
    }

    /** 服务端 → 客户端应答(由 backend 调) */
    respond(id: string | number, result: any) {
        this.process!.stdin.write(JSON.stringify({ id, result }) + '\n')
    }

    onServerRequest(h: (method: string, params: any, id: string) => void) { this.srvHandler = h }
    onEvent(h: (e: any) => void) { this.eventHandler = h }

    protected handleLine(line: string) {
        const m = JSON.parse(line)
        if (m.method && m.id !== undefined) {
            // 服务端反向请求(requestRuntimePreferences / requestPermission / ...)
            this.srvHandler?.(m.method, m.params, m.id)
        } else if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
            const p = this.pending.get(m.id)
            if (p) { this.pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result) }
        } else if (m.method) {
            this.eventHandler?.(m)   // 纯通知事件
        }
    }
}
```

> 与 `PiTransport` 的唯一区别:**多了 `pending` 请求关联表 + `respond()` 反向应答**。Pi 是单向事件流,ZCode 是双向。

## 6. Backend(实现 `AgentBackend`)

```ts
// cli/src/zcode/utils/zcodeBackend.ts
export class ZCodeSdkBackend implements AgentBackend {
    private transport = new ZCodeTransport()
    private models: AgentSessionModelsMetadata | undefined
    private permissionHandler?: (r: PermissionRequest) => void
    private pendingPermissions = new Map<string, PermissionRequest>()  // requestId → 原始请求(含 options)

    async initialize() {
        this.transport.start(cmd, ['app-server', '--surface', 'terminal'], cwd, env)
        this.transport.onServerRequest((method, params, id) => {
            switch (method) {
                case 'session/requestRuntimePreferences':
                    this.transport.respond(id, { nativeSearchEnhancementsEnabled: true })
                    break
                case 'session/readReplyLanguage':
                    this.transport.respond(id, { language: 'en-US' })
                    break
                case 'interaction/requestPermission': {
                    const req = toPermissionRequest(params)            // 见 §7 转换
                    this.pendingPermissions.set(req.id, req)           // 存原始请求(含 options.response)
                    this.permissionHandler?.(req)                      // → hub 远程审批
                    break
                }
                case 'interaction/requestOfficialMcpAuthHeaders':
                case 'subagents/readRuntimeConfig':
                    this.transport.respond(id, {})
                    break
            }
        })
        this.transport.onEvent((e) => {
            if (e.method === 'state.updated') this.cacheConfigSnapshot(e.params?.patch)  // mode/model/permission/thoughtLevel
            if (e.method === 'session/event') this.onUpdate?.(convertZCodeEvent(e.params.payload))
        })
    }

    async newSession(config: AgentSessionConfig): Promise<string> {
        const res = await this.transport.request('session/create', {
            workspace: { workspacePath: config.cwd, workspaceKey: config.cwd }
        })
        return res.session.sessionId
    }

    async loadSession(config: AgentSessionConfig & { sessionId: string }): Promise<string> {
        const res = await this.transport.request('session/resume', { sessionId: config.sessionId, ... })
        return res.session.sessionId
    }

    async prompt(sessionId, content, onUpdate) {
        this.onUpdate = onUpdate
        await this.transport.request('session/subscribe', { sessionId, deliveryKind: 'web-remote-replayable' })
        await this.transport.request('session/send', {
            sessionId,
            content: content.map(b => b.type === 'text' ? b.text : '').join('\n')
        })
        // onUpdate 由事件流持续回调,直到 turn-complete
    }

    async cancelPrompt(sessionId) { await this.transport.request('session/stop', { sessionId }) }

    async respondToPermission(sessionId, request, response) {
        // ⭐ 关键:按 optionId 查回原始 option,回传它内嵌的 response 对象
        const original = this.pendingPermissions.get(request.id)
        const opt = original?.options.find(o => o.optionId === (response as any).optionId)
        this.transport.respond(original?.serverReqId, opt?.response ?? { decision: 'deny' })
        this.pendingPermissions.delete(request.id)
    }

    onPermissionRequest(handler) { this.permissionHandler = handler }

    async setModel(sessionId, modelId) { await this.transport.request('session/setModel', { sessionId, modelId }) }
    async setConfigOption(sessionId, configId, value) {
        const method = configId === 'mode' ? 'session/setMode' : 'session/setThoughtLevel'
        await this.transport.request(method, { sessionId, [configId]: mapMode(value) })
    }
    getSessionModelsMetadata() { return this.models }
    getThoughtLevelConfigOption(sessionId) { return this.thoughtLevel }

    async disconnect() { this.transport.kill() }
}

export function createZcodeBackend(): ZCodeSdkBackend { return new ZCodeSdkBackend({...}) }
```

## 7. 事件 + 权限转换器

**事件转换**(`zcodeEventConverter.ts`)——只处理这 4 类,其余 `v4/telemetry/*`、`process/mcpTelemetry` 在传输层 drop:

| ZCode 事件 | → AgentMessage |
|---|---|
| `session/event` `kind: reasoning_delta` | `{type:'reasoning', text: delta, live:!done}` |
| `session/event` `kind: text_delta` | `{type:'text', text: delta, live:!done}` |
| `session/event` `kind: tool_call`(完整 input) | `{type:'tool_call', id: toolCallId, name: toolName, input, status:'in_progress'}` |
| `session/event` `kind: tool_input_delta` | tool_call progress(流式 JSON input) |
| `session/event` `kind: result` / `tool_result` | `{type:'tool_result', id, output, status}` |
| `session/event` turn-complete(含 content/usage/stopReason) | `{type:'turn_complete'}` + `{type:'usage'}` |
| `computer-use/operation-event` `turn-started/completed` | thinking 状态翻转 |
| `state.updated` `status: running/idle` | onUpdate 状态 |
| `session/lifecycle/changed` `ready/unloaded` | 会话就绪门控 |
| `session/event` title payload | 会话标题 |

**工具调用 9 段生命周期**(probe 实测):
```
tool_input_start → tool_input_delta(流式 JSON)→ tool_input_end
→ tool_call(完整 input)→ scheduled → started → result → batch → tool_result
```

**权限转换**(`zcodePermissionConverter.ts`)——probe 实测的真实请求形状:

```json
// 服务端 → 客户端 interaction/requestPermission
{
  "requestId": "perm_...", "sessionId": "sess_...", "toolCallId": "call_...",
  "toolName": "Write", "input": {"file_path": "...", "content": "hi"},
  "reason": "Tool has side effects and requires approval", "riskLevel": "medium",
  "turnId": "turn_...",
  "options": [
    {"kind":"allow_once",  "name":"Allow once",                 "optionId":"allow_once",    "response":{"decision":"allow","reason":"Approved once"}},
    {"kind":"allow_always","name":"Always allow in this project","optionId":"allow_project", "response":{"decision":"allow","permissionUpdates":[{"behavior":"allow","rules":[{"toolName":"Write","ruleContent":"..."}],"type":"addRules"}]}},
    {"kind":"deny",        "name":"Deny",                        "optionId":"deny",          "response":{"decision":"deny","reason":"..."}}
  ]
}
```

→ hapi `PermissionRequest`:

| ZCode 字段 | hapi 字段 | 映射 |
|---|---|---|
| `requestId` | `id` | 直传 |
| `sessionId` | `sessionId` | 直传 |
| `toolCallId` | `toolCallId` | 直传 |
| `toolName` | `title` / `kind` | `deriveToolName` |
| `input` | `rawInput` | 直传 |
| `riskLevel` | `kind` | 参考 |
| `options[].kind` | `options[].kind` | **`deny → reject_once`**,其余 1:1 |
| `options[].name` | `options[].name` | 直传 |
| `options[].optionId` | `options[].optionId` | 直传(`allow_once`/`allow_project`/`deny`) |
| `options[].response` | (backend 内部存) | **应答时回传** |

**应答**(⭐ review 抓出的硬伤):`respondToPermission` 收到 hapi `{outcome:'selected', optionId}` → 按 optionId 查回原始 option → **回传 `option.response` 对象**(`{decision, reason, permissionUpdates?}`),**不是** `{optionId}`。

> probe 实证:回 `{optionId:"allow_once"}` → `decision:"deny", reason:"Permission request failed"`(文件没建成);回 `option.response` → `decision:"allow"`(文件建成 ✅)。

## 8. 本地 ↔ 远程 handoff

复用 `loopBase.runLocalRemoteLoop`(local ↔ remote 交替,各返回 `'switch'|'exit'`):

- **本地 launcher**:PTY 包 `zcode tui --resume <sessionId>`(ZCode TUI 支持 `--resume`/`-c`)
- **远程 launcher**:`ZCodeSdkBackend` 驱动(extends `RemoteLauncherBase`)
- **切换**:远程模式下用户回终端 → 双击空格 → `runLocal` 接管
- **ZCode 独有优势**:会话存储共享,远程 `session/subscribe` 订阅的就是 TUI 那个会话,无需进程间同步历史

> v1 可先做 **remote-only**(像 Pi/DSH/AGY,默认 `startingMode:'remote'`),本地 handoff 留 v2。

## 9. ZCode 二进制解析(Electron 应用的坑)

ZCode CLI 不是 PATH 上的独立二进制,而是 Electron 包内的 `zcode.cjs`(本机 `~/.local/opt/zcode-extract/opt/ZCode/resources/glm/zcode.cjs`,需 `node` 启动):

```ts
// cli/src/agent/agentLaunchCommand.ts 扩展
function resolveZcodeLaunch(): { command: string; args: string[] } {
    if (process.env.HAPI_ZCODE_PATH) return { command: 'node', args: [process.env.HAPI_ZCODE_PATH] }  // 1. 显式 env
    if (resolveExecutable('zcode')) return { command: 'zcode', args: [] }                              // 2. PATH 包装脚本
    const bundled = findBundledZcodeCjs()                                                              // 3. 探测 Electron 包
    if (bundled) return { command: 'node', args: [bundled] }
    throw new Error('ZCode not found. Set HAPI_ZCODE_PATH or install the zcode CLI.')
}
// backend spawn: [command, ...args, 'app-server', '--surface', 'terminal']
```

> 长期优雅解:ZCode 官方提供 `zcode` CLI shim(像 `claude`)。v1 用三级探测兜底。

## 10. Tailscale 集成(纯配置,零代码)

`docs/guide/deployment.md` 已写明,三种姿势:

**姿势 A:tailnet IP 直连(最简单)**
```bash
sudo tailscale up
HAPI_LISTEN_HOST=0.0.0.0 hapi hub        # hub 默认绑 loopback,放开到 tailnet
# 手机/浏览器访问 http://100.x.x.x:3006
```
防火墙只放行 tailnet 网段(`100.64.0.0/10`)。

**姿势 B:Tailscale Serve(HTTPS,推荐)**
```bash
tailscale serve --bg --https=443 http://127.0.0.1:3006
export HAPI_PUBLIC_URL="https://<machine>.<tailnet>.ts.net"
```
Serve 给 hub 受信任的 `*.ts.net` 证书 → **原生 App 配对、passkey、PWA 安装、Telegram Mini App** 全解锁。hub 仍绑 loopback。

**姿势 C:Tailscale + Funnel(公网)**
```bash
tailscale funnel --bg 3006    # 暴露公网,带 ts.net 证书
```

**关键环境变量:**

| 变量 | 作用 |
|---|---|
| `HAPI_LISTEN_HOST=0.0.0.0` | hub 绑 tailnet(姿势 A) |
| `HAPI_PUBLIC_URL` | 公网 HTTPS origin(passkey/Telegram/CORS 依赖) |
| `HAPI_API_URL` | CLI/runner 连的 hub 地址(可填 tailnet URL) |
| `CORS_ORIGINS` | 允许的 Web origin |

**Tailscale vs 内置 tunwg relay:**

| | tunwg relay(`hapi hub --relay`) | Tailscale |
|---|---|---|
| 加密 | WireGuard + TLS(官方中继) | WireGuard(tailnet) |
| 依赖 | relay.hapi.run 公共服务 | 自己的 tailnet |
| 公网 URL | 自带,免配置 | 需 Serve/Funnel 才有 HTTPS |
| 适合 | 开箱即用、跨网络 | 已有 tailnet、纯私有、自托管控 |
| 推送通知 | 走 push.hapi.run(独立) | 同左(推送与隧道解耦) |

> **优雅组合**:hub 跑常开机器,Tailscale Serve 提供 HTTPS,手机装原生 App 扫 tailnet URL 二维码配对。完全私有,不依赖 hapi 官方中继。

## 11. 实施路线图(修正后 MVP 路径)

| 阶段 | 内容 | 验证标准 |
|---|---|---|
| **P0 协议骨架** | `zcodeTransport.ts` + `types.ts`(zod schema) | 单测:spawn app-server,`session/list` 返回会话 |
| **P1 远程 backend** | `zcodeBackend.ts` + `zcodeEventConverter.ts` + `zcodePermissionConverter.ts` | 跑通 `newSession → send → tool_call → PERM → respond(option.response)→ result → turn_complete`(probe 已验证此链路) |
| **P2 flavor 注册** | `flavors.ts` + `registry.ts` + `commands/zcode.ts` + `agentLaunchCommand.ts` + `buildCliArgs.ts` | `hapi zcode` 出现在选择器,能开会话 |
| **P3 hub 联调** | `runZcode.ts` + `session.ts` + `loop.ts` + `zcodeRemoteLauncher.ts`(接 RemoteLauncherBase + MCP bridge) | Web UI 看到会话、能聊天、能远程审批 |
| **P4 Tailscale** | 部署配置(零代码) | 手机经 tailnet 访问 hub,扫码配对 |
| **P5 本地 handoff** | `zcodeLocalLauncher.ts`(PTY 包 TUI) | 终端↔手机无缝切换 |
| **P6 高级特性** | steering / usage / subagents / todos / fork / compact | 对齐 Claude/Codex 体验 |

> **P0–P3 是 MVP**(remote-only ZCode 遥控),P4 是 Tailscale,P5–P6 是打磨。活体 probe 已覆盖 P1 核心链路,风险低。

---

# 第二部分:方案 Review 变更记录

> Review 方法:源码精读(`AcpSdkBackend` / `KimiRemoteLauncher` / `PermissionAdapter` / `RemoteLauncherBase` / `AgentSessionBase` / `loopBase`)+ 4 轮活体 probe。以下 7 处修正**已内联进第一部分正文**,此处留审计轨迹。

| # | 修正 | 原方案 | Review 后 | 严重度 |
|---|---|---|---|---|
| 1 | **权限应答形状** | `respondToPermission` 回 `{optionId}` | 回传 option **内嵌的 `response` 对象** `{decision, reason, permissionUpdates?}`。probe 实证:`{optionId}` → "Permission request failed" → deny;`option.response` → allow → 文件建成 | 🔴 硬伤 |
| 2 | **权限 options 自带 kind** | "options 只有 `{optionId, label}`,backend 推断 kind" | 实际 options 带 `kind: allow_once/allow_always/deny`,与 hapi 几乎 1:1,只需 `deny → reject_once`;`allow_always` 的 optionId 是 `allow_project` | 🔴 硬伤(方向反了) |
| 3 | **`loadSession` 不在接口** | 未识别 | AcpSdkBackend 有 `loadSession`(resume,ACP 专属),`AgentBackend` 接口里没有。ZCode backend 需自带 `loadSession`(=`session/resume`) | 🟡 中 |
| 4 | **工具事件 9 段生命周期** | "`message.upserted → tool_call/tool_result`" | 实际:`tool_input_start → tool_input_delta → tool_input_end → tool_call → scheduled → started → result → batch → tool_result` | 🟡 中 |
| 5 | **flavor 体量** | "~9 文件 + 4 触碰点" | 实际 ~14 文件 + 5 触碰点。漏:`RemoteLauncherBase` 继承、`buildHapiMcpBridge`、`PermissionHandler`、title sync、`MessageQueue2`、RPC effort handlers、`buildCliArgs.ts` | 🟡 中 |
| 6 | **`state.updated` 配置快照** | 提了但没展开 | 确认 `{mode, model, permission, thoughtLevel}`,backend 的 models/effort/mode 缓存全从这里取 | 🟢 低 |
| 7 | **MCP bridge 注入存疑** | 未识别 | ACP 靠 `session/new` 的 `mcpServers` 参数;ZCode `session/create` 只收 `{workspace}`。注入方式待调研(settings / `HAPI_HTTP_MCP_URL` / `mcp/uiRegisterAppTools`) | 🟡 中(最大开放问题) |

**风险评级(review 后):**

| 风险 | 原 | Review 后 |
|---|---|---|
| 权限应答形状 | 未识别 | 🟢 已解除(probe 确认) |
| 权限 kind 映射 | 中 | 🟢 已解除(自带 kind) |
| 工具事件转换 | 中 | 🟢 低(9 段已实测) |
| `loadSession` resume | 未识别 | 🟡 中 |
| MCP bridge 注入 | 未识别 | 🟡 **中(最大开放问题)** |
| 协议版本握手 | 中 | 🟢 低(probe 无需握手) |
| 会话并发(TUI+app-server) | 中 | 🟡 中(v1 spawn 独占) |
| ZCode 二进制解析 | 中 | 🟢 低(三级探测) |
| 噪声事件性能 | 低 | 🟢 低(前缀 drop) |

**Review 结论**:方案方向正确,架构选型(ZCodeSdkBackend 自建,非复用 ACP)被源码证实。最大价值:① 两处权限硬伤被 probe 抓出;② flavor 真实体量修正为 ~14 文件;③ 最大开放问题从"协议握手"转移到"MCP bridge 注入"。Tailscale 部分零修正。

---

# 附录:ZCode Protocol 实测参考

> 全部来自活体 probe + bundle 取证,是 P0/P1 实现的 ground truth。

## A.1 传输

- **stdio 换行分隔 JSON**,每行一条消息
- **非标准 JSON-RPC**:无 `jsonrpc` 字段
  - 请求(客户端→服务端):`{id, method, params}`
  - 请求(服务端→客户端):`{id: "server-N", method, params}`(id 是字符串)
  - 应答:`{id, result}` 或 `{id, error: {code, message, data}}`
  - 通知(纯事件):`{method, params}`(无 id)
- 启动:`node <zcode.cjs> app-server --surface terminal`
- 错误码:`-32600` invalid message、`-32601` method not found、`-32602` invalid params、`-32004` runtimeNotReady、`-32022` timeout、`-32603` internal

## A.2 客户端 → 服务端方法

```
session/create        {workspace:{workspacePath, workspaceKey}}
session/resume        {sessionId, ...}
session/list          {}
session/send          {sessionId, content}
session/stop          {sessionId}
session/close         {sessionId}
session/fork          {sessionId, ...}
session/compact       {sessionId, ...}
session/goal          {sessionId, ...}
session/setMode       {sessionId, mode}
session/setModel      {sessionId, modelId}
session/setThoughtLevel {sessionId, level}
session/subagents     {sessionId}
session/subscribe     {sessionId, deliveryKind: "desktop-continuous"|"web-remote-replayable"}
session/event(s)      {sessionId, ...}
session/usage         {sessionId}
session/read          {sessionId, ...}
session/messages      {sessionId, ...}
session/debug         {sessionId}
session/readReplyLanguage {sessionId}
session/releaseUnderDirectory {...}
session/requestRuntimePreferences {...}
session/cancelBackgroundTask {...}
workspace/generateText / cancelGenerateText / readPresentation / update*
interaction/requestPermission / requestUserInput / browserExecute / browserList / request*Headers
mcp/list / readResource / uiCallTool / ui* ...
automation/create / delete / list / pause / update / checkTaskBinding
process/childProcesses / networkCapture / mcpResourceSamples / mcpTelemetry
usage/stats
plugins/mentionItems
```

## A.3 服务端 → 客户端反向请求(必须应答)

```
session/requestRuntimePreferences  {sessionId, scope: "runtime-materialization"|"user-execution"}
                                   → 应答 {nativeSearchEnhancementsEnabled: boolean, ...}
                                     (其余字段有默认:toolSearchMode/totalTokensReminderEnabled/
                                      agentAlwaysBackgroundEnabled/memoryEnabled/...)
session/readReplyLanguage          {sessionId} → {language}
interaction/requestPermission      {requestId, sessionId, toolCallId, toolName, input, reason,
                                    riskLevel, turnId, options:[{kind,name,optionId,response}]}
                                   → 应答 option.response 对象 {decision, reason, permissionUpdates?}
interaction/requestUserInput       → 用户输入
interaction/requestOfficialMcpAuthHeaders {mcpKey, pluginId, requestId, targetOrigin, workspace} → {}
subagents/readRuntimeConfig        → {}
```

## A.4 服务端 → 客户端事件(通知)

```
session/lifecycle/changed   {sessionId, state: starting|ready|stopping|unloaded, generation, revision, lastError}
session/event               {deliveryKind, eventId, seq, sessionId, payload}
                            payload.kind: reasoning_delta | text_delta | tool_input_start |
                            tool_input_delta | tool_input_end | tool_call | scheduled | started |
                            result | batch | tool_result | (title) | (turn-complete) | (usage)
state.updated               {patch: {status} | {mode, model, permission, thoughtLevel}, reason, revision, scope, sessionId}
computer-use/operation-event {eventId, sequenceNumber, sessionId, timestamp, kind: turn-started|
                            tool-scheduled|tool-started|turn-completed, turnId}
session/created|resumed|upserted|updated|titleUpdated|closed|removed|persisted
turn.started|completed|failed|failure|terminal|admission|steerQueued|steerDrained
message.upserted|removed
permission.requested|resolved|lifecycle
subagent.spawned|completed|parked|unparked|lifecycle
workspace.upserted|removed
todo.read|todo.write
checkpoint.created
compact.started|completed|failed
process/mcpTelemetry        (噪声,drop)
v4/telemetry/event          (噪声,drop)
v4/telemetry/model-request-metrics (噪声,drop)
v4/conversation/contextCompositionChanged (噪声,drop)
startup/storageState|storagePath|storagePathReady|storagePrepared|pluginsDegraded (启动期,drop)
```

## A.5 关键 result 形状

```
session/create → {
  messages: [],
  projection: {activeToolCalls, backgroundJobs, contextUsed, contextWindow, mode,
               pendingPermissions, sessionId, status, target, totalTokenCount, turnCount},
  protocol: {name: "ZCode Protocol", version: 1},
  runtime: {eventSeq, pendingRequestIds, goalVerifications, goalVerificationTimeline, stateRevision},
  session: {createdAt, mode, sessionId, sessionKind, status, title, titleSource, updatedAt, workspace}
}
session/send   → {accepted: true, sessionId, stateRevision}
session/subscribe → {eventSeq, events: [], sessionId}
session/usage  → {sessionId, totalTokens, inputTokens, outputTokens, reasoningTokens,
                  cacheCreationTokens, cacheReadTokens, modelRequestCount, modelErrorCount, ...}
session/stop   → {}
```

## A.6 权限请求实例(probe 实录)

```json
{
  "requestId": "perm_ae343813-0f1c-4a42-b790-c11fa5988083",
  "sessionId": "sess_cab3c1d7-...", "toolCallId": "call_5b941dcc566c4c4fbc954e5e",
  "toolName": "Write", "turnId": "turn_9999f2fb-...",
  "input": {"file_path": "/tmp/hapi-zcode-probe/hello.txt", "content": "hi"},
  "reason": "Tool has side effects and requires approval", "riskLevel": "medium",
  "options": [
    {"kind":"allow_once","name":"Allow once","optionId":"allow_once",
     "response":{"decision":"allow","reason":"Approved once"}},
    {"kind":"allow_always","name":"Always allow in this project","optionId":"allow_project",
     "description":"Do not ask again for matching requests in this project",
     "response":{"decision":"allow","reason":"Approved for this project",
       "permissionUpdates":[{"type":"addRules","behavior":"allow",
         "rules":[{"toolName":"Write","ruleContent":"/tmp/hapi-zcode-probe/hello.txt"}]}]}},
    {"kind":"deny","name":"Deny","optionId":"deny",
     "response":{"decision":"deny","reason":"The user doesn't want to proceed with this tool use..."}}
  ]
}
```

应答 `options[0].response` → `decision:"allow"` → Write 成功(`File created successfully`)。

## A.7 会话生命周期(probe 实录)

```
session/create
  → EVT session/lifecycle/changed {state:"starting"}
  → SRV-REQ session/requestRuntimePreferences {scope:"runtime-materialization"}  → 应答
  → SRV-REQ interaction/requestOfficialMcpAuthHeaders (×N, image_search/sites 插件) → 应答 {}
  → EVT session/lifecycle/changed {state:"ready"}
  → RESP session/create {messages, projection, protocol:{version:1}, runtime, session}
session/subscribe → RESP {eventSeq:0, events:[], sessionId}
session/send → RESP {accepted:true, stateRevision:1}
  → EVT state.updated {status:"running"}
  → EVT session/event (title, first_input)
  → EVT computer-use/operation-event {kind:"turn-started"}
  → SRV-REQ session/readReplyLanguage → 应答
  → EVT session/event {messageCount, providerId, modelId, toolCount:90, iteration:0}
  → EVT session/event {kind:"reasoning_delta", delta:"..."}  (×N)
  → EVT session/event {kind:"tool_call", toolName:"Write", input:{...}}
  → SRV-REQ interaction/requestPermission → 应答 option.response
  → EVT session/event {kind:"result", toolName, result:{success, content}}
  → EVT session/event {content, stopReason:"tool-calls", usage}   (中间 turn 结束)
  → EVT session/event {kind:"text_delta", delta:"..."}  (×N)
  → EVT session/event {content, stopReason:"stop", usage}
  → EVT computer-use/operation-event {kind:"turn-completed"}
  → EVT session/event {response, tokenCount, usage}
  → EVT state.updated {mode, model, permission, thoughtLevel}
  → EVT session/event (title, generated)
session/stop → RESP {}
```

## A.8 模型/配置(probe 实录)

`state.updated.patch.model.available`:
```json
[{"ref":{"providerId":"qwen-local","modelId":"qwen4-v100"},"label":"qwen4-v100",
  "providerLabel":"Qwen-Local (v100)","contextWindow":200000,"maxOutputTokens":128000, ...}]
```

ZCode 权限模式:`build` / `edit` / `plan` / `yolo` / `guarded`(`--mode` 默认 yolo for `--prompt`,app-server 会话默认 `build`)。

---

## 工作区状态

```
~/​.zcode/workspace/draft-967de56a…/hapi   (feat/zcode-flavor)
├── origin    → github.com/zealotq/hapi.git   (fork,refspec: main + feat/zcode-flavor)
├── upstream  → github.com/tiann/hapi.git     (上游)
├── * feat/zcode-flavor  [origin/feat/zcode-flavor]  @ f19bab0
└──   main              [upstream/main]
gh 2.106.1 @ ~/.local/bin/gh,账号 zealotq,scopes gist/read:org/repo
PR 入口:github.com/zealotq/hapi/pull/new/feat/zcode-flavor
```

> **clone 提示**:本仓 pack 105MB,其中 95MB 是 `cli/tools/` 的 ripgrep/difftastic 二进制。重新 clone 用部分克隆 + sparse:
> ```bash
> git clone --depth 1 --single-branch --filter=blob:none --no-checkout https://github.com/tiann/hapi.git hapi
> cd hapi && git sparse-checkout set cli/src shared hub relay docs && git checkout
> ```
> 2.4s / 5MB 搞定。`git fetch origin` 用 narrow refspec(只 main + 目标分支),避开全分支完整历史拉取导致的 GnuTLS -110 断流。