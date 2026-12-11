# ZCode UI ↔ hapi PWA 功能对照矩阵(Parity Map)

> 数据源:zcode.z.ai 官方 docs(25 个功能页)+ 桌面 asar 解剖(§11)+ ZCode Protocol 活体探针(`/tmp/p6probe/`)+ hapi web/src 组件取证。
> 结论先行:**23 项功能里 17 项已通或免费搭车,真缺口 6 项(G1-G6)**,按手机遥控价值排序实现。

## 0. 两侧架构

```
ZCode 原生 UI                        hapi PWA
─────────────                        ───────
renderer React SPA(2859 chunks)      web/src(routes/sessions|settings + components)
  window.zcode 桥(157 方法)            Socket.IO/SSE/REST → hub(:3006)
out/host → app-server(--stdio)        hapi CLI(zcode flavor)→ app-server(--surface terminal)
WebRemoteControl(relay-V2)            runner 守护(spawn-happy-session RPC)
```

**关键:两侧包的是同一个 app-server 运行时**——parity 的本质 = ZCode 协议面 → hapi 消息/RPC 接线的补齐。

## 1. 免费搭车机制(web 侧已就绪,只差数据流)

| 机制 | web 消费方 | 判定依据 |
|---|---|---|
| **Todos** | ToolCard checklist + SessionStatusPanel.tasks + SessionRowSummary | hub `extractTodosFromAcpMessage` 匹配 `content.type==='codex'` + `data.type==='plan'`;`AGENT_MESSAGE_PAYLOAD_TYPE='codex'`(shared/modes.ts:23)→ **P6 的 TodoWrite→plan 镜像直达** |
| **Subagents 面板** | SessionStatusPanel.subagents | `isSubagentToolName`: task/agent/agent:*/task:* → **ZCode 的 Agent 工具名恰好是 'Agent'** → P0 起的 tool_call 转换免费点亮 |
| **Goal 面板** | SessionStatusPanel.goal | reducer 扫 `role:'event'` 消息的 `thread_goal_updated`/`thread_goal_cleared`(normalizeAgent.ts:1318)→ **flavor 发对应 agent message 即点亮**(codex 由 appServerEventConverter 发) |
| **Steer 按钮** | QueuedMessagesBar | flavor 声明 `steering:{activeTurnState:'steeringActive'}` + launcher 翻转状态 → P6 已接 |
| **Fork 对话框** | BranchConversationDialog + ForkPreviewDialog | hub ForkConversation/PreviewForkBoundary RPC → P5-c 已接 |
| **Usage** | settings/usage + apiMachine UsageQuery(generic) | 每 turn usage AgentMessage(hub 累积)→ P0/P6 已通 |
| **文件/终端** | sessions/files + sessions/terminal(machine 级) | runner/hub 通用能力,与 flavor 无关 |

## 2. 对照矩阵

| # | ZCode UI 功能 | hapi 对应 | 协议面 | flavor 现状 | 判定 |
|---|---|---|---|---|---|
| 1 | 任务/会话列表 + 新建 | 会话列表 + NewSession 流 | runner `spawn-happy-session` | runner 已起(F1,machine b7faefd1 在线) | ✅(runner 待 systemd 化) |
| 2 | 聊天流式 + reasoning | SessionChat | session/event deltas | P0 converter | ✅ |
| 3 | 审批(Safety Confirmation) | 权限面板 | interaction/requestPermission(+option.response 回显) | P0-P1 | ✅ |
| 4 | 模型/effort/permissionMode 切换 | settings/chat + 新建字段 | session/setModel/setMode/setThoughtLevel | backend 三方法 + state.updated 缓存;**G7 补全五层链(§6.2)+ 活体验证** | ✅ |
| 5 | Todos | checklist + StatusPanel.tasks | TodoWrite tool_call | P6 plan 镜像 | ✅(免费搭车) |
| 6 | Subagents | StatusPanel.subagents | Agent tool_call(+session/subagents 轮询) | 工具名免费;生命周期 P6 摘要行 | ✅/G4 增强 |
| 7 | **Goal Mode** | StatusPanel.goal | **session/goal**(show/set/replace/pause/resume/clear) | ✅ G1 拦截+diff 发射+轮询,活体验证 | ✅ |
| 8 | Steering(插话) | QueuedMessagesBar | wire 无 steer(-32010);envelope 观测 | P6 诚实回退 | ✅ |
| 9 | Fork/分支 | BranchConversationDialog | session/fork(latestCheckpoint/message/checkpoint/turn) | P5-c 边界索引 | ✅ |
| 10 | **Rewind/Edit History** | ForkPreview + MessageActions | checkpoint.created + rewind.triggered(codex 有 RewindConversation RPC 先例) | ✅ G2 fork-at-message + fork-safe 码 | ✅ |
| 11 | Usage Stats | settings/usage | session/usage ✅ + usage/stats | 每 turn ✅;stats plumbing ✅,web 面 follow-up | ✅/G3 尾 |
| 12 | 文件管理 | sessions/files + viewer | machine 级 | 通用 | ✅ |
| 13 | 终端 | sessions/terminal | machine 级 | 通用 | ✅ |
| 14 | **Dynamic Workflows** | 无 | workflows/*(13 方法) | ❌ | **G3**(低,桌面向) |
| 15 | **Scheduled/Idle-time Tasks** | 无 | automation/* + offPeak/* | ❌ | **G4'**(低,桌面向) |
| 16 | **Memory** | 无 | runtime 特性(settings memoryEnabled) | ❌ | 低 |
| 17 | Plugin/Skill/MCP/Hooks 设置面 | settings 部分 + skillLookup | plugins/*/skills/*/mcp/* | MCP 注入 ✅ P3;设置面 ❌ | **G5**(中低) |
| 18 | Browser/Computer Use | 无 | interaction/browser* + computer-use/* | turn 生命周期 ✅(operation-event) | 低(桌面向) |
| 19 | Remote Development | machines + runner | host 侧 | 对应成立 | ✅ |
| 20 | Remote Control(手机) | **hapi PWA 本身** | WebRemoteControl relay-V2 | C₀ 线(已配对)+ 线 1 | ✅ |
| 21 | Bot Channel | Telegram flavor | channelReply/bot | 对应成立 | ✅ |
| 22 | 推送通知 | PushNotificationsControl | mobilePush | web 已有 | ✅ |
| 23 | 会话生命周期(启停/重启) | runner stop-session | session/lifecycle/* + session/stop | stop ✅;ensureReady/restart ❌ | 低 |
| 24 | **遥控常驻桌面会话** | zcode --resume attach(§6) | session/resume(跨进程,共享 store) | ✅ runner-resume + REMOTEATTACH 往返活体验证 | ✅ |

## 3. 缺口实现计划(G1-G6,按价值排序)

> **进度**:G1 ✅ 活体验证 · G2 ✅ · G-title ✅(搭车发现)· G3 plumbing ✅ · G4-G6 排队。

### G1 Goal Mode ✅(高——面板/事件机制全就绪,只差 flavor 发射)
**探针判决**:
- `session/goal {sessionId, action: show|set|replace|pause|resume|clear, objective?}`
- show/set 返回 `{response, snapshot, startedTurn?}`;**goal 对象在 `snapshot.projection.target`**(也是 `snapshot.session.target`):`{targetId, objective, sessionId, status:"active", summaryTitle, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt, activeInputId, activeRun*}`
- **set 会启动 control turn**(goal 验证轮,`executionKind:"controlOnly"` 消息)→ turn 期间 goal 管理被 -32010 守卫
- snapshot 附带 `goalStats`/`todos`/`todoGroups`
- ThreadGoalSchema(shared):`{threadId, objective, status, tokenBudget?, tokensUsed, timeUsedSeconds, createdAt, updatedAt}` ← 字段近乎一一对应(threadId←sessionId)

**实现**:
- backend:`getGoal(sessionId)`(show,解 -32010)+ `setGoal(sessionId, objective)`/`clearGoal`/`pauseGoal`/`resumeGoal`
- launcher:① `/goal <objective>` 与 `/goal show|clear|pause|resume` 特殊命令拦截(同 /compact 路径);② 每 turn 后 goal 轮询(同 usage/subagent digest 位置)→ **diff 上次发射** → `sendAgentMessage({type:'thread_goal_updated', goal: mapped})` / `{type:'thread_goal_cleared', thread_id}`
- 测试:backend(请求形状 + -32010 容错)+ launcher(拦截 + diff 发射)

### G2 Rewind / Edit History ✅(中)
**契约取证**:web `useForkFlow` → `POST /sessions/:id/rewind` → hub rpcGateway → CLI `RewindConversation {messageLocalId, boundary?}` → 结果 `{success:true, truncateFromLocalId}`(hub 截断转录)|`{success:false, error, code?, outcome}`;错误码 **`ambiguous_native_boundary_fork_safe`** → web 自动转 fork 对话框。codex 先例:in-place 不支持 → "fork at the message instead"。

**实现**(zcode 无 wire rewind 方法 → fork-at-message 语义):
- `RewindConversation` handler:busy 守卫(steerTarget)→ 边界索引解析 messageLocalId → `forkSession {kind:"message",messageId}` → 指针重指向 + `onSessionFound`(同 fork 路径)→ `{success:true, truncateFromLocalId}`
- 未映射边界 → `{success:false, code:'ambiguous_native_boundary_fork_safe'}` → web fork 对话框兜底
- PreviewForkBoundary:message 模式已回 `{cutBeforeLocalId}`(P5-c)

### G-title 会话标题同步 ✅(搭车发现)
**探针**:control turn 事件流里 **envelope 家族就在 wire 上**——`session/event` payload.type = `turn.started|turn.completed|session.updated|session.titleUpdated`;BLr schema `{messageID?, previousTitle, source: default|first_input|generated|custom, title}`。converter 的 kindless title 跳过注释("handled by title sync")一直**没有消费方**。

**实现**:backend `onTitle`(envelope + kindless 双形态)→ launcher 写 `metadata.summary`(ACP 惯例:name/titleLocked/acpManualTitle 不覆写)+ `[TITLE]` 行 + 去重。

### G2.5 turn 生命周期加固 ✅(活体调试发现)
- `computer-use/operation-event turn-started` 现在喂 turnActive(control turn 可见)
- `setGoal/replaceGoal` startedTurn → turnActive=true
- **goal control turn 可链式**(turn-completed 后秒接下一个 turn-started)→ waitForTurnEnd 加 3s 空闲宽限
- `subscribeAndSend` **-32010 busy-wait 重试**:turn 期间(任何面发起)的 send 不再直接报 prompt failed,等 turn 结束重试一次

### G3 Usage Stats 聚合 ✅plumbing / web 面 follow-up
- `usage/stats` = sessionStore 跨会话聚合 `{range, timeZone, totals{totalTokens,…,avgTimeToFirstTokenMs}, turnTotals{totalSessions,…}, toolTotals, models[], tools[]}`
- backend `getUsageStats(range?, timeZone?)` 已接;web settings/usage 走 **UsageQuery provider 模板**(agent enum ['claude','codex','kimi'])——zcode 接入需扩 enum + adapter(凭据=ZCode OAuth)或 hub 侧直读,排队

### G4 Subagent 生命周期增强(低中)
- P6 摘要是文本行;增强:session/subagents 轮询结果 → 结构化(status panel 已有 tool_call 派生;后台任务/child session 增量小)

### G5 Plugin/Skill/MCP 设置面(低中,桌面向)
- plugins/list + skills/referenceCatalog + mcp/list 只读透出(web settings 页);写面(install/configure)优先级更低

### G6 Workflows / Automations / Memory / CUA-Browser(低,桌面向)
- 手机遥控场景价值低;事件可见性(text delta 已覆盖大部分)先行,面板类后置

## 4. Runner 运维项(F1 尾巴)

- runner 目前 nohup 裸跑(PID 3525550)→ **systemd 用户服务化**(`hapi-runner.service`,与 hapi-hub 并列,开机自启)
- workspace-root:启动时 `--workspace-root /home/zealotq`(全工作区覆盖)
- 版本自更新:mtime 心跳比对(bun-src 形态下 CLI 版本 0.37.3,mtime 来自入口文件)

## 5. 验收路径

1. **F1**:手机 PWA → 创建会话 → machine b7faefd1 应可见 → 建 zcode 会话 → runner spawn → 手机聊天
2. **G1**:手机发 `/goal 把 hello.txt 改成 world` → 面板出现 goal → control turn 流式 → goal 完成/清除事件
3. 既有:todos checklist 显示 / subagents 面板(Agent 工具调用时)/ steer 按钮 / fork 对话框 / usage 页

## 6. Desktop Attach:遥控常驻桌面会话 ✅(2026-12-11 活体验证)

桌面面与 hapi 面**共享同一 sessionStore** → `--resume <sess_…>` 让第二个进程挂上常驻桌面会话:

```
手机 PWA → hub(:3006) → runner WS → hapi CLI(PTY remote mode)→ app-server session/send
                                          ↑ 同一会话,桌面窗口可并行在跑自己的 turn
```

- **启动**:`bun cli/src/index.ts zcode --resume sess_18054d6e-…`(cwd = 桌面 workspace 根);生产 runner = `node ~/.local/bin/zcode-attach.mjs`(node-pty + `cmd-resume.txt` 控制通道,`RESUME_ID` env 可换会话)
- **跨进程 resume 成功**:loadSession 返回同 native id(无 fallback);hub 侧新会话 bd4fe4b0 出现在手机列表
- **REMOTEATTACH 往返验证**:ping-peer 注入 → turn 305s(模型长 reasoning)→ `"text":"REMOTEATTACH"` stop → **hub 落库 44 条**(reasoning deltas + message deltas + 终态 event)+ TUI `[USAGE]` digest;与桌面面 turn 并发**无 lease 死锁**(turnId 区分)
- **跨面可见性**:store 共享,桌面窗口不 live-mirror attach 面 turn(下一 turn/刷新后同步)——以手机/hub 为准
- **回本地**:attach TUI space×2 = handoff(§13e 已验)
- **取证王牌**:金矿 #11——`~/.zcode/cli/rollout/model-io-sess_<id>.jsonl` 两进程按会话共同追加,turnId/querySource/finishReason/response.text 直查(OVERVIEW §5/§15)

### 6.1 Resume Backfill:标题一致 + 最近 5 条 + 直播订阅(2026-12-11 晚)

> **修订(同晚 G-Alignment 批次)**:回填从"最近 5 条 text"升级为 **parts 级全史分块发射**(backfillConverter:text/reasoning/tool-call(+result)/compact_boundary)+ **mirror pull loop**(稳定检测 finalized 才发射——记录流式增建,cursor 推进即永丢)+ **projectPath git 探针**(folder 标签 = 真实项目)+ **effort options 链接线**。活体三连修与终态详见 `ZCODE_DESKTOP_ALIGNMENT.md` §4.1。

**探针判决**:`session/resume` 响应自带 `{session.title, titleSource, messages}`——messages 是**全历史**(活体 1887 条:visible 1478 / synthetic+hidden 409;record 形状 `{info, parts}`,parts 类型 step-start/reasoning/text/tool/step-finish/timeline/compaction)。

**实现**(backend + launcher,+7 测试 → 125 passed | 2 skipped,tsc 0):
- backend:`resumeSnapshot`(loadSession 捕获 / newSession 清空)+ `getResumeTitle()` + `getRecentMessages(count=5)`(过滤 synthetic/model-only/uiVisibility hidden;text parts 拼接;tool-only 轮跳过;取最后 count 条)+ `subscribeToSession()`(只订阅不发送)
- launcher:`applyNativeTitle()`(从 onTitle 闭包提取,锁语义 name/titleLocked/acpManualTitle + lastTitle 去重)→ resume 后 ①标题同步 ②回填发射(user → `sendUserMessage(text, undefined, 'backfill-<messageId>')`;assistant → `sendAgentMessage({type:'message'})`)③`subscribeToSession`(isResume 守卫——须在 onSessionFound 前捕获,否则新路径也命中)

**直播镜像边界**(活体发现):事件 fan-out 绑定在 **turn 启动时点**——订阅先于 turn 启动 → 全程镜像(bd4fe4b0 收桌面 turn 448 条);**turn 中途订阅 → 错过整轮**,下个 turn 起点自愈。连带必修:-32010 busy-retry 依赖 turnActive(事件喂)→ 跨进程 turn 无事件时退化成立即重试即失败 → **有界 send-retry 循环**(3s × 300s 预算,waitForIdleTurn 之后兜底)。

**运维坑**:runner 的 300ms 控制文件 interval 让 node 在 PTY 死后**变僵尸**(继续抢 cmd 文件 → kill 命令被僵尸吞 → 双挂)。修:onExit 显式 `process.exit(0)`;重启前按**显式 pid** 核对(`ps -eo pid,cmd | grep zcode --resume`)。

### 6.2 模型/权限选择全链(G7 批次,2026-12-11 深夜活体验证 ✓)

**用户症状**:手机 picker "没正确的模型选择和权限选择"。全面检查判决——三层断链:
1. **web 兜底投毒**:`modelOptions.ts` 的 `getModelOptionsForFlavor`/`getNextModelForFlavor` 无 zcode case → 落到 **Claude 预设兜底**(picker 显示 sonnet/opus,Ctrl+M 循环器推 Claude id)
2. **SetSessionConfig 无 handler**:codex/claude/cursor/kimi/opencode/agy/grok/dsh 全有(claude/cursor 自建;其余走共享 `registerSessionConfigRpc`),**zcode 没接** → 手机改选择 → hub 严格校验 "Session did not apply X" 直接炸
3. **无 ListZcodeModels 链**:10 个 flavor 有 models 路由(zcode 没有)→ optionSource:'machine' 无源

**实现(五层,照 kimi 模板)**:
- shared:`RPC_METHODS.ListZcodeModels` + `ZcodeModelSummary/ZcodeModelsResponse`(含 currentMode/thoughtLevel)
- CLI backend:`loadSession` 用 resume 响应的 **`settings`** 种缓存(与 state.updated patch 同形;归一化两处形状差:`model.current` settings 是对象/patch 是字符串;thoughtLevel settings 用 `available`+`label`/patch 用 `options`+`name`)
- CLI launcher:① resume 后 native config → session 字段 → `pushKeepAlive()`(hub sessionCache :705 落库 sessions.model + preferredPermissionMode → SSE → 手机显示)② `registerSessionConfigRpc`(flavor zcode,modelMode/effortMode nullable,onApply → backend.setConfigOption('mode')/setModel/setConfigOption('thoughtLevel'))③ ListZcodeModels handler(backend 缓存)
- hub:rpcGateway + SyncEngine `listZcodeModelsForSession` + 路由 `GET /sessions/:id/zcode-models`
- web:client/hook/query-keys/`buildZcodeSessionModelOptions`/SessionChat 链分支/modelOptions zcode case×2(Default-only + 循环器 no-op)
- 附带修**既有 tsc 错**:`NewSession/types.ts` MODEL_OPTIONS 缺 zcode 键(AgentType 加 zcode 时漏了,web tsc 久未跑)

**活体验证**:6af9e48f 上线即 `model col=qwen4-v100 + preferredMode=yolo + summary=Hapi GitHub项目 + 5 条回填`;REST zcode-models(JWT 自签)→ 5 真模型(qwen4-v100/i1/i2/p910/master)+ currentMode yolo + thoughtLevel disabled/enabled;`POST /permission-mode {mode:"yolo"}` 同值往返 → `{"ok":true}`(五层全链)。测试:CLI 129 passed | 2 skipped(+4)、web modelOptions/grokModels 68 passed、tsc 三包 0。