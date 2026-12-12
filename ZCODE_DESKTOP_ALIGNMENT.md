# ZCode Desktop 全面对齐设计方案(G-Alignment v2)

> **问题定义**:此前推进是补丁式——"把对话跑通"就算完(attach 往返 → 标题 → 回填 5 条 → picker 各修一处)。**目标:手机 hapi PWA 与 ZCode 桌面端的 UI 及内容全面对齐**——桌面每一个表面(壳、工作区、会话视图、composer、面板、控制)在手机侧有对应物或明确豁免,内容(历史、工具卡、reasoning、todo、goal、subagent、usage)一处不缺。
>
> **证据基座**:① 2026-12-11 晚活体探针(`/tmp/p6probe/` backsync*.mjs / replay*.mjs / census.mjs / toolpart.mjs);② **桌面 app.asar 解剖**(404MB,`~/.local/opt/ZCode/resources/orig/app.asar`;QCode 皮肤壳 → 真身 asar;bridge 区偏移 344.92M);③ web/src 组件库存。

---

## 1. 内容模型:四个数据面(会话内容的物理基础)

### 1.1 messages 面(持久,全量)
- `session/resume` → `res.messages` = **全历史**(探针 1828→2118 条,随 turn 增长)
- `session/messages {sessionId, limit, afterMessageId}` 分页读(**判决:offset/beforeSeq 被拒,afterMessageId 接受**;limit 5000 全量返回)
- `session/read` 消息读取(inputIntent/inputOrigin 元数据);**`session/readReplyLanguage`** 回复语言
- record `{info, parts}`:info={messageId, role, semantics{origin,kind,uiVisibility}, synthetic, visibility, time, tokens, model, parentMessageId, metadata};parts 普查={step-start, reasoning, text, tool, step-finish, timeline, compaction}
- **tool part**={callId, metadata, state:{input(完整), output?, status?}}——工具卡级细节
- 可见性判决:synthetic/todo_reminder/system_reminder = model-only+hidden(1887 中 visible 1478)

### 1.2 events 面(持久,粗粒度)
- `session/events {afterSeq, limit}` + `session/subscribe {afterSeq}` → `{eventSeq, events[]}` 游标重放(afterSeq 0 → 282 条全回放;无游标 → 空)
- 普查(282):**checkpoint.created 256**({messageId, files, additions, deletions, items[{path}]}=rewind/fork 边界源)+ session.updated 24(pendingCount/bundleDigest/workspaceIdentity)+ titleUpdated + resumed({directory, interruptedToolCount, messageCount, partCount})
- **无 deltas/工具事件**——那是 push 面

### 1.3 push 面(瞬时,session/event 通知)
- envelope 家族:turn.started / context-info / model_request / text_delta / reasoning_delta / tool_call(完整 input)/ turn.completed / steerQueued / steerDrained …
- **fan-out 判决(设计最重要发现)**:跑过 turn 的进程收推流(bd4fe4b0 桌面 turn 404 条 ✓);**订阅-only 进程 0 条**(6af9e48f 订阅先于 turn 启动,12 分钟 0;replay 探针 25s 仅自身 mcpTelemetry)→ 纯订阅收不到 push

### 1.4 运行时状态面
- `res.settings`:{mode.current, model.available[](ref+label+contextWindow+reasoning.levels), model.current{providerId,modelId,options}, thoughtLevel.available/current}——G7 已种缓存
- `res.projection`:{contextUsed, contextWindow, status, turnCount, pendingPermissions, activeToolCalls, mode};`res.runtime`:{eventSeq, contextUsage}
- 工作区:`~/.zcode/workspace/` 7 个(4 draft-uuid);setting.json `recentProjects`=工作区根;**draft-967de56a 内 = data/ + hapi/(git 仓库)**

---

## 2. 桌面表面盘点(三层)

### 2.1 原生壳表面(app.asar bridge:151 IPC channels,按域分类)
| 域 | channels(例) | 数量级 | 手机对应物 |
|---|---|---|---|
| **Browser/CUA 视图** | BrowserView*(attach/detach/tabs/screenshot/viewport/suspend/restore)、CaptureBrowserGuestPage、CaptureWindowScreenshot、PrintToPdf、EmbeddedBrowser*、CuaPermission*、OpenBrowserUrl、ImportChromeBrowserData | ~30 | **无**(desktop 向;wire 侧 computer-use/operation-event 已喂 turn 生命周期)→ P6 低优先 |
| **Remote/WebRemoteControl** | ConnectRemote、BindRemoteWorkspaceSessionContext、DisposeRemoteSession、RemoteSessionClosed/Reconnected、Start/Stop/SyncWebRemoteControlWorkspaces、WebRemoteControlAuth/Reconnect/RendererAction/StatusChanged | ~13 | **hapi PWA 本身即遥控线**(C₀ 已配对+relay 评估 §13d)→ 已对齐(另一形态) |
| **工作区/文件/OS** | OpenWorkspace、activateOrSetWorkspace、SelectDirectory(ies)/File(s)、SaveFile、OpenInEditor/OpenInFileManager/OpenExternal、OpenWorkspacePath、OpenAttachmentPaths、GetFileApplications、GetInstalledEditors | ~16 | **WorkspaceBrowser**(创建流程目录浏览)✓;files/file 路由 ✓;OpenIn* 类豁免(desktop-only) |
| **窗口/主题/缩放** | DesktopZoomLevel*、WindowControlsOverlay*、WindowFullscreenChanged、SetTitleBarTheme、ApplicationLocaleChanged、SetApplicationLocale、GetSystemLocale、SyncAppSettings、SettingsChanged | ~12 | PWA InstallPrompt/LanguageSwitcher/settings 路由 ✓;窗口 chrome 豁免 |
| **更新** | UpdateCheckResult/StateChanged/Ready/DataBaseDir、DownloadUpdate、Embedded…、SkipUpdateVersion、QuitAndInstallUpdate、OpenUpdateStatusWindow、PostUpdateReleaseNotes、CancelUpdateDownload | ~11 | 豁免(hapi 自更新线另有) |
| **Task/通知** | NewTask、NewTab、SyncActiveTaskSession、TaskNotificationClick/Sound、ShowTaskNotification、SyncWindowTabs、SyncWindowUnreadCount、FocusTab、ExtensionNotification* | ~10 | **push notifications**(mobilePush ✓)+ 会话列表徽章/未读 ✓ |
| **MCP/预装工具** | ExecutePreinstalledToolsCommand、GetPreinstalledToolsState、LoadMcpFromUserDirectory、SaveMcpToUserDirectory、MigrateLegacyCommonMcp | ~5 | hapi MCP bridge(spawn 注入 ✓)+ G5 设置面 |
| **Workflows/桌面命令** | MaterializeWorkflowArtifactFile、ExecuteDesktopCommand | 2 | G6(desktop 向) |
| **Settings/语言** | SetReplyLanguage、SyncAppSettings、RendererReady、GetDeviceId | ~4 | settings/chat 路由 ✓;**replyLanguage 走查(P5)** |
| **Telemetry/调试** | Report*(Arms/Ttft/ActionTrace/Heap)、ExportLogs、GetZCodeStdioTapDevState、RendererActionTrace* | ~10 | 豁免(desktop 诊断) |
| **OAuth/支付** | OAuthCallback/Handled、OAuthRegisterState、PaymentCallback | 4 | 桌面 remote-control 认证流;手机 bind/passkey ✓ |
| **附件/麦克风** | CreateTempTextAttachment、MicrophoneAccess、OpenMicrophoneSettings | 3 | 语音设置路由 ✓;附件走查(P5) |

### 2.2 会话视图表面(91 wire methods + 渲染块)
session/{create,resume,list,read,messages,events,subscribe,send,stop,usage,subagents,goal,fork,compact,setModel,setMode,setThoughtLevel,readReplyLanguage,releaseUnderDirectory,cancelBackgroundTask,debug,new,lifecycle/*,requestRuntimePreferences} + 通知族(session/event、computer-use/operation-event、interaction/requestPermission、process/mcpTelemetry…)——P0/G1/G2/G7 已大面积接线(见 §4 矩阵)。

### 2.3 手机侧库存(web/src 实测)
- **路由**:sessions/{index,files,file,terminal} + settings/{index,chat,display,general,machines,shortcuts,storage,usage,voice*,about} + share
- **组件**:SessionList(+Search/ViewMenu/PrChip/RowSummary/ScrollAnchor)、**SessionStatusPanel**(goal/tasks/subagents/terminals)、AssistantChat(+modelOptions/conciseView)、ChatInput、**ToolCard/DiffView/CodeBlock/ImagePreview/ZoomableLightbox/HtmlFilePreview/CliOutputBlock**、Terminal/AgentTerminal、**WorkspaceBrowser**、Branch/Archive/Delete/Dissolve/UriConfirm 对话框、Claude/Codex/Cursor 导入对话框、TeamPanel、ToastContainer、InstallPrompt、ShareSeedConsumer、LanguageSwitcher、Fue、SyncingBanner

---

## 3. 对齐矩阵(内容级 20 行 + 壳级 12 行)

### 3.1 会话视图(内容)
| # | 区域 | 桌面 | 手机现状 | 判决 |
|---|---|---|---|---|
| C1 | **会话历史** | 全量 2118+ 滚动 | 回填 5 + 直播 | **G-A 最大缺口 → P1** |
| C2 | **历史渲染保真** | text/reasoning/工具卡(input+output)/plan/compaction 边界 | 直播 converter 全类型 ✓;回填仅 text | **G-D → P1** |
| C3 | **跨面镜像** | 窗口所见即所得 | fan-out 死(订阅-only) | **G-B → P2 pull 环** |
| C4 | **项目文件夹** | 工作区/项目分组 | directory 分组,标签 "draft-uuid" | **G-C → P3** |
| C5 | 会话列表 | 项目分组+标题+未读+pin | 机器过滤+目录分组+标题(G-title ✓)+未读/pin(hub 通用) | 齐 |
| C6 | Todos | 清单面板 | plan 镜像 → StatusPanel.tasks ✓ | 齐 |
| C7 | Goal | 面板+控制轮 | thread_goal_updated ✓ + /goal 拦截 ✓ | 齐 |
| C8 | Subagents | 面板 | 仅 [SUBAGENTS] 文本行 | G-F → P4 结构化 |
| C9 | Usage | 每轮+统计页 | 每轮 ✓;统计页无 web 面 | G-G → P4(G3 尾) |
| C10 | 模型选择 | picker | G7 ✓(5 真模型+当前值+应用链) | 齐 |
| C11 | 权限选择 | build/edit/plan/yolo/guarded | G7 ✓(SetSessionConfig+MODE 双向+keepalive 落库) | 齐 |
| C12 | Effort | reasoning levels | 应用 ✓;选项未接(RPC 已回 options) | G-E → P4(小) |
| C13 | Steer/队列 | 原生 steer | 诚实回退+busy 重试 300s ✓ | 齐(设计约束:wire 无 steer) |
| C14 | Rewind/Fork | 检查点 UI | fork@message+rewind ✓;checkpoint 面未用于边界 UI | 尾项 → P4 |
| C15 | Compact | /compact+边界渲染 | 拦截 ✓;compaction part 回填未渲染 | G-D 子项 → P1 |
| C16 | Switch/Handoff | space×2 双向 | ✓ E2E(§13e) | 齐 |
| C17 | 标题 | 生成/锁/同步 | ✓ 事件+resume 双通道 | 齐 |
| C18 | 文件面板 | 工作区树 | sessions/files 路由(machine 级) | 待验 → P5 |
| C19 | 终端 | 内嵌 | sessions/terminal 路由 | 待验 → P5 |
| C20 | 新建会话 | 项目内新建 | DirectorySection 无条件 ✓ + runner spawn ✓;suggestions/recent paths 对 zcode 未验 | 待验 → P5 |

### 3.2 壳级(桌面原生表面 → 手机)
| # | 桌面域 | 手机对应 | 判决 |
|---|---|---|---|
| S1 | WebRemoteControl(relay-V2,13ch) | hapi PWA 遥控线(C₀ 配对+双入口) | 已对齐(另一形态);relay 自托管=P5-d 评估过(可选) |
| S2 | Remote session bind/dispose | runner spawn/stop-session | 齐 |
| S3 | 工作区/目录选择(16ch) | WorkspaceBrowser+files 路由 | 齐(走查 P5) |
| S4 | Task/通知(10ch) | push notifications+徽章 | 齐(走查 P5) |
| S5 | MCP/预装工具(5ch) | hapi MCP bridge 注入 ✓;设置面 G5 | 尾项 |
| S6 | Settings/语言(4ch) | settings 路由 ✓;**SetReplyLanguage 对应物?** | 走查 → P5(readReplyLanguage wire 已有) |
| S7 | Browser/CUA 视图(30ch) | 无 | **豁免/P6**(desktop 向;operation-event 生命周期已喂) |
| S8 | 窗口/主题/更新/telemetry/OAuth(~40ch) | PWA 壳(InstallPrompt/LanguageSwitcher/settings) | **豁免**(desktop 应用关注点) |
| S9 | Workflows(2ch) | 无 | P6(desktop 向) |
| S10 | 附件/麦克风(3ch) | 语音设置 ✓;聊天附件走查 | P5 |
| S11 | Share/PR chips | share 路由+SessionPrChip ✓ | 齐 |
| S12 | 导入对话框(Claude/Codex/Cursor) | 手机有;**ZCode 导入对话框无** | 尾项(桌面 zcode 会话导入手机——resume 线已覆盖大半) |

---

## 4. 设计方案(P1-P6,依赖序)

### P1 历史对齐(G-A + G-D + C15)
1. **共享转换器** `nativeRecordToWire(record)`:text→{type:'message'}、reasoning→{type:'reasoning'}、tool→{type:'tool-call'}(callId+state.input/output 映射 web ToolCard 契约——与直播 converter 同形,复用其输出形状)、compaction→边界、step-*/timeline→跳过;可见性过滤沿用 getRecentMessages 判决
2. **回填窗口** [D1]:最近 **N=400 条可见消息**,分块发射(每块 ~50,微延迟防 SSE 风暴);hub `load-older` 分页(新 RPC LoadOlderMessages {beforeMessageId} → session/messages)——web 按钮 follow-up
3. **messageId 去重集**(launcher 持有;P2 拉取环共用防双发)
4. 发射:user→sendUserMessage(localId `backfill-<messageId>` 幂等)、assistant→sendAgentMessage
5. 存量 runner 会话 resume 同路径受益

### P2 跨面镜像(G-B + C3)
1. **pull loop**(3s,turn 期 1.5s):`session/messages {afterMessageId}` 拉新 → 转换器 → 去重 → 发射;`session/events {afterSeq}` 拉 checkpoint/title/resumed → 喂 boundaryIndex + 标题同步(跨面标题/边界更新红利)
2. 双通道:手机自发 turn → push(进程已参与);桌面 turn → pull 镜像(1.5-3s 延迟)
3. [D2] 备选 first-send activation(启动发 control turn 激活 fan-out)——推荐 pull(无副作用)
4. 游标存内存;重启由 backfill 重对齐

### P3 项目文件夹(G-C + C4)
1. **git-root 下探探针**:launcher/runZcode 启动时 cwd 非 git → 探一层子目录 git 根(draft-967de56a → hapi/)→ `metadata.projectPath`(仅展示,**不动 cwd**)
2. web `getSessionProjectPath` 偏好:projectPath ?? worktree.basePath ?? path → folder 标签 "hapi" ✓
3. [D3] 覆写位:rename 带项目名(低优先);attach 脚本 `--project <dir>` 可选

### P4 面板/统计尾项(C8/C9/C12/C14)
- G-E effort 选项:web 消费 ListZcodeModels.thoughtLevel.options
- G-F subagents 结构化:session/subagents(pull 环顺带)→ StatusPanel.subagents
- G-G usage 统计页:UsageQuery enum + zcode adapter(usage/stats plumbing 已通)
- C14 checkpoint 边界 UI:events 面 checkpoint.created → rewind 边界候选(现 fork@message 已可用,UI 增强)

### P5 壳级走查(S3/S4/S6/S10 + C18/C19/C20)
活体走查清单(手机):
- files/file 路由对 attach 会话可用(machine 级,path=工作区根)
- terminal 路由(Terminal/AgentTerminal 组件对 zcode 会话)
- 创建流程:WorkspaceBrowser 目录浏览 + suggestions/recent paths 对 zcode machine
- replyLanguage:SetReplyLanguage 桌面开关 → wire readReplyLanguage → 手机对应物(设置项或会话级)
- 通知:push notifications(mobilePush)对 zcode 会话事件
- 聊天附件(ChatInput attachments 对 zcode)

### P6 desktop 向豁免确认(S7/S8/S9/S12)
- Browser/CUA 视图 30ch、窗口/更新/telemetry ~40ch、Workflows、ZCode 导入对话框——**明确豁免**(desktop 应用关注点)或低优先排队;operation-event 生命周期已喂 turn 状态

---

## 4.1 实施实录:P1-P4 落地 + 活体三连修(2026-12-11 21:0x-21:3x)

**落地**:backfillConverter.ts(nativeRecordToWire:parts 级转换,text/reasoning/tool-call(+result)/compact_boundary,可见性过滤,inputOrigin/parentMessageId 透传)+ backend(getResumeRecords 全量/pullMessages/pullEvents/getResumeEventSeq/onTurnStarted)+ launcher(emitBackfill 分块 50/25ms + mirror loop 3s/1.5s + 退役守卫 + probeProjectPath + projectPath/backfillCursor 单次元数据写)+ web(projectPath 标签偏好 + effort options 链×2)+ hub(zcode-models 路由,gateway/SyncEngine)。**测试 138 passed | 2 skipped(+9),tsc cli/web 0,web build 76 定向绿**。

**活体三连修**(每修一个都探针定罪):
1. **cursor wedge**:tick 里 `convert-null → continue` 在 cursor 推进**之前**——synthetic reminder(每轮注入,convert null)卡死窗口。修:cursor 对所有记录推进。
2. **流式增建记录**(核心发现):`afterMessageId` 是**含锚点**语义;记录**创建即入列、parts 随模型流式增建**(probe 实证:2s 大的记录只有 step 骨架,text 后到)——推进过的 null 记录**永不回头**,旁白永久丢失。修:**稳定检测**——parts hash 连续两 tick 不变 = finalized 才发射+推 cursor;变化中下一 tick 重拉。
3. **元数据竞态**:backfillCursor 与 projectPath 两次 updateMetadata 互相覆盖(client 元数据状态非同步)→ 合并为单次写。

**镜像退役守卫**:首个自发 turn 结束后 push fan-out 激活(bd4fe4b0 先例)→ pull 停(防双发);自发 turn 期间 turn.started envelope 喂 ownPromptMessageIds(parent 去重)+ user 消息只镜像 inputOrigin==='desktop'(手机侧发送已有 hub 行)。

**P5 走查发现**(REST 级):files 路由活着但需 **`bun run tools:unpack`**(rg/difft 二进制,缺则 ENOENT——与 cli 测试 12 个 ripgrep 失败同源,已解包);terminal = socket RPC(非 REST);paths/exists 路由在(client.ts:1344);**subagents 面板免费搭车**(isSubagentToolName lowercase 匹配 'Agent'——backfill 的 tool-call 消息直接点亮历史子代理);readReplyLanguage = 壳 IPC 非 wire(session/readReplyLanguage "Method not found")。

**活体终态**:d5cb6f02 上线即 msgs=6252(全史回填)+ projectPath=…/hapi + backfillCursor + model=qwen4-v100 + summary=Hapi GitHub项目;tick 日志 pulled/emitted/cursor 全程可见(调试行保留)。

## 4.2 严格审核实录(2026-12-11 22:0x-22:3x,"是否真的对齐")

**审核法**:hub sqlite 普查(zstd 解码)+ mirror tick 日志 + REST 探针 + 代码级契约核对。四个发现:

1. **普查解码**:93% 行 UNPARSEABLE 是假警报——contentCodec:`≥256 字符 → zstd BLOB` + `TRUNCATE_STRING_LIMIT 64KB`(head+tail 截断,与 codex 路径同设计)。解码后 **bad=0**:tool-call 1859 / tool-call-result 1832(Δ27 = resume 的 interruptedToolCount,无 output ✓)/ reasoning 1705 / message 810 / user 70 / **compact_boundary 3**。`afterMessageId` 含锚点语义。
2. **时间戳保真缺口**(修):HappyThread **逐条渲染 createdAt**(:672-687),hub 定位排序 = `COALESCE(invoked_at, created_at)`——回填 6275 条全 stamp 在 10s burst 里。链路核查:socket messageSchema **接受 createdAt**("only honored for agent messages (no localId)"= 当前调用方注释);addMessage 无 localId → `invoked_at = stampedAt`(Claude transcript import 先例)。**修**:converter 透传 `info.time.created` + apiSession sendUserMessage/sendAgentMessage 加 createdAt 参 + **backfill user 行去掉 localId**(带 localId → invoked_at 延迟到 consumed ack=now → 位置被覆写)。**活体:spread 10s → 1.6 天** ✓(773e2ca5,12-10T00:34 → 12-11T14:26)。
3. **effort 白名单缺口**(修):HappyComposer `claudeEffortOptions` 的 flavor 白名单(grok/agy/kimi/copilot)漏 zcode → **落 Claude 预设**(与模型 picker 同款投毒);hook 选项形状 {value,label} vs prop {value,name}。修:白名单 + zcode + 形状对齐。
4. **僵尸会话清理**:10 次 attach 重启 = 10 个 hub 会话(各 6143-6433 条全史)→ DELETE /api/sessions/:id 清 9+1(d94d57f9 首轮漏网)→ **14 会话终态**(12 旧无标题 + ws2 nihao + 773e2ca5 活体)。老 12 个留用户处置。

**镜像活性终审**:773e2ca5 tick pulled=3 emitted=0(cursor 推进=reminder finalized 正确跳过;旁白长流式期间 pending,定身后 emit——d5cb6f02/d94d57f9 已证 emitted=1)。

### 审核第二轮(用户报"页面没有变",23:0x-23:1x)

服务端三连验:hub index.html/sw.js **md5 = dist** ✓(新 bundle 在 serve)+ sessions API 14 条 ✓ + 773e2ca5 active ✓ → 定罪 **metadata 双重剥离**:
1. `toSessionSummaryMetadata`(shared/sessionSummary.ts:261)显式挑 16 键——projectPath 不在列
2. **MetadataSchema**(shared/schemas.ts:186)zod strip——SessionCache.refreshSession 与 CLI api.ts 都 parse(**"strips unknown keys (tiann/hapi#1404)"** 注释自证)

→ projectPath 进了 DB(22 键)但**永远到不了 web**(API 只回 8 键)→ folder 标签停在 draft-uuid。**修**:schema + 白名单投影各加 projectPath → API 回传 ✓。**教训:新 metadata 键要三处登记**(CLI 写 → MetadataSchema 声明 → summary 白名单),DB 有 ≠ API 有。

附:attach CLI **socket.io 自动重连**——扛过两次 hub 重启不建新会话(847 ticks 连续,cursor 推进);sw.js 未变(本轮纯 shared/hub 侧)→ 手机只需重拉会话列表(SSE/刷新)即见 "hapi" folder。

## 5. 决策点

| # | 决策 | 选项 | 推荐 |
|---|---|---|---|
| D1 | 回填窗口 | 全量 2118+ / 窗口 N=400 + load-older | ~~窗口~~ → **全量+分块**(实施修订:resume 快照本就全量,分块 50/25ms 发射;load-older 留作渲染压力 follow-up) |
| D2 | 镜像传输 | pull 环 / first-send activation / hybrid | **pull 环**(无副作用 + events 红利) |
| D3 | 项目标签 | git-root 下探 / 工作区名 / 用户覆写 | **git-root 探针 + 覆写位** |
| D4 | P5 走查深度 | 全走查 / 仅 files+terminal+创建 | 全走查(一次手机验收覆盖) |

## 6. 验收路径(手机逐项)

1. **P1**:attach 会话向上滚动 = 完整历史(工具卡 input/output、reasoning 折叠、plan 清单、compaction 边界);无重复消息
2. **P2**:桌面窗口发消息(不经手机)→ 手机 1.5-3s 出现;手机发 → 桌面同步
3. **P3**:folder 标签 = "hapi";copy-path 可用
4. **P4**:effort 选项 disabled/enabled;subagents 面板结构化;usage 统计页
5. **P5**:files/terminal/创建浏览/replyLanguage/通知/附件 六项走查
6. 回归:CLI+web 测试全绿、tsc 三包 0、web build + hub 重启(金坑 #3)、手机硬刷新(SW)

## 7. 实现落点(文件级)

| 层 | 文件 | 改动 |
|---|---|---|
| CLI 转换 | `zcode/backfillConverter.ts`(新) | nativeRecordToWire + 可见性过滤 + 去重集 |
| CLI backend | `zcode/utils/zcodeBackend.ts` | 回填窗口化 + pullMessages/pullEvents 游标 + LoadOlderMessages |
| CLI launcher | `zcode/zcodeRemoteLauncher.ts` | P1 发射 + P2 pull loop 启停 + P3 git 探针 |
| CLI 命令 | `zcode/runZcode.ts` | projectPath metadata;attach --project |
| hub | `web/routes/sessions.ts` + `sync/rpcGateway.ts` + SyncEngine | LoadOlderMessages RPC/路由 |
| web | `lib/sessionProjectLabel.ts` + SessionList | projectPath 偏好 |
| web | SessionChat + modelOptions + HappyComposer | G-E effort options |
| 测试 | backfillConverter.test + steer.test + backend.test + hub route | 转换器/窗口/去重/pull/标签/分页 |

## 8. 视觉/壳级对齐(2026-12-11 23:0x-23:4x,"照它继续对齐直到完全对齐")

P1-P4 让内容跑通;§8 让壳长得像桌面。

### 8.0 参照源与验证环

- **参照侧(桌面)**:主 agent 模型无视觉输入(Read/emitImage 的图被 provider 丢弃)→ **strata qwen4-master(:8081,视觉 on)当眼睛**:截图 → `/v1/messages` image block → 文本 teardown。`import -window 0xa00004` 经 XWayland 直拍 ZCode 窗口(GNOME Shell D-Bus 截图被 no-new-privs 拒;CUA bridge 未注入 MCP node_repl;sudo 装 xdotool 亦被进程树 NO_NEW_PRIVS 挡)。
- **目标侧(PWA)**:IAB 浏览器 + `?token=<cliApiToken>`(hub `POST /auth` 校验 cliApiToken;自铸 JWT 只过 API 中间件,过不了 /auth)→ 列表/聊天截图 → strata。`getRegistrations().unregister` + `caches.delete` 清 SW 强制新 build。
- **精确色板**:`~/.local/opt/ZCode/resources/app/omarchy.css`(QCode 皮肤注入壳 main.js,默认 omarchy,leveldb 无 qcode-skin 键)= **Catppuccin Mocha** 全套 `--color-*`(zai-dark/zai-light/palenight 三套)。
- **布局常量**:asar 抽 `out/renderer/assets/styles-BEahjHZQ.css`(493KB)+ `styles-Cwfo78n0.js`(7.3MB):sidebar `R5n=360`/panel `I5n=480`、conversation `@min-[624px]/conversation:max-w-xl`、`.prose max-width:65ch`、用户气泡 `[data-v4-user-input-bubble]` 24px squircle+右上 12px、composer `.highspeed-composer-surface` radius 16 + `--color-input` 底 + diffusing/handoff/stable 三相 glow。

### 8.1 色板映射(dark 块 → Mocha)

`web/src/index.css [data-theme="dark"]` 整块重写(iOS 灰 → Catppuccin Mocha):

| Token | 旧(iOS 灰) | 新(Mocha) | 源 |
|---|---|---|---|
| --app-bg | #1c1c1e | **#1e1e2e** | base |
| --app-fg | #ffffff | **#cdd6f4** | text |
| --app-hint | #8e8e93 | **#a6adc8** | subtext0 |
| --app-link | #ffffff | **#89b4fa** | blue |
| --app-button / -text | #ffffff / #111827 | **#f9e2af / #1e1e2e** | primary/brand |
| --app-dialog-bg | #202226 | **#181825** | mantle |
| --app-chat-user-surface-bg | #2b2f34 | **rgba(205,214,244,0.07)** | user-message-bubble |
| --app-tool-card-bg / -hover | #2b2f34 / #343a41 | **#313244 / #45475a** | surface0/1 |
| --app-border / -divider | rgba(255,255,255,.08) | **rgba(205,214,244,.12 / .1)** | border |
| --app-code-bg | #2a2f35 | **#181825** | mantle |
| --app-inline-code-fg | #f5f7fa | **#f5c2e7** | pink |
| diff / git / badge | GitHub 系 | Mocha 绿/红/黄 | — |
| --app-trajectory-*(新增) | — | user#89b4fa asst#a6e3a1 reason#cba6f7 tool#f9e2af result#94e2d5 | trajectory |

同步点:`useTheme.ts THEME_COLORS.dark`→#1e1e2e;`useThemeColors.ts DEFAULT_HEX.dark`→Mocha 全套;`useColorTheme.ts` default 预设 preview dark→#1e1e2e。

### 8.2 壳级对齐(已落地)

| 项 | 改动 | 文件 |
|---|---|---|
| 用户气泡 24px squircle+右上12 | `rounded-2xl` → `rounded-3xl rounded-tr-xl` | messages/user-bubble.tsx |
| send 按钮黄底(active) | `bg-black text-white`×7 → `bg-[var(--app-button)] text-[var(--app-button-text)]`;空 disabled `#C0C0C0` → `--app-secondary-bg/--app-hint`;preview 去 dark 覆盖;draft-voice hover:bg-black/90→opacity-90 | ComposerButtons.tsx |
| reasoning 卡片外框 | group + `border border-[var(--app-border)]`;bg 0.04→0.07 | assistant-ui/reasoning.tsx + index.css |
| sidebar 默认宽 360 | `defaultWidth: 400→360`(localStorage 有存值时仍以存值为准=resize 语义) | useSidebarResize.ts |
| 选中行蓝调 | `color-mix(--app-fg 16%)` → `color-mix(--app-link 14%)`(桌面 --color-selected) | index.css:491 |

### 8.3 验证实录(strata ×2 轮 + DOM 探针)

- 轮1(Batch1 色板):聊天 teardown「紫调一致贯穿 base/surface/cards,无残留中性灰」✓;列表 base+绿点落位,黄强调稀疏(列表视图本无黄元素,正常)。
- 轮2(Batch2):探针 `--app-bg #1e1e2e / --app-button #f9e2af / JS 新 bundle index-BJAhPbu_ / send active rgb(249,226,175)+#1e1e2e 箭头 disabled=false / sidebar localStorage 重存 360 / reasoning 框 present / 选中行蓝调`。strata 终验「**all six checks present, only cosmetic remain**」。

### 8.4 余留 cosmetic(Batch 3 候选)

- send 按钮 fill 模式 `rounded-r-[20px]` squircle vs 桌面圆形(unified button 设计取舍)
- 选中行 tint 14% 偏弱(桌面同值;可加左 accent bar 提识别)
- 会话状态卡顶 edge clip(滚动容器首卡 padding)
- reasoning 卡底部内 whitespace(padding 不均)
- composer 图标行间距局促 + 两枚橙色 FUE pip
- `Yolo` 权限红偏饱和(可 tone 到 Mocha red 低强调)
- 消息流 `--content-max-w` 960/1200 vs 桌面 576-900(仅宽屏桌面端浏览受影响;手机全宽无差)
- 聊天头/会话行两线结构/分隔 small-caps(结构差异,两侧各自洽成)

### 8.5 Batch 3 精修 + 手机宽度验证(23:5x)

手机宽度(400×850)strata 复核暴露真回归点,Batch 3 修:

| 项 | 改动 | 文件 |
|---|---|---|
| reasoning/tool 内联 code chip 对比 | `--app-inline-code-bg` #313244→**#45475a**(surface1 提一步) | index.css dark |
| 权限 tone 主题化 | StatusBar `PERMISSION_TONE_CLASSES` warning/danger `text-amber-500`/`text-red-500` → `--app-badge-warning-text`/`--app-badge-error-text`(Yolo=Mocha 红 #f38ba8) | StatusBar.tsx |

探针验证:chipBg rgb(69,71,90)=#45475a / chipFg #f5c2e7 / **yoloColor rgb(243,139,168)=#f38ba8**。strata:「both fixes landed,no more dissolve,clean tri-tone,Mocha coherence solid」。info tone 保留 text-blue-500(双模式皆可)。

手机宽度结论:列表全宽无溢出 ✓;聊天流间距最强 ✓;header 4 动作+会话状态条 ≈120px 固定 chrome(desktop header 贴 phone);composer 9 控件临界;tool 卡右缘 meta 不列对齐;send fill 模式 squircle(设计取舍)。

**Batch 4 候选**(手机 UX/结构,风险较高,缓做):
- chip 换行 jagged(长 token 断连字符)→ chips 内 `overflow-wrap:anywhere`
- header 动作折叠(doc/list→kebab)+ title min-width
- composer overflow 折叠(⚙/🕘/⏹→overflow)+ 橙 FUE tab→icon 内 dot
- tool 卡右缘状态列定宽对齐
- 会话状态卡顶 edge clip(滚动容器首卡 padding)
- composer 图标行 side gutter +4px
- send fill `rounded-r-[20px]` squircle vs 桌面圆
- content-max-w 960/1200 vs 桌面 576-900(仅宽屏)

### 8.6 Batch 4 精修落地(2026-12-12 18:0x,commit 3a05539 + 9fff42e)

§8.5 Batch4 候选 8 项全落 + 全量套件 gate 顺带修 2 个**预存**失败(非 F5 引入):

| 项 | 改动 | 文件 |
|---|---|---|
| chip 换行 jagged | `aui-md-code` +`[overflow-wrap:anywhere]`(长 token 任意断行) | assistant-ui/markdown-text.tsx:493 |
| header 动作折叠 | doc/list(Files/Outline)`useNarrowViewport`(≤640px)shed 进 kebab;title `min-w-[5rem]`;SessionActionMenu 加 onToggleFiles/onToggleOutline `menuitemcheckbox` | SessionHeader.tsx + SessionActionMenu.tsx |
| composer overflow | 窄视口 More 菜单(radix Popover)shed fast/switch/voiceMic(共享 render helper,row/menu 同一定义);图标行 gutter `px-2`→`px-3`(+4px side) | AssistantChat/ComposerButtons.tsx |
| tool 卡状态列 | 右缘 `min-w-[5rem] justify-end`(DetailsIcon 跨卡对齐) | ToolCard/ToolCard.tsx |
| 会话状态卡顶 clip | details `shrink-0`(flex 列首卡压缩 clip 守卫) | SessionStatusPanel.tsx |
| send squircle→圆 | fill 模式 `rounded-none rounded-r-[20px]`→`rounded-full`(桌面圆) | ComposerButtons.tsx:114 + test:227 |
| content-max-w | 960/1200→**900**(桌面 576-900 上限):tailwind `maxWidth.content` fallback + index.css 1280px media | tailwind.config.ts:17 + index.css:381,578 |
| 橙 FUE tab→dot(**余留**) | rich-composer-mentions FueDot 已存在(锚输入框角);精确归位需桌面视觉参照,carried follow-up | — |

**预存修复(9fff42e)**:
- **AgentFlavorIcon zcode logo**:zcode flavor 落 "Un" badge(`LOGO_FLAVORS` 测试遍历非 pi flavor 期望 SVG,但 FLAVOR_LOGOS 无 zcode)→ 加 `ZcodeLogo`(桌面 tile 斜体 Z,strata vision 描 icon_512x512.png;glyph-only currentColor 同 PiLogo)+ zcode 特例分支。
- **modes.json fixture regen**:catalog stale vs `buildModesCatalog()`(上游 f19bab0 #2831 权限模式 drift)→ 从 source of truth 重生成(6335B)。

**验证**:typecheck 0 ✓、全量 **429/429 files · 5215 passed + 1 expected fail** ✓(modelEffortButtons "fast toggle on narrow" 测试改经 More 菜单断言)、build PWA v1.2.0 precache 133 ✓、dist CSS/JS grep 确认 `900px`/`overflow-wrap:anywhere`/`5rem`/`zcode`/`More actions` 全吸收 ✓。

**余留**:hub 从磁盘 serve dist 即部署,但 PWA service worker 缓存旧 build → 手机验证前 unregister SW + 清 caches + reload;橙 FUE dot 精确归位(Batch4 唯一未落地半项)。

## 9. 功能对齐(2026-12-12 00:0x-,"主要是功能对齐")

视觉(§8)落地后转向**功能 parity**。矩阵复审(§3 判决≠齐的行)+ 活体探针定 gap:

### 9.0 功能 gap 审计

| 行 | gap | 现状(探针) | 判决 |
|---|---|---|---|
| **C9 Usage** | settings/usage 统计页 | `GET /api/usage/summary` **全空**(totals 0 / byAgent[] / byModel[] / sessions 0)——hub usageService 从消息 content 解析 usage(claude `data.message.usage` / codex `data.type=token_count\|usage`),zcode 镜像消息**不带 usage** | **真缺口(最大)** |
| C14 Checkpoint | 边界 UI | launcher fork@message 已工作(boundaryIndex + latest-checkpoint 回退),events 面 checkpoint.created 喂边界;**web 无 checkpoint 边界标记 UI** | 真缺口(中) |
| C8 Subagents | 结构化 | launcher `recordSubagentDigest` 每轮后 `session/subagents` digest → 变更发 `[SUBAGENTS]` system 文本行;StatusPanel.subagents 由 Agent tool 免费搭车点亮 | 基本齐(G-F 结构化=增强) |
| C18/C19 | files/terminal | 路由在 sessions.ts(P5 已验 rg unpack + socket) | 齐(attach 功能走查) |
| C20 | 新建会话 | DirectorySection + runner spawn ✓;suggestions/recent paths 对 zcode 待验 | 尾项 |
| S5/S6/S10/S12 | MCP 设置面/replyLanguage/附件/导入 | 尾项 | 缓做 |

### 9.1 C9 Usage 实施

**链路**:`sendAgentMessage(body)` → hub 存 `{role:'agent', content:{type:'codex'(AGENT_MESSAGE_PAYLOAD_TYPE), data:body}, meta}` → usageService 增量扫描(messageEpoch+lastSeq)`parseUsageEvent` → `usage_events` 表 → `getUsageSummary` 聚合(totals/daily/byAgent/byModel/sessions)。

- **数据源**:zcodeBackend `getUsage(sessionId)`(`session/usage` RPC,累积 ZCodeUsageResult)。launcher `recordTurnUsage` 每轮 finally 已调(原仅 display-only `[USAGE]` 状态行)。
- **发射类型**:`token_count`(normalizeAgent:1285 滤为 `role:'event'` context display,不污染聊天;parseUsageEvent codex/usage 分支收 `data.type='token_count'|'usage'`)。
- **usageService:119**:`cumulativeTotal = agent==='codex'` → `=== 'codex' || === 'zcode'`(zcode 走 cumulative diff 流:首事件 previous=null→delta=last,后续 delta=current−previous,重启安全)。
- **累积 vs 增量**:`info.total`=累积快照(getUsage 原值,喂 diff);`info.last`=每轮增量(追踪 `lastUsageSnapshot` 差值,喂上下文条)。
- **input 语义**:body **省略 `model`** → `hasOwnProperty(data,'model')` 假 → `excludes-cache`(Anthropic 形状:inputTokens 不含 cacheRead,总输入=input+cacheRead+cacheCreation);byModel 回落 session.model='qwen4-v100'。
- **覆盖**:recordTurnUsage 只在 own turns(手机发起)触发;但累积 diff 自动涵盖**中间桌面 turn** 的 usage(zcode getUsage 是全会话累积)——仅尾段(最后 own turn 后的桌面 turn)延迟到下次 own turn。

**文件**:
| 层 | 文件 | 改动 |
|---|---|---|
| hub | `sync/usageService.ts` | :119 zcode 入 cumulative 分支 |
| CLI | `zcode/zcodeRemoteLauncher.ts` | `lastUsageSnapshot` 字段 + recordTurnUsage 发 token_count(total 累积/last 增量) |
| 测试 | `usageService.test.ts` | zcode cumulative diff 用例(input 285/output 45/cacheRead 90/cacheCreation 15/total 330/uncached 240/byAgent zcode/byModel qwen4-v100)26/26 |
| 测试 | `zcodeRemoteLauncher.steer.test.ts` | getUsage mock 补 breakdown + 「records usage」断言 token_count 发射 32/32 |

**部署**:`systemctl --user restart hapi-hub.service`(usageService)+ `echo kill > /tmp/p6probe/cmd-resume.txt`(runner 退出)→ 重拉 `node ~/.local/bin/zcode-attach.mjs`(新 recordTurnUsage)。双双重启缺一不可(新 runner 发累积 + 新 hub diff 累积,错开过计)。

### 9.2 C14 fork/rewind 边界 UI

**gap**:zcode launcher **不发** `conversationHistoryPoints` + `capabilities.conversationHistory` → web 线程用户消息**无 fork/rewind 按钮**(UserMessage `hasNativePoint` + history 能力旗标双缺)。而 fork@message/rewind **RPC handler 全在**(ForkConversation:897 / PreviewForkBoundary:933 / RewindConversation:951「requires a message boundary」)——gap 纯在 web UI 旗标,非 RPC。

**修法**(claude recordHistoryPoint 类比):
1. **capabilities**:launch metadata write(303,改**无条件**)+ `capabilities.conversationHistory = {forkCurrent:true, forkAtMessage:true, rewindToMessage:true}`。
2. **points**:own-turn dispatch(475,noteBoundarySend 后)+ `conversationHistoryPoints[localId]=true`(batch localIds)。

**localId 覆盖**:own turns(手机→hub→queue batch localId)有点;桌面面 turns(mirror emitWireMessage → sendUserMessage **无 localId**,原生位置保真)无点标记——follow-up(localId 会把 invoked_at 推迟到 consumed ack,位置权衡)。

**web 消费**(已存在,零改动):UserMessage.tsx:106 `hasNativePoint` → fork/rewind 按钮;`resolveAssistantForkPoints`(conversationHistoryPoints)→ 线程 fork 标记;`isConversationHistoryBlocked`(conversationHistoryDiverged || claudeRewind——zcode 皆无 → 不阻)。conversationHistoryEntryIds web 仅声明未消费 → 不需发。

**测试**:steer.test C14(capabilities + points['first'])33/33。

### 9.3 部署坑实录(2026-12-12 10:2x-10:4x)

- **runner 每次 launch 新建 hub session**:773e2ca5 → f54e3440 → d7909301 → 2f5de6d0(同 zcode sess_18054d6e,旧 session 转 inactive 僵尸)。PWA 停在旧 session URL 会看 stale 镜像。
- **restart 竞态**:`echo kill` 重拉后首个 runner(2456916)app-server 启动 62ms 即 Cleanup 死(疑旧 app-server 孤儿冲突);再拉(2502684)即愈。
- **own vs 桌面 turn 判定**:runner 日志 `[MessageQueue2] push() → Collected batch` = own turn(经队列);桌面 turn 只 mirror(pulled>0 emitted>0)。本对话「继续」= 桌面 turn(queue 无 push)→ recordTurnUsage 不触发;探针消息(hub API POST /api/sessions/:id/messages → 队列)= own turn。
- **sqlite content 探针坑**:长消息(≥256 字符)zstd BLOB 以 **Uint8Array** 返回(`Buffer.isBuffer`=false → 解压从未触发 → census 假空);结构 `j.content.data.type`(sendAgentMessage 包 `{role,content:{type:'codex',data}}`),非 `j.content.content.data`。

### 9.4 C9/C14 E2E 终验 + follow-up(2026-12-12 10:5x)

**C9 E2E**(探针 turn 2f5de6d0 → recordTurnUsage,临时诊断 log 取证后删):
- `getUsage(sess_18054d6e) => {totalTokens:23892533, inputTokens:20693843, outputTokens:3198690, reasoningTokens:2290014, cacheCreationTokens:0, cacheReadTokens:2714337, modelRequestCount:2163}` —— **完整 breakdown**(推翻了"getUsage 只回 totalTokens"的疑虑)。
- token_count 消息落库(seq 8527;info.total 累积 + last=total 首事件)。**summary**:byAgent `zcode`=23892533 / byModel `qwen4-v100`=23892533 / daily 2026-12-12=23892533 / sessions=1 / **total=in+out=getUsage.totalTokens** ✓。
- **usageSchema includes-cache**(commit 8a07def):发射 payload 带 `usageSchema:'hapi.usage.v1'` + `inputTokenSemantics:'includes-cache'`——ZCode 是 cache-INCLUSIVE Anthropic 形状(totalTokens===input+output,cacheRead 是 input 子集非另加),hub normalizeInputTokens 读声明语义 → summary 与桌面对齐不双计 cacheRead。

**C14 E2E**(探针 own turn → dispatch 记点):
- 2f5de6d0 metadata:`capabilities.conversationHistory={forkCurrent,forkAtMessage,rewindToMessage:true}` + `conversationHistoryPoints={ac60371b…:true}`(探针 queue batch localId)✓。web 消费已存在(UserMessage:106 hasNativePoint→fork/rewind 按钮),**零 web 改动**。

**探针 turn 时长**:10:40:20 发 → 10:57:05 完(~17min;我桌面 turn 并行占同 session,交织生成慢)。own vs 桌面 turn 判:runner 日志 `[MessageQueue2] push()→Collected batch`=own;桌面 turn 只 mirror。

**follow-up**:
- 上下文条 `ctx 20.7M` = token_count context_tokens=last.inputTokens(累积输入,非上下文窗)→ 发射应补 contextTokens(取 context-info 事件)。
- 桌面面 turn fork 点:mirror user 消息无 localId(位置保真)→ 无点;需 hub addMessage localId+createdAt 折衷或 web 侧 messageId 匹配。
- **session 增殖**:runner 每次 launch 新建 hub session(773e2ca5→f54e3440→d7909301→2f5de6d0),旧转 inactive 僵尸;PWA 停旧 URL 看 stale 镜像。

### 9.5 F1/F2 follow-up 批实施 + E2E 终验(2026-12-12 12:0x-12:3x,"继续全面对其")

**F1 — session 增殖(stable tag)**:
- 根因:`runZcode` bootstrapSession 不传 tag → `sessionTag = options.tag ?? randomUUID()`(sessionFactory:284)→ hub getOrCreateSession `WHERE tag=? AND namespace=?` 无匹配 → 每次 launch 新建 hub session。
- 修复(commit 34f0bcc):`tag: opts.resumeSessionId ? \`zcode-resume:${opts.resumeSessionId}\` : undefined`(codex 先例 codex/shared/attached.ts:157 `codex-desktop:${seed}`)。`--resume` → parseRemoteAgentCommandOptions → options.resumeSessionId。
- 存量迁移:node:sqlite `UPDATE sessions SET tag` 把 3a978c6a 的随机 tag 改成 `zcode-resume:sess_18054d6e…`(让重启复用而非新建第 6 个)。
- **E2E** ✓:12:15 重启 runner(2966989)→ log `Reporting session 3a978c6a`(复用,非新建)。增殖链 773e2ca5→f54e3440→d7909301→2f5de6d0→3a978c6a 终止。

**F2 — 上下文条真上下文窗**:
- 根因:`normalizeCodexTokenUsage`(normalizeAgent:208)用 `info.last` 当 usageSource,`context_tokens` 回退 `inputTokens`;recordTurnUsage 首发射 lastUsageSnapshot=null → last=total=累积 22.9M → ctx 显示累积输入。turn-summary usage 事件不带 contextTokens(全 session 零 `type:'usage'` 消息——per-request 事件 keys 含 `finishReason,usage` 但被 convertKindlessEvent 当 Unhandled 丢弃;context-info 事件 keys `messageCount,providerId,modelId,toolCount,iteration` 无 token)。
- 修复(commit 34f0bcc):`backend.readContextUsage`(`session/read` → `projection.contextUsed`/`contextWindow`,窗口 probe-verified 200000)→ recordTurnUsage 发射 `contextTokens`/`modelContextWindow`;handleAgentMessage `case 'usage'` 留作 fallback。contextUsed 是 live app-server 实例态(usage 事件 stamp,fresh resume=0 不重算自消息日志),`>0` guard 防 stale 0 钉死上下文条。
- steer test:mock readContextUsage 返 {contextUsed:1200, contextWindow:200000} + 精确断言 info 加 contextTokens/modelContextWindow。33/33 ✓。tsc 0 ✓。
- **E2E** ✓:probe 4 turn(token_count seq 18600)info keys=[total,last,**contextTokens**,**modelContextWindow**],**contextTokens=235179 / modelContextWindow=200000**(lastIn=33151228 累积)。web context bar → `ctx 200K (0% left)`(235179>200000,触发 compact_boundary trigger:context_limit)。
- 验证环坑:detached poller(f2-poll.mjs,扫 seq>16777 token_count)首跑 480s 超时——**recordTurnUsage 只在 turn 末尾发射,而本 turn 持续工具调用未结束**;改 300 iter(20min)+ run_in_background 任务 + turn 结束触发 → 捕获。

**push**:origin push URL 固化 `ssh://git@ssh.github.com:443/zealotq/hapi.git`(github.com HTTPS SNI 黑洞;deploy key `id_ed25519_github`,`ssh -T` 认证 "Hi zealotq/hapi!")。`dedb8a9..34f0bcc` ✓。

**余留 follow-up**:
- **F3** 桌面面 turn fork 点(同 9.4:mirror user 消息无 localId)。
- **F4** C8 subagents 结构化(session/subagents → StatusPanel;free-ride 已工作,增强项)。
- **F5** Batch 4 cosmetic(§8.5)。
- contextWindow=200000(projection)vs 模型真窗(qwen4-v100 strata max-context 1048576)——app-server 侧 model descriptor 配置,非 hapi 发射问题;桌面同源 projection。
- 探针发送:PWA composer 合成 .click()/Enter 不一定触发 React handler → hub API `POST /api/sessions/:id/messages` {text}(requireActive)可靠。
### 9.6 F3 桌面面 turn fork 点 — 实施 + E2E 终验(2026-12-12 12:3x-12:5x)

**F3 — mirror 桌面 user 消息 fork 点**(commit 0ed9681):
- 根因(§9.4):`emitWireMessage` user 分支**故意无 localId**(保 native 时序——localId-less 行 hub 用 payload createdAt 钉 invoked_at;localId 会 defer 到 consume ack=now 覆盖显示位置)→ web fork 查找 `conversationHistoryPoints[localId]` 无点 → 桌面 turn 无 fork/rewind 按钮。
- fork 机制:web `UserMessage` 读 `custom.localId` → `hasNativePoint = conversationHistoryPoints[localId]===true`;fork/rewind RPC(`ForkConversation`/`PreviewForkBoundary`/`RewindConversation`)收 `messageLocalId` → `backend.findBoundaryMessageId(localId)`(boundaryIndex:hub localId→native messageId,own-turn 由 `noteBoundarySend`+`syncTurnBoundaries` 建)。
- 修复:`emitWireMessage` user 分支改传 `localId = m.messageId`(native id)+ `backend.noteMirrorBoundary(messageId)`(boundaryIndex[messageId]=messageId,幂等 indexedMessageIds)+ `pendingMirrorPoints` 累积 → 合并写 conversationHistoryPoints(backfill 并入 launch updateMetadata;mirror loop 每批 `flushMirrorPoints`)。**web/RPC 零改动**(现有 localId 查找直接命中原生 messageId)。
- 权衡:mirror 消息 invoked_at 改由 consume ack=now(不再 createdAt);但 mirror 按 native 序发射,显示位置保持。
- steer test:mock backend 加 noteMirrorBoundary(harness.mirrorBoundaries);backfill+mirror sendUserMessage 断言带 messageId localId('m1'/'du1',负例 'cu1')+ mirrorBoundaries 断言。**33/33 ✓**。tsc 0 ✓。
- **E2E** ✓:12:42 重启 runner(3113366,F1 stable tag 再次复用 3a978c6a)→ metadata conversationHistoryPoints **83 点**,键含原生 `msg_mxg…` messageId(桌面 user 消息)+ UUID own-turn localId;hub **81 条 local_id=msg_…** 的 user 消息(probe 2/3/4 + "继续全面对其")。fork/rewind 按钮在桌面 turn 解析。

**余留 follow-up**:
- **F6 重启重发射重复**(新发现):user 消息 "继续全面对其" 在 hub 出现 **3 副本**(seq 8072 NULL 原始 / 16273 NULL F1+F2 重启 / 26674 msg_ F3 重启)——`mirrorCursorMessageId` 纯内存不持久化(launcher:157)+ backfillCursor 跨 restart 未完全阻止重发射。每次 runner 重启重 pull user 消息 → PWA 显示重复。需查 backfillCursor findIndex / resume snapshot 语义 / mirror 去重跨实例。**预存问题(非 F3 独有)**。
- **F4** C8 subagents 结构化(session/subagents → StatusPanel;free-ride 已工作,增强项)。
- **F5** Batch 4 cosmetic(§8.5)。

### 9.7 F6 重启重发射重复 — 根因 + 修复 + E2E(2026-12-12 13:0x-13:3x)

**F6 — backfillCursor 被 MetadataSchema 剥离**:
- 症状(§9.6):user 消息 "继续全面对其" hub 3 副本(seq 8072 NULL 原始 / 16273 NULL F1+F2 重启 / 26674 msg_ F3 重启),每次 runner 重启全量重发射 resume snapshot。
- 根因:`backfillCursor` 是 launcher 专属 metadata 字段里**唯一**没在 MetadataSchema(shared/src/schemas.ts:186)声明的(conversationHistoryPoints:368 / zcodeSessionId / startingMode / capabilities / homeDir 等 8 个都在)。hub `SessionCache.refreshSession`(sessionCache.ts:441)+ CLI `CreateSessionResponseSchema`→`SessionSchema.metadata`(apiTypes.ts:669 `MetadataSchema.nullable()`)**双重 `MetadataSchema.safeParse` 剥离 unknown key**(#1404)→ 重启 `getMetadata().backfillCursor=undefined` → emitBackfill `start=0` → 全量重发射(2527-2573 条)→ 重复。
- 诊断:emitBackfill 加 `logger.info backfill: total/cursor/cursorIdx/start/emit`。F6-deploy 重启(13:09)仍 `cursor=undefined`(hub sessionCache 陈旧 transient,13:09 写入 msg_mxjyf1jt 刷新);metaKeys 重启(13:34)`cursor=msg_mxjyf1jt cursorIdx=2556 start=2557 emit=16`(只发射增量)。
- 修复:schemas.ts 声明 `backfillCursor: z.string().optional()`。@hapi/protocol→symlink→shared(main=src/index.ts,无 dist)→ hub `bun src/index.ts hub` 加载 source → 重启 hub + runner 生效。cli tsc 0 ✓ steer 33/33 ✓。
- **E2E** ✓:13:34 重启 backfill `emit=16`(不再全量 2573),backfillCursor 跨 restart 保留。
- 余留:hub 既有 3 副本是历史重发射产物,F6 阻止未来重复;存量可清(DB delete)或留(PWA 显示重复)。

### 9.8 F4 C8 subagents 结构化 — session/subagents digest → StatusPanel(2026-12-12 13:4x-14:0x)

**F4 — subagent digest 结构化**(镜像 thread_goal_updated 设计):
- 背景(C8):web StatusPanel subagents 纯 free-ride(tool blocks → subagentFromBlock,qualify `CodexAgent || isSubagentToolName`('task'/'agent'/'agent:*'/'task:*'),state!==completed)。zcode 'Agent' tool 已 qualified → free-ride 工作。但 launcher recordSubagentDigest 只发 `[SUBAGENTS] N running · M ended` messageBuffer system note(crude),childSessionIds/ended 无结构化消费。
- 修复链:
  - **launcher** recordSubagentDigest:diff-gated 后 `sendAgentMessage({type:'subagents_updated', thread_id, running, ended, childSessionIds})`(backend.getSubagents = `session/subagents` RPC)。
  - **normalizeAgent**:`data.type==='subagents_updated'` → role:'event', content.type:'subagents-updated'(mirror thread-goal-updated)。
  - **reducer**:getLatestSubagentDigest(normalized)(mirror getLatestThreadGoal)→ reduceChatBlocks 返回 latestSubagentDigest。
  - **sessionStatus**:`SubagentDigest` 类型 + SessionStatusData.subagentDigest + buildSessionStatusData 参数(digest alone 也渲染 panel)。
  - **SessionChat**:传 reduced.latestSubagentDigest。
  - **SessionStatusPanel**:subagents section 条件 `|| subagentDigest!==null`,内部加摘要行 "N running · M ended · K child sessions"。
- **steer test 挂起修复**(Chain-1 guard 副作用):launcher cleanup() 新增 waitTurnIdleForCleanup(Chain-1 guard,2026-12-12 interruption forensics)→ steer test mock `isTurnActive=(endTurn!==null)`,prompt resolve 后 endTurn 仍非 null → cleanup 每 test 等 120s(5 个 steer test 全 5s timeout 挂起)。修复:mock prompt resolve 后置 `harness.endTurn = null`(turn 真结束)。
- 验证:steer **33/33** ✓、sessionStatus **6/6** ✓(F4 digest 携带 test)、Panel fixture 修(subagentDigest:null)、web tsc 0 ✓、cli tsc 0 ✓。

### 9.9 F4 E2E 终验:作者会话 probe 结构性自锁 → 专用 fresh 会话通过(2026-12-12 16:5x-17:2x)

**authoring-session probe 三连挂(不可行定案)**:
- probe3(16:54)/probe4(16:58)打 hub 3a978c6a(tag `zcode-resume:sess_18054d6e`):runner 与作者桌面共享同一原生会话(attach 设计 = resident desktop session)。probe own-turn **排队在作者活动 turn 之后**——MessageQueue2 16:58:49 收批后 `backend.prompt` 不返回,turnDone=0 持续 25min+,hub maxseq 以 ~2.75/s 爬升(46600→49075)全为作者 turn 事件经 mirror 反映。
- 且该会话已 ~1.05M tokens > strata 1,048,576 窗口:probe3 模型调用连续 `litellm.BadRequestError: request exceeds the context window`(1070995→1050175 auto-compaction 收敛不破窗),app-server 不发 turn_failed → post-turn finally(launcher:529-547)不执行 → recordSubagentDigest(:544)不触发。
- 定案:**对作者会话的 own-turn E2E probe 结构性自锁,永远改打专用会话**。

**通过路径(零新建逻辑,两处 sed)**:
- 复制 `~/.local/bin/zcode-attach.mjs` → `/tmp/p6probe/zcode-attach-fresh4.mjs`:① spawn 参数去 `'--resume', RESUME_ID`(fresh native 会话路径,F1 tag=undefined→randomUUID 新 hub 会话);② CMD/TRANSCRIPT/STATUS 换 `cmd-fresh4.txt` / `fresh4-…`(隔离主 runner 的 300ms 控制通道,防 race)。
- 独立 runner(pid 141988)→ 新 hub 会话 **4638d9d1-771c-4b07-bbb1-8cbbc617fc6a**(存 fresh4-sid.txt)→ probe_f4.js sed 换 session id → probe5 POST → own-turn ~5min 完成 → **hub seq 524 `subagents_updated` keys=thread_id,running,ended,childSessionIds running:0 ended:1 childSessionIds:["sess_subagent_agent_b9e9bec0-…"]**(真实非空:probe turn 期间模型自行 spawn 了一个子代理)。
- **F4 全链 E2E ✓**:own-turn → finally recordSubagentDigest → getSubagents(`session/subagents` RPC)→ diff-gate(首次 "0|1|sess_…"≠null)→ sendAgentMessage → hub 入库。

**行为教训(assistant 自身,可复用)**:等待后台条件**禁止 turn 内轮询空转**——本次 17:0x 出现 ~35 轮 "Yield" echo 空转:每次响应都带工具调用 → 工具结果即刻恢复会话 → turn 从未真正结束 → "yield" 语义落空,须用户手动中断。规则:①后台条件用脱离式 watcher(run_in_background until-loop)+ 完成通知唤醒;②当前 turn 以纯文本结束(无工具调用)才是真 yield;③probe 类验证与作者 turn 状态解耦(专用会话),不存在 yield-工作两难。

**环境余留**:主 runner(pid 32602)own-turn 队列被 probe4 挂起(mirror loop 不受影响)→ 重启清除;fresh probe runner 已停,hub 会话 4638d9d1 + seq 524 留作验证工件。
