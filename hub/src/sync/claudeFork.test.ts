import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function createEngine() {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    return { store, engine }
}

function agentText(text: string) {
    return {
        role: 'agent',
        content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text }] } } }
    }
}

describe('Claude fork-at-message hub integration', () => {
    it('surfaces the runner first-message rejection over the fork RPC without mutating the source', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession('claude-fork-first-message', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'claude',
                capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })
            store.messages.addMessage(session.id, { role: 'user', content: 'codename is ARLO-7' }, 'local-t1')
            store.messages.addMessage(session.id, agentText('OK, ARLO-7'))
            store.messages.markMessagesInvoked(session.id, ['local-t1'], Date.now())
            const rowsBefore = store.messages.getAllMessages(session.id).length

            // The runner's ForkConversation handler throws
            // 'Cannot fork before the first message' from resolveForkAtMessagePlan
            // (an exclusive boundary needs a previous turn to resume at); the RPC
            // layer turns the throw into an error result, which the hub must
            // surface verbatim instead of attempting a spawn.
            ;(engine as any).rpcGateway.forkConversation = async () => ({
                error: 'Cannot fork before the first message',
            })

            const result = await engine.forkConversation(session.id, 'default', 'local-t1')
            expect(result).toMatchObject({ type: 'error', message: 'Cannot fork before the first message' })

            // No child stub, no transcript change: the rejection is terminal.
            expect(store.messages.getAllMessages(session.id).length).toBe(rowsBefore)
        } finally {
            engine.stop()
        }
    })

    it('surfaces the missing-workspace diagnostic instead of an unconfirmed-cleanup error', async () => {
        // The live fork path creates a provisional child and spawns into it
        // before confirming startup. A confirmed childStarted:false rejection
        // (e.g. the missing-workspace approval gate) never started a process,
        // so cleanup must delete the provisional child without a stop RPC -
        // calling stopRunnerSession for a child the runner never tracked
        // would report 'unknown' and replace this diagnostic with a generic
        // "cleanup was not confirmed" error.
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession('claude-fork-missing-workspace', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'claude',
                capabilities: { conversationHistory: { forkCurrent: true } },
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })
            store.messages.addMessage(session.id, { role: 'user', content: 'codename is ARLO-7' }, 'local-t1')
            store.messages.markMessagesInvoked(session.id, ['local-t1'], Date.now())

            const workspaceGoneMessage = "The workspace for this session no longer exists: /tmp/project. Restore the original workspace at that exact path on the machine (e.g. the removed git worktree, with its files) - an empty directory there will satisfy this check but launch the agent with none of its original context."
            ;(engine as any).rpcGateway.forkConversation = async () => ({ nativeSessionId: 'native-child' })
            ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'error', message: workspaceGoneMessage, childStarted: false, workspaceMissing: true })
            ;(engine as any).rpcGateway.stopRunnerSession = async () => {
                throw new Error('stop RPC should not be called for a confirmed non-start')
            }

            const result = await engine.forkConversation(session.id, 'default')
            // A fork caller gets a fork-appropriate next action - there is no
            // child to resume after a failed fork, so "resume again" (the
            // resume caller's own instruction) would be wrong here.
            expect(result).toEqual({ type: 'error', message: `${workspaceGoneMessage} Restore the workspace, then retry the same fork.` })
        } finally {
            engine.stop()
        }
    })
})

describe('Claude --fork-session child binding', () => {
    // The fork RPC answers with the source id and forkSession; the child binds
    // its own id only after it starts, so the hub waits for a distinct id.
    async function forkWithChildBinding(childClaudeSessionId: string | undefined) {
        const { store, engine } = createEngine()
        const source = engine.getOrCreateSession('claude-fork-session-source', {
            path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'claude',
            claudeSessionId: 'claude-source',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
        }, null, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
        store.messages.addMessage(source.id, { role: 'user', content: 'hello' }, 'local-t1')
        store.messages.addMessage(source.id, agentText('hi'))
        store.messages.markMessagesInvoked(source.id, ['local-t1'], Date.now())

        const rpc = (engine as any).rpcGateway
        rpc.forkConversation = async () => ({ nativeSessionId: 'claude-source', forkSession: true })
        let claudeSessionIdAtSpawn: unknown
        rpc.spawnSession = async (...args: unknown[]) => {
            const childId = args[12] as string
            const child = store.sessions.getSession(childId)!
            claudeSessionIdAtSpawn = (child.metadata as Record<string, unknown>).claudeSessionId
            if (childClaudeSessionId !== undefined) {
                store.sessions.updateSessionMetadata(
                    childId,
                    { ...(child.metadata as Record<string, unknown>), claudeSessionId: childClaudeSessionId },
                    child.metadataVersion,
                    'default'
                )
            }
            return { type: 'success', sessionId: childId }
        }
        rpc.stopRunnerSession = async () => 'already_gone'
        // Keep the real wait but shorten its timeout.
        const wait = (engine as any).waitForDistinctNativeForkBound.bind(engine)
        ;(engine as any).waitForDistinctNativeForkBound = (childId: string, sourceId: string, metadataKey: string) =>
            wait(childId, sourceId, metadataKey, 300)

        try {
            const result = await engine.forkConversation(source.id, 'default')
            const child = result.type === 'success' ? engine.getSession(result.sessionId) : undefined
            return { result, claudeSessionIdAtSpawn, childClaudeSessionId: child?.metadata?.claudeSessionId }
        } finally {
            engine.stop()
        }
    }

    it('succeeds once the child binds a native id distinct from the source', async () => {
        const { result, claudeSessionIdAtSpawn, childClaudeSessionId } = await forkWithChildBinding('claude-forked')
        expect(result.type).toBe('success')
        expect(claudeSessionIdAtSpawn).toBeUndefined()
        expect(childClaudeSessionId).toBe('claude-forked')
    })

    it('fails with the timeout error while the child keeps the source id', async () => {
        const { result } = await forkWithChildBinding('claude-source')
        expect(result).toEqual({ type: 'error', message: 'Claude fork did not materialize before timeout' })
    })
})