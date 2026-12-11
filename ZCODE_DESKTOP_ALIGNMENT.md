# ZCode Desktop 对齐设计方案(G-Alignment)

> **问题定义**:此前的推进是补丁式——"把对话跑通"就算完(attach 往返 → 标题 → 回填 5 条 → 模型/权限 picker 各修一处)。用户视角:**手机 PWA 要与 ZCode 桌面端的 UI 及内容全面对齐**——会话归属、完整历史、工具卡细节、面板、控制、项目文件夹、跨面镜像,一处不缺。
>
> **证据基座**(2026-12-11 晚活体探针,`/tmp/p6probe/`):backsync.mjs/2/3/4(resume 响应解剖)、replay.mjs/2(subscribe 重放语义)、census.mjs(事件全量普查)、toolpart.mjs(parts 细节)。对象 = 常驻桌面会话 sess_18054d6e(2118+ 消息,17M tokens)。

---

## 1. 内容模型(四个数据面 + 运行时状态)

桌面会话的内容分布在**四个面**,持久性与可达性各不相同——这是全部设计的物理基础:

### 1.1 messages 面(持久,全量)
- `session/resume` → `res.messages` = **全历史**(探针:1828→2118 条,随 turn 增长)
- `session/messages {sessionId, limit, afterMessageId}` = 分页读(**判决:offset/beforeSeq 被拒,afterMessageId 接受**;limit 5000 全量返回)
- `session/read {sessionId}` = 消息读取(带 inputIntent/inputOrigin 元数据)
- record 形状 `{info, parts}`:
  - `info`:{messageId, role, semantics{origin,kind,uiVisibility}, synthetic, visibility, time, tokens, model, parentMessageId, metadata}
  - 可见性判决:synthetic/todo_reminder/system_reminder = model-only + uiVisibility hidden(**1887 条中 visible 1478**)
  - `parts` 类型普查:{step-start, reasoning, text, tool, step-finish, timeline, compaction}
  - **tool part**:{callId, metadata, state:{input(完整命令/参数), output?, status?}}——工具卡级细节
  - reasoning part:{text};text part:{text}

### 1.2 events 面(持久,粗粒度)
- `session/events {afterSeq, limit}` + `session/subscribe {afterSeq}` → `{eventSeq, events[]}` **游标重放**(判决:afterSeq 0 → 282 条全回放;无 afterSeq → 空)
- 存储普查(282 条):checkpoint.created 256(payload:{messageId, files, additions, deletions, items[{path}]} 工作区文件检查点=**rewind/fork 边界源**)+ session.updated 24(pendingCount/bundleDigest/workspaceIdentity)+ titleUpdated 1 + resumed 1
- **events 面里没有 deltas/工具事件**——那是 push 面的

### 1.3 push 面(瞬时,session/event 通知流)
- envelope 家族:turn.started / context-info / model_request / text_delta / reasoning_delta / tool_call(完整 input,lifecycle 事件故意跳过——converter 注释)/ turn.completed / steerQueued / steerDrained …
- **fan-out 判决(本设计最重要的发现)**:
  - bd4fe4b0(sendOnce 订阅 **且跑过 turn**)→ 收到桌面面 turn 的 404 条消息 ✓
  - 6af9e48f(仅 subscribeToSession,从未跑 turn)→ 订阅先于 turn 启动,25s+12min 活跃 turn **0 条事件** ✗
  - replay 探针(纯订阅)→ 25s 仅 2 条自身 mcpTelemetry ✗
  - **结论:push fan-out 要求订阅进程是 runtime 参与者(跑过 turn);纯订阅者收不到推流**

### 1.4 运行时状态面
- `res.settings`:{mode.current, model.available[](ref.providerId/modelId + label + contextWindow + reasoning.levels), model.current{providerId,modelId,options}, thoughtLevel.available/current}——**G7 已种缓存**
- `res.projection`:{contextUsed, contextWindow, status, turnCount, pendingPermissions, activeToolCalls, mode}
- `res.runtime`:{eventSeq, contextUsage(cache 命中统计)}
- 工作区/项目:`~/.zcode/workspace/` 7 个工作区(4 个 draft-uuid);setting.json `recentProjects` = 工作区根路径;**draft-967de56a 工作区内 = data/ + hapi/(git 仓库)**——桌面项目文件夹的真身是工作区,实际工程在其中的 hapi/

---

## 2. 桌面 UI ↔ 手机 PWA 对照矩阵(内容级)

| # | 区域 | ZCode 桌面 | hapi 手机(zcode) | 差距判决 |
|---|---|---|---|---|
| 1 | **会话历史** | 全量 2118+ 条可滚动 | **回填 5 条 + 订阅后直播** | **G-A 最大缺口** |
| 2 | **历史渲染保真** | text/reasoning/**工具卡(input+output+status)**/plan/compaction 边界 | 直播:converter 全类型 ✓;回填:**仅 text** | **G-D**(回填 parts 转换) |
| 3 | **跨面镜像** | 桌面窗口所见即所得 | push fan-out 死(订阅-only)→ 桌面 turn 手机看不到 | **G-B**(需拉取环) |
| 4 | **项目文件夹** | 工作区(项目)分组,会话在项目下 | groupSessionsByDirectory(metadata.path)→ 标签 "draft-967de56a-…" UUID;进行中会话浮出分组 | **G-C**(标签/归属) |
| 5 | 会话列表 | 项目分组 + 标题 | 机器过滤 + 目录分组 + 标题(G-title ✓) | 基本齐 |
| 6 | Todos | 计划清单面板 | plan 镜像 → StatusPanel.tasks ✓ | 齐(直播) |
| 7 | Goal | goal 面板 + 控制轮 | thread_goal_updated ✓ + /goal 命令 ✓ | 齐 |
| 8 | Subagents | 子代理面板 | 仅 [SUBAGENTS] 文本摘要行 | G-F(G4 结构化) |
| 9 | Usage | 每轮 + 统计页 | 每轮 [USAGE] ✓;统计页无 web 面 | G-G(G3 尾) |
| 10 | 模型选择 | 原生 picker | **G7 ✓**(ListZcodeModels 5 真模型 + 当前值 + 应用链) | 齐 |
| 11 | 权限选择 | build/edit/plan/yolo/guarded | **G7 ✓**(SetSessionConfig + MODE 双向映射 + keepalive 落库) | 齐 |
| 12 | Effort | reasoning levels(disabled/enabled) | 应用链 ✓;**选项未接**(RPC 已回 thoughtLevel.options) | G-E(小) |
| 13 | Steer/队列 | 原生 steer | 诚实回退:队列 + busy 重试(300s 循环)✓ | 设计约束(wire 无 steer) |
| 14 | Rewind/Fork | 检查点 UI | fork@message + rewind ✓;**checkpoint 面未用于边界 UI** | 尾项 |
| 15 | Compact | /compact + 边界渲染 | 拦截 ✓;compaction part 存在(回填未渲染) | G-D 子项 |
| 16 | Switch/Handoff | space×2 双向 | ✓ E2E(§13e) | 齐 |
| 17 | 标题 | 生成/锁/同步 | ✓(事件 + resume 双通道) | 齐 |
| 18 | 文件面板 | 工作区树 | machine 级 runner files(按 metadata.path) | 待验(H) |
| 19 | 终端 | 内嵌 | machine 级 | 待验(H) |
| 20 | 新建会话 | 项目内新建 | DirectorySection 无条件渲染 + runner spawn ✓ | 待验(suggestions/recent paths 对 zcode) |

---

## 3. 设计方案(P1-P4,依赖序)

### P1 历史对齐(G-A + G-D)——最大缺口
**核心**:resume 快照(res.messages 全量)做 **parts 级转换回填**,不只 text。

1. **共享转换器** `nativeRecordToWire(record)`:text→{type:'message'}、reasoning→{type:'reasoning'}、tool→{type:'tool-call'}(callId + state.input/output 映射到 web ToolCard 契约——与直播 converter 同形)、compaction→边界消息、step-*/timeline→跳过;可见性过滤(synthetic/model-only/hidden)沿用 getRecentMessages 的判决
2. **回填窗口** [D1]:默认**最近 N=400 条可见消息**(分块发射,每块 ~50 条微延迟防 SSE 风暴);hub 侧 `load-older` 分页(RPC LoadOlderMessages {beforeMessageId} → session/messages afterMessageId 反向)——web 按钮 follow-up
3. 发射通道:user→sendUserMessage(localId `backfill-<messageId>` 幂等)、assistant→sendAgentMessage;**messageId 去重集**(P2 拉取环共用,防双发)
4. 存量会话(非 attach)同样受益:runner spawn 的 zcode 会话 resume 也走同一路径

### P2 跨面镜像(G-B)——拉取环
**核心**:push fan-out 对订阅-only 进程是死的 → **增量拉取**兜底。

1. attach/launcher 起 **pull loop**(3s 间隔,turn 期间加频 1.5s):
   - `session/messages {afterMessageId: <cursor>}` 拉新消息 → 共享转换器(P1)→ 去重集过滤 → 发射
   - `session/events {afterSeq: <cursor>}` 拉 checkpoint/title/resumed → 喂 boundaryIndex + 标题同步(顺带解决跨面标题/边界更新)
2. **双通道共存**:手机自己发的 turn → push fan-out(进程已参与)实时;桌面 turn → pull 环 1.5-3s 延迟镜像。messageId 去重集保证不双发
3. 游标持久化:cursor 存内存即可(重启后 backfill 重新对齐)
4. 备选 [D2]:**first-send activation**(attach 启动即发一个 control turn 激活 fan-out)——更实时但烧一轮 + 语义脏;或 hybrid。推荐 pull(稳、无副作用、覆盖 checkpoint/title 红利)

### P3 项目文件夹对齐(G-C)
**核心**:手机 folder 标签从 UUID 工作区名 → 真实项目名。

1. **git-root 探针**:launcher/runZcode 启动时,若 cwd 非 git 仓库 → 下探一层子目录找 git 根(draft-967de56a → hapi/)→ 命中则 `metadata.projectPath = <git root>`(仅展示字段,**不动 cwd**——turn 执行/文件面板语义不变)
2. web `getSessionProjectPath`:偏好序 projectPath ?? worktree.basePath ?? path;标签=getPathDisplayName → 手机 folder 显示 "hapi" ✓
3. [D3] 用户覆写:会话 rename 时可带项目名(低优先)
4. **attach 会话归属**:runner-resume 的 cwd 决策同步——attach 脚本可选 `--project <dir>`(默认 git 探针)

### P4 面板/统计尾项(G-E/F/G + H)
- **G-E effort 选项**:web 接 ListZcodeModels 响应的 thoughtLevel.options(HappyComposer effort 字段)——RPC 已回,只差消费
- **G-F subagents 结构化**:session/subagents 轮询(pull 环顺带)→ StatusPanel.subagents(现在只有文本行)
- **G-G usage 统计页**:UsageQuery enum + zcode adapter(usage/stats 已通 plumbing)
- **H 文件/终端验证**:attach 会话在手机上开文件面板/终端(machine 级,runner b7faefd1 在线)——活体走查
- **新建会话走查**:zcode 创建表单的 directory suggestions/recent paths 活体验证

---

## 4. 决策点

| # | 决策 | 选项 | 推荐 |
|---|---|---|---|
| D1 | 回填窗口 | 全量 2118+ / 窗口 N=400 + load-older | **窗口**(SSE/渲染有界;load-older 后补) |
| D2 | 镜像传输 | pull 环 / first-send activation / hybrid | **pull 环**(无副作用 + checkpoint/title 红利) |
| D3 | 项目标签来源 | git-root 下探 / 工作区名 / 用户覆写 | **git-root 探针 + 覆写位** |

---

## 5. 验收路径(手机逐项)

1. **P1**:打开 attach 会话 → 向上滚动看到完整历史(工具卡带 input/output、reasoning 折叠、plan 清单);messageId 去重不双发
2. **P2**:桌面窗口发一条消息(不经手机)→ 手机 1.5-3s 内出现;手机发消息 → 桌面窗口同步(store 共享天然)
3. **P3**:会话列表 folder 标签 = "hapi"(非 draft-uuid);copy-path 可用
4. **P4**:effort picker 显示 disabled/enabled;subagents 面板结构化;usage 统计页;zcode 会话文件/终端可开
5. 回归:CLI 测试全绿 + tsc 三包 0 + web build + hub 重启(金坑 #3)+ 手机硬刷新(SW precache)

---

## 6. 实现落点(文件级)

| 层 | 文件 | 改动 |
|---|---|---|
| CLI 转换 | `zcode/backfillConverter.ts`(新) | nativeRecordToWire + 可见性过滤 + 去重集 |
| CLI backend | `zcode/utils/zcodeBackend.ts` | backfill 窗口化 + pullMessages(afterMessageId)/pullEvents(afterSeq) + 游标 |
| CLI launcher | `zcode/zcodeRemoteLauncher.ts` | P1 发射改造 + P2 pull loop 启停(turn 期加频)+ P3 git 探针 projectPath |
| CLI 命令 | `zcode/runZcode.ts` | projectPath metadata + attach --project |
| hub | `web/routes/sessions.ts` + `sync/rpcGateway.ts`(+SyncEngine) | LoadOlderMessages RPC/路由(P1 尾)+ projectPath 透传(无) |
| web | `lib/sessionProjectLabel.ts` + `SessionList.tsx` | getSessionProjectPath 偏好 projectPath |
| web | `SessionChat.tsx` + `AssistantChat/modelOptions.ts` + HappyComposer | G-E effort options 消费 |
| 测试 | steer.test + backfillConverter.test + backend.test | 转换器/窗口/去重/pull/标签 |