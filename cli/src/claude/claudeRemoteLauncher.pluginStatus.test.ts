import { idleLiveText } from '@/test/idleLiveText'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { EnhancedMode } from './loop'

const harness = vi.hoisted(() => ({
    attempts: [] as Array<(opts: any) => Promise<void>>
}))

vi.mock('./claudeRemote', () => ({
    claudeRemote: async (opts: any) => { await harness.attempts.shift()?.(opts) }
}))

vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        setOnPermissionRequest(): void {}
        getResponses(): Map<string, unknown> { return new Map() }
        onMessage(): void {}
        handleToolCall = async () => ({ behavior: 'allow', updatedInput: {} })
        reset(): void {}
        isAborted(): boolean { return false }
        handleModeChange(): void {}
        denyPendingForSteer(): void {}
        hasPendingRequests = () => false
    }
}))

import { claudeRemoteLauncher } from './claudeRemoteLauncher'
import { Session } from './session'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
    vi.useRealTimers()
    harness.attempts = []
})

it('shows plugin status lines in the session state, not in the transcript', async () => {
    const rpcHandlers = new Map<string, (payload?: unknown) => unknown>()
    const transcript: unknown[] = []
    let agentState: Record<string, unknown> = {}
    const client = {
        liveText: idleLiveText(),
        rpcHandlerManager: {
            registerHandler: (method: string, handler: (payload?: unknown) => unknown) => { rpcHandlers.set(method, handler) }
        },
        keepAlive: () => {},
        getMetadata: () => ({}),
        updateMetadata: () => {},
        getAgentStateSnapshot: () => agentState,
        updateAgentState: (update: (state: any) => any) => { agentState = update(agentState) },
        emitMessagesConsumed: () => {},
        sendClaudeSessionMessage: (message: unknown) => { transcript.push(message) },
        sendAgentMessage: (message: unknown) => { transcript.push(message) },
        sendSessionEvent: () => {},
        notePendingHubPromptEcho: () => {},
        discardPendingHubPromptEcho: () => {},
        discardPendingHubPromptEchoText: () => {}
    }
    const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
    const session = new Session({
        api: {} as any,
        client: client as any,
        path: '/tmp/test',
        logPath: '/tmp/test.log',
        sessionId: null,
        claudeEnvVars: {},
        claudeArgs: [],
        mcpServers: {},
        messageQueue: queue,
        onModeChange: () => {},
        allowedTools: [],
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hook.json',
        permissionMode: 'default'
    })
    const status = (plugin: string, text: string | null) => ({ type: 'system', subtype: 'ui_status', plugin, text })
    const shown = async () => {
        await vi.advanceTimersByTimeAsync(1100)
        return agentState.claudePluginStatus
    }

    harness.attempts = [
        async (opts) => {
            // Claude Code sends the first line before `init`.
            opts.onMessage(status('ci', 'build 1'))
            opts.onMessage(status('removed', 'old'))
            expect(await shown()).toEqual({ ci: 'build 1', removed: 'old' })
        },
        async (opts) => {
            // The next process has not said anything yet.
            expect(await shown()).toEqual({ ci: 'build 1', removed: 'old' })
            opts.onMessage(status('ci', 'build 2'))
            expect(await shown()).toEqual({ ci: 'build 2' })
            void rpcHandlers.get(RPC_METHODS.Switch)?.()
        }
    ]
    await claudeRemoteLauncher(session)

    expect(harness.attempts).toHaveLength(0)
    expect(await shown()).toBeUndefined()
    expect(transcript).toEqual([])
})
