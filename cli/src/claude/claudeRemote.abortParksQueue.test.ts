import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { EnhancedMode } from './loop'

// Drives the launcher's Abort and Switch against a scripted claudeRemote():
// each attempt is handed one prompt by the queue and then runs until the
// launcher aborts it, as a plain turn does.
const harness = vi.hoisted(() => ({
    /** The prompt each attempt was handed by the queue, in order. */
    turns: [] as string[]
}))

vi.mock('./claudeRemote', () => ({
    claudeRemote: async (opts: any) => {
        const initial = await opts.nextMessage()
        if (!initial) return
        harness.turns.push(initial.message)
        await new Promise<void>((resolve) => {
            opts.signal.addEventListener('abort', () => resolve(), { once: true })
        })
    }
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
    }
}))

vi.mock('./utils/sdkToLogConverter', () => ({
    SDKToLogConverter: class {
        currentContextWindow(): undefined { return undefined }
        updateSessionId(): void {}
        resetParentChain(): void {}
        convert(): null { return null }
        convertSidechainUserMessage(): null { return null }
        updateSelectedModel(): void {}
        generateInterruptedToolResult(): null { return null }
    }
}))

vi.mock('./utils/OutgoingMessageQueue', () => ({
    OutgoingMessageQueue: class {
        releaseToolCall(): void {}
        enqueue(): void {}
        async flush(): Promise<void> {}
        destroy(): void {}
    }
}))

import { claudeRemoteLauncher } from './claudeRemoteLauncher'
import { Session } from './session'

const DEFAULT_MODE: EnhancedMode = { permissionMode: 'default' }

function createClientStub() {
    const rpcHandlers = new Map<string, (payload?: unknown) => unknown>()
    let agentState: Record<string, unknown> = {}
    let metadata: Record<string, any> = {}
    return {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: (payload?: unknown) => unknown) => {
                rpcHandlers.set(method, handler)
            }
        },
        rpcHandlers,
        agentState: () => agentState,
        keepAlive: () => {},
        getMetadata: () => metadata,
        updateMetadata: (mutator: (current: any) => any) => { metadata = mutator(metadata) },
        updateAgentState: (mutator: (state: any) => any) => { agentState = mutator(agentState) },
        emitMessagesConsumed: vi.fn(),
        emitSteerIndeterminate: vi.fn(),
        setSteerDeliveryState: vi.fn(async (_ids: string[], _state: string) => true),
        sendClaudeSessionMessage: () => {},
        sendSessionEvent: () => {},
        sendAgentMessage: vi.fn(),
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: () => {}
    }
}

/** A launcher whose first attempt is running on 'first', as a turn the operator may stop. */
async function startLauncher() {
    const client = createClientStub()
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
    queue.push('Run the tests', DEFAULT_MODE, 'first')
    const launched = claudeRemoteLauncher(session as any)
    await vi.waitFor(() => expect(harness.turns).toEqual(['Run the tests']))
    const stop = async () => {
        client.rpcHandlers.get(RPC_METHODS.Switch)!()
        await launched
        session.stopKeepAlive()
    }
    return { client, queue, session, launched, stop }
}

describe('claude remote abort parks the queue', () => {
    afterEach(() => {
        harness.turns = []
    })

    it('stop parks the queue before aborting; switch/exit handoffs keep it', () => {
        const source = readFileSync(resolve(__dirname, 'claudeRemoteLauncher.ts'), 'utf8')
        const abort = source.slice(
            source.indexOf('private async abort('),
            source.indexOf('private async respawnBackoff(')
        )
        expect(abort).toContain('this.session.queue.reset({ preserveDispatchingReservations: true })')
        // Park BEFORE the controller abort: the reset must land while the
        // current attempt is still unwinding so the next attempt's
        // waitForMessagesAndGetAsString finds an empty queue.
        expect(abort.indexOf('this.session.queue.reset({ preserveDispatchingReservations: true })'))
            .toBeLessThan(abort.indexOf('this.abortController.abort()'))
        // Each handoff (switch to local / exit) opts out on its own: the local
        // launcher owns the same session queue afterwards. Exit is reached only
        // through the terminal, so it is read here rather than driven below.
        const switchHandler = source.slice(
            source.indexOf('private async handleSwitchRequest('),
            source.indexOf('private async handleExitFromUi(')
        )
        const exitHandler = source.slice(
            source.indexOf('private async handleExitFromUi('),
            source.indexOf('private async handleSwitchFromUi(')
        )
        for (const handoff of [switchHandler, exitHandler]) {
            expect(handoff).toContain('this.abort({ parkQueue: false })')
            expect(handoff).not.toContain('this.abort()')
        }
    })

    it('a stop parks the waiting rows: no attempt is handed them, and a cancel of one is answered as removed', async () => {
        const { client, queue, stop } = await startLauncher()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'second')
            queue.push('Then typecheck', DEFAULT_MODE, 'third')

            await client.rpcHandlers.get(RPC_METHODS.Abort)!()

            // Out of the queue, and the next attempt is handed none of them: they wait on the hub.
            expect(queue.pendingLocalIds()).toEqual([])
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(harness.turns).toEqual(['Run the tests'])
            // A cancel of a parked row is the CLI's to confirm — it is not here, and nothing here
            // delivers it — so the hub drops the row on the first cancel.
            expect(queue.cancelByLocalId('second')).toBe(true)
            // A row this CLI never had is not found, for the hub to hold as indeterminate.
            expect(queue.cancelByLocalId('never-here')).toBe(false)
        } finally {
            await stop()
        }
    })

    it('a switch hands the waiting rows to the local launcher as they were', async () => {
        const { client, queue, session, launched } = await startLauncher()
        queue.push('Also run lint', DEFAULT_MODE, 'second')

        client.rpcHandlers.get(RPC_METHODS.Switch)!()
        await expect(launched).resolves.toBe('switch')
        session.stopKeepAlive()

        expect(queue.pendingLocalIds()).toEqual(['second'])
        expect(queue.cancelByLocalId('second')).toBe(true)
    })
})
