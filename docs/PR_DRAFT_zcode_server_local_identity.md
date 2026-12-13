# PR 草稿(未发送):services: honor options.projectStorageHostId in createServerHostServices

## 问题
`createServerHostServices`(`packages/services/src/node.ts`)的 options 已声明
`projectStorageHostId?: string`(注释:"可信 Server Core 注入，区分物理持库 Host 与历史
workspace canonical route"),但函数体无视该字段,无条件派生:

```ts
const projectStorageHostId = remoteHostIdFromWorkspaceIdentity(
  buildServerRemoteWorkspaceIdentity({ serverId: options.sourceServerId, workspacePath: "/" }),
);
```

后果:独立 Server(daemon/Source Server Core)对**与本机 Desktop 共享同一 tasks-index 的
本地 workspace** 一律按 remote host(`remote:server:<installationId>`)解析 task 归属 →
`project.host-mismatch.owner`(row 命中)或 `project.remote-project-required`(row 未命中,
identity 对齐后 project=null 联锁)→ 本地会话无法被 daemon resume/sendPrompt,桌面与
daemon 变成两个互不广播的引擎。

## 建议(3 行)
```ts
const projectStorageHostId = options.projectStorageHostId
  ?? remoteHostIdFromWorkspaceIdentity(
    buildServerRemoteWorkspaceIdentity({ serverId: options.sourceServerId, workspacePath: "/" }),
  );
```
调用方(如 `zcode-server-cli/src/server-core/core.ts`)可按部署形态显式注入 `local`
(本地桌面伴生 daemon)或保持派生(纯远端 Source Server)。现有调用不变,默认行为不变。

## 实测环境
ZCode 4.2.0 desktop + zcode-server daemon 同机共享 `~/.zcode/v2/tasks-index.sqlite`;
patch 后 daemon 以 local 身份 resume/sendPrompt 本地会话全部通过(含真实模型 turn)。
