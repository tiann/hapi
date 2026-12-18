import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { DshMode } from './types'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'

const FLASH = '["deepseek-official","deepseek-flash"]'
const PRO = '["deepseek-official","deepseek-v4-pro"]'

const harness = vi.hoisted(() => ({
    // Latest created backend (existing tests assert against it); `backends`
    // records every creation in order so respawn tests can tell the dead
    // backend from its replacement apart.
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    createCalls: [] as Array<{ opts?: { permissionMode?: string } }>,
    newSessionConfig: null as unknown,
    newSessionCalls: [] as unknown[],
    promptSessionIds: [] as string[],
    prompts: [] as unknown[][],
    // Per-attempt prompt failures (shifted off the front); a null slot parks
    // the queue without failing, letting tests stage N failures + success.
    promptErrorQueue: [] as Array<Error | null>,
    initializeErrorQueue: [] as Array<Error | null>,
    // When set, prompt() finishes by emitting turn_complete with this reason.
    promptStopReason: null as string | null,
    supportsResume: false,
    resumeCalls: [] as unknown[],
    resumeError: null as Error | null,
    // One-shot resume errors, consumed before the sticky resumeError.
    resumeErrorQueue: [] as Array<Error | null>,
    // Legacy session/load restore, advertised by some dsh builds.
    supportsLoad: false,
    loadCalls: [] as unknown[],
    // When set, newSession() rejects with this — lets tests kill the backend
    // inside every recovery/reconnect window.
    newSessionError: null as Error | null,
    // One-shot newSession errors, consumed before the sticky newSessionError.
    newSessionErrorQueue: [] as Array<Error | null>,
    // When set, resumeSession() parks on this promise — lets tests abort
    // inside the post-abort restart window.
    resumeBlocker: null as null | Promise<void>,
    // Captured 3rd constructor arg of AcpPermissionHandler: the live
    // permission-mode getter consulted by the ACP permission bridge on every
    // permission request.
    permissionGetMode: null as (() => string | undefined) | null,
    // Captured 4th constructor arg (options): onCancelIssued arms the dsh
    // implicit session-end detector on permission 'abort' decisions.
    permissionCancelIssued: null as (() => void) | null,
    // When set, prompt() parks on this promise — lets tests abort mid-turn.
    promptBlocker: null as null | Promise<void>,
    // When set, buildDshPromptContent parks on this promise — lets tests abort
    // inside the pre-prompt preparation window (image reads await).
    promptContentBlocker: null as null | Promise<void>,
    // When set, newSession() parks on this promise — lets tests abort inside
    // the respawn window, or query the catalog RPC while session/new is still
    // pending.
    newSessionBlocker: null as null | Promise<void>,
    // When set, disconnect() parks on this promise — lets tests query the
    // catalog RPC while a respawn is still tearing the dead backend down.
    disconnectBlocker: null as null | Promise<void>,
    modelOption: null as { id: string; category?: string; currentValue?: string } | null,
    thoughtLevelOption: null as { id: string; category?: string; currentValue?: string } | null,
    modelsMetadata: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null,
    setConfigOptionCalls: [] as Array<{ sessionId: string; configId: string; value: string }>,
    configOptionError: null as Error | null,
    cancelAll: vi.fn(async (_reason?: string) => {}),
    // Per-call set_config_option failures (shifted off the front); a null
    // slot succeeds — lets tests stage apply-then-fail sequences.
    setConfigOptionErrorQueue: [] as Array<Error | null>,
    // Mirrors the backend's advertised promptCapabilities.image gate.
    supportsImages: false,
    // Recorded by the buildDshPromptContent mock.
    promptContentInputs: [] as Array<{ text: string; images: unknown[] | undefined }>,
    // Agent messages the next prompt() emits before its text (a tool call and
    // its result); consumed by that prompt.
    promptUpdates: [] as unknown[]
}))

// Only the backend factory is replaced. The module's other exports stay real
// so the launch-argument resolution the launch fingerprint reads
// (`resolveDshAcpCommand`) behaves as in production.
vi.mock('./utils/dshBackend', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/dshBackend')>()
    return {
        ...actual,
        createDshBackend: vi.fn((_env?: unknown, opts?: { permissionMode?: string }) => {
        harness.createCalls.push({ opts })
        const backend = {
            initialize: vi.fn(async () => {
                if (harness.initializeErrorQueue.length > 0) {
                    const error = harness.initializeErrorQueue.shift()
                    if (error) throw error
                }
            }),
            newSession: vi.fn(async (config: unknown) => {
                harness.newSessionConfig = config
                harness.newSessionCalls.push(config)
                if (harness.newSessionBlocker) {
                    await harness.newSessionBlocker
                }
                const queuedError = harness.newSessionErrorQueue.shift()
                if (queuedError) throw queuedError
                if (harness.newSessionError) throw harness.newSessionError
                return `dsh-session-${harness.newSessionCalls.length}`
            }),
            prompt: vi.fn(async (sessionId: string, content: unknown[], onUpdate: (message: unknown) => void) => {
                harness.promptSessionIds.push(sessionId)
                harness.prompts.push(content)
                if (harness.promptBlocker) {
                    await harness.promptBlocker
                }
                if (harness.promptErrorQueue.length > 0) {
                    const error = harness.promptErrorQueue.shift()
                    if (error) throw error
                }
                for (const extra of harness.promptUpdates.splice(0)) onUpdate(extra)
                onUpdate({ type: 'text', text: 'answer' })
                if (harness.promptStopReason !== null) {
                    onUpdate({ type: 'turn_complete', stopReason: harness.promptStopReason })
                }
            }),
            cancelPrompt: vi.fn(async () => {}),
            supportsSessionClose: vi.fn(() => true),
            closeSessionForHandoff: vi.fn(async () => {}),
            supportsSessionResume: vi.fn(() => harness.supportsResume),
            supportsLoadSession: vi.fn(() => harness.supportsLoad),
            loadSession: vi.fn(async (config: unknown) => {
                harness.loadCalls.push(config)
                return (config as { sessionId: string }).sessionId
            }),
            suppressUpdatesDuring: vi.fn(async (operation: () => Promise<unknown>) => operation()),
            resumeSession: vi.fn(async (config: unknown) => {
                harness.resumeCalls.push(config)
                if (harness.resumeBlocker) {
                    await harness.resumeBlocker
                }
                const queuedError = harness.resumeErrorQueue.shift()
                if (queuedError) throw queuedError
                if (harness.resumeError) throw harness.resumeError
                return (config as { sessionId: string }).sessionId
            }),
            supportsImagePrompts: vi.fn(() => harness.supportsImages),
            getConfigOptionByCategory: vi.fn((_sessionId: string, category: string) =>
                category === 'thought_level' ? harness.thoughtLevelOption : harness.modelOption),
            getSessionModelsMetadata: vi.fn(() => harness.modelsMetadata),
            setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
                harness.setConfigOptionCalls.push({ sessionId, configId, value })
                if (harness.setConfigOptionErrorQueue.length > 0) {
                    const error = harness.setConfigOptionErrorQueue.shift()
                    if (error) throw error
                }
                if (harness.configOptionError) throw harness.configOptionError
                return {}
            }),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            disconnect: vi.fn(async () => {
                if (harness.disconnectBlocker) {
                    await harness.disconnectBlocker
                }
            })
        }
        harness.backends.push(backend)
        harness.backend = backend
        return backend
        })
    }
})

vi.mock('./utils/dshPromptContent', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/dshPromptContent')>()
    return {
        ...actual,
        buildDshPromptContent: vi.fn(async (
            _backend: unknown,
            text: string,
            images: unknown[] | undefined,
            _opts: unknown
        ) => {
            harness.promptContentInputs.push({ text, images })
            if (harness.promptContentBlocker) {
                await harness.promptContentBlocker
            }
            const prompt: Array<Record<string, unknown>> = [{ type: 'text', text }]
            if (images && images.length > 0 && harness.supportsImages) {
                for (const image of images) {
                    const attachment = image as { path: string; mimeType: string }
                    prompt.push({ type: 'image', data: `b64:${attachment.path}`, mimeType: attachment.mimeType })
                }
            }
            return prompt
        })
    }
})

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({
        server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        constructor(
            _session: unknown,
            _backend: unknown,
            getPermissionMode: () => string | undefined,
            options?: { onCancelIssued?: () => void }
        ) {
            harness.permissionGetMode = getPermissionMode
            harness.permissionCancelIssued = options?.onCancelIssued ?? null
        }
        async cancelAll(reason?: string): Promise<void> { await harness.cancelAll(reason) }
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'
import { DshRemoteLauncher } from './dshRemoteLauncher'

// The launcher fingerprints the DSH profile directory to tell whether the
// child must be replaced before a message. By default that is the real
// `~/.dsh/profiles/acp` (and the real `~/.dsh/cordis.patch.yml`); point both
// at an empty directory so a change on the machine running the tests cannot
// replace a child in an unrelated test.
const EMPTY_PROFILE_DIR = mkdtempSync(join(tmpdir(), 'hapi-dsh-profile-'))
const OUTER_DSH_PROFILE_DIR = process.env.HAPI_DSH_PROFILE_DIR
const OUTER_DSH_HOME = process.env.DSH_HOME
process.env.HAPI_DSH_PROFILE_DIR = EMPTY_PROFILE_DIR
process.env.DSH_HOME = EMPTY_PROFILE_DIR
afterEach(() => {
    process.env.HAPI_DSH_PROFILE_DIR = EMPTY_PROFILE_DIR
    process.env.DSH_HOME = EMPTY_PROFILE_DIR
})
afterAll(() => {
    restoreEnv('HAPI_DSH_PROFILE_DIR', OUTER_DSH_PROFILE_DIR)
    restoreEnv('DSH_HOME', OUTER_DSH_HOME)
    rmSync(EMPTY_PROFILE_DIR, { recursive: true, force: true })
})

function restoreEnv(name: 'HAPI_DSH_PROFILE_DIR' | 'DSH_HOME', value: string | undefined): void {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
}

/** The transport's own typed marker for dead-transport failures (process
 *  exit, closed transport, failed stdin write) — what a real dead-child
 *  session/prompt rejection carries. */
function deadTransportError(message = 'ACP process exited (code=1, signal=null)'): Error {
    const error = new Error(message)
    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
    return error
}

/** Whether `promise` settled within a short window (true) or is still parked
 * (false) — proves a catalog query parks through a blocked window instead of
 * answering a terminal error immediately. */
async function settlesQuickly(promise: Promise<unknown>): Promise<boolean> {
    return await Promise.race([
        promise.then(() => true, () => true),
        new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 25) })
    ])
}

function createQueue() {
    const queue = new MessageQueue2<DshMode>((mode) => JSON.stringify(mode))
    return queue
}

function createSession(queue = createQueue(), sessionId: string | null = null) {
    const session = {
        path: '/tmp/dsh-test',
        logPath: '/tmp/dsh-test/hapi.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            updateMetadata: vi.fn((fn: (metadata: unknown) => unknown) => fn({})),
            flushMetadata: vi.fn(async () => true)
        },
        queue,
        sessionId,
        // Mirrors AgentSessionBase.onSessionFound: re-pin the id and write
        // dshSessionId metadata through the client.
        onSessionFound: vi.fn((id: string) => {
            session.sessionId = id
            session.client.updateMetadata((metadata: unknown) => ({ ...(metadata as Record<string, unknown>), dshSessionId: id }))
        }),
        // Annotated wide so tests can override the method with any mode (or
        // undefined) — the launcher only reads it through the captured getter.
        getPermissionMode: (): string | undefined => 'default',
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return session
}

function createSessionWithBatches(batches: Array<[string, DshMode]>, sessionId: string | null = null, close = true) {
    const queue = createQueue()
    for (const [message, mode] of batches) {
        queue.push(message, mode)
    }
    if (close) queue.close()
    return createSession(queue, sessionId)
}

function createSessionWithMode(mode?: DshMode) {
    return createSessionWithBatches([['first', mode ?? {}]])
}

describe('DshRemoteLauncher', () => {
    afterEach(() => {
        harness.backend = null
        harness.backends = []
        harness.createCalls = []
        harness.newSessionConfig = null
        harness.newSessionCalls = []
        harness.promptSessionIds = []
        harness.prompts = []
        harness.promptErrorQueue = []
        harness.initializeErrorQueue = []
        harness.promptStopReason = null
        harness.supportsResume = false
        harness.resumeCalls = []
        harness.resumeError = null
        harness.resumeErrorQueue = []
        harness.supportsLoad = false
        harness.loadCalls = []
        harness.newSessionError = null
        harness.resumeBlocker = null
        harness.permissionGetMode = null
        harness.permissionCancelIssued = null
        harness.promptBlocker = null
        harness.promptContentBlocker = null
        harness.newSessionBlocker = null
        harness.disconnectBlocker = null
        harness.modelOption = null
        harness.modelsMetadata = null
        harness.thoughtLevelOption = null
        harness.setConfigOptionCalls = []
        harness.configOptionError = null
        harness.newSessionBlocker = null
        harness.cancelAll.mockReset().mockResolvedValue(undefined)
        harness.setConfigOptionErrorQueue = []
        harness.supportsImages = false
        harness.promptContentInputs = []
        harness.promptUpdates = []
    })

    /** Profile directories handed out by launchWithProfile, removed after each test. */
    const profileDirs: string[] = []
    afterEach(() => {
        for (const dir of profileDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    /** A launcher on an open queue and a stored session id, with its own
     * profile directory; waits until the main loop is parked waiting. */
    async function launchWithProfile() {
        harness.supportsResume = true
        const profileDir = mkdtempSync(join(tmpdir(), 'hapi-dsh-profile-change-'))
        profileDirs.push(profileDir)
        process.env.HAPI_DSH_PROFILE_DIR = profileDir
        const queue = createQueue()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.backend?.initialize).toHaveBeenCalled())
        await new Promise((resolve) => { setTimeout(resolve, 10) })
        return { profileDir, queue, session, launcher, done }
    }

    function sessionEventMessages(session: { sendSessionEvent: ReturnType<typeof vi.fn> }): string[] {
        return session.sendSessionEvent.mock.calls
            .map((call) => String((call[0] as { message?: string } | undefined)?.message ?? ''))
            .filter((message) => message !== '')
    }

    const RELOADING = 'DSH profile changed; reloading the session…'

    /** A completed plugin_manager change as the ACP message stream carries it. */
    function pluginChangeMessages(id: string, application: string): unknown[] {
        return [
            {
                type: 'tool_call',
                id,
                name: 'plugin_manager',
                input: { action: 'install_bundle', bundle: 'demo' },
                status: 'in_progress'
            },
            {
                type: 'tool_result',
                id,
                output: JSON.stringify({ application, changed: true }),
                status: 'completed'
            }
        ]
    }

    /** Deliver a plugin_manager change to the launcher the way
     * handleAgentMessage does when no turn is there to carry it. */
    function pluginChange(launcher: DshRemoteLauncher, application: string): void {
        const gate = (launcher as unknown as {
            reloadGate: { observeAgentMessage: (message: unknown) => void } | null
        }).reloadGate
        if (!gate) throw new Error('reload gate is not wired')
        for (const message of pluginChangeMessages('call-plugin', application)) gate.observeAgentMessage(message)
    }

    /** Stage a profile change, send a message, and park the replacement
     * child's session/resume so the reload in progress can be observed.
     * Returns what lets the replacement finish. */
    async function reloadInProgress(profileDir: string, queue: ReturnType<typeof createQueue>) {
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        let releaseResume!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
        queue.push('held while reloading', {})
        await vi.waitFor(() => expect(harness.backends).toHaveLength(2))
        await vi.waitFor(() => expect(harness.backends[1].resumeSession).toHaveBeenCalled())
        expect(harness.prompts).toEqual([]) // nothing ran on the old child
        return () => { releaseResume() }
    }

    it('replaces the child before the message when the profile changed since it was started', async () => {
        // dsh --profile acp has live reload disabled: an edited profile only
        // reaches a session through a new process. The launcher replaces the
        // child right before the next message — and only then.
        const { profileDir, queue, session, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)
        // The session reads as busy for as long as the reload takes.
        expect(session.onThinkingChange).toHaveBeenLastCalledWith(true)
        release()

        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.resumeBlocker = null
        queue.push('and the next one', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
        queue.close()
        await done

        // The message after the reloaded one finds the child up to date.
        expect(harness.backends).toHaveLength(2)
        const old = harness.backends[0]!
        const replacement = harness.backends[1]!
        // The candidate proves itself before the old session is touched:
        // initialize → close (flush + lease release) → resume the SAME id.
        expect(old.closeSessionForHandoff).toHaveBeenCalledWith('dsh-stored-1')
        expect(replacement.initialize.mock.invocationCallOrder[0]).toBeLessThan(old.closeSessionForHandoff.mock.invocationCallOrder[0]!)
        expect(old.closeSessionForHandoff.mock.invocationCallOrder[0]).toBeLessThan(replacement.resumeSession.mock.invocationCallOrder[0]!)
        expect(old.disconnect).toHaveBeenCalled()
        expect(replacement.prompt).toHaveBeenCalledTimes(2)
        expect(harness.promptSessionIds).toEqual(['dsh-stored-1', 'dsh-stored-1'])
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'held while reloading' }],
            [{ type: 'text', text: 'and the next one' }]
        ])
        const events = sessionEventMessages(session)
        expect(events.filter((message) => message === RELOADING)).toHaveLength(1)
        // A planned replacement is not a lost connection.
        expect(events).not.toContain('DSH connection lost; reconnecting…')
        expect(events).not.toContain('DSH plugins changed; reloading the session…')
    })

    it('does not replace the child while the profile is unchanged', async () => {
        const { queue, session, done } = await launchWithProfile()
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'hello' }]])
        expect(sessionEventMessages(session)).not.toContain(RELOADING)
    })

    it('does not replace the child on its own after a profile change', async () => {
        // Only a message brings the change in. (The polling watcher this
        // replaced reloaded an idle session about three seconds after the
        // edit.)
        const { profileDir, queue, done } = await launchWithProfile()
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        await new Promise((resolve) => { setTimeout(resolve, 3600) })
        expect(harness.backends).toHaveLength(1)

        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done
        expect(harness.backends).toHaveLength(2)
    }, 10_000)

    it('replaces the child before the next message when dsh says a plugin change needs a restart', async () => {
        // plugin_manager answers "restart-required" for a change the running
        // process cannot take over, and tells the model to restart DSH. The
        // launcher does it for the user, before the next message.
        const { queue, launcher, session, done } = await launchWithProfile()

        pluginChange(launcher, 'restart-required')
        queue.push('use the new plugin', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].prompt).not.toHaveBeenCalled()
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
        expect(sessionEventMessages(session)).toContain(RELOADING)
    })

    it('sees the restart-required answer in the agent stream itself', async () => {
        // The wiring the test above shortcuts: a plugin_manager result that
        // arrives while a turn runs is what makes the next message reload.
        const { queue, session, done } = await launchWithProfile()
        harness.promptUpdates = pluginChangeMessages('call-stream', 'restart-required')
        queue.push('install something', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(harness.backends).toHaveLength(1) // never mid-turn

        queue.push('then use it', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
        expect(harness.backends[1].prompt.mock.calls[0][1]).toEqual([{ type: 'text', text: 'then use it' }])
        expect(sessionEventMessages(session)).toContain(RELOADING)
    })

    it('does not replace the child for a change dsh reports as applied, failed, cancelled or overridden', async () => {
        const { queue, launcher, done } = await launchWithProfile()
        for (const application of ['applied', 'failed', 'cancelled', 'overridden']) {
            pluginChange(launcher, application)
        }
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(1)
    })

    it('reloads once for a message, however many files changed', async () => {
        const { profileDir, queue, done } = await launchWithProfile()

        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        writeFileSync(join(profileDir, 'package.json'), '{"name":"profile"}')
        writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        queue.close()
        await done

        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[1].prompt).toHaveBeenCalledTimes(1)
    })

    it('keeps the old child when the candidate fails to initialize', async () => {
        // First establishment is fine; the update candidate's initialize
        // fails. The old session was never closed, so it keeps serving the
        // message — a failed update must not cost the live child.
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: busy')]
        const { profileDir, queue, session, done } = await launchWithProfile()

        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        queue.push('hello', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].closeSessionForHandoff).not.toHaveBeenCalled()
        expect(harness.backends[0].disconnect).not.toHaveBeenCalled()
        expect(harness.backends[0].prompt).toHaveBeenCalledTimes(1)
        expect(harness.backends[1].disconnect).toHaveBeenCalledTimes(1)
        const events = sessionEventMessages(session)
        expect(events).toContain('DSH reload after a profile change failed: Failed to spawn dsh: busy. Continuing on the previous DSH process.')
        expect(events).not.toContain('DSH connection lost; reconnecting…')
        // The failed generation goes into cooldown: the next message keeps
        // serving on the old child instead of paying for the same broken
        // update again.
        queue.push('next message on the same bad generation', {})
        await vi.waitFor(() => expect(harness.backends[0].prompt).toHaveBeenCalledTimes(2))
        expect(harness.backends).toHaveLength(2)
        // A different generation (the update was repaired) is tried at once.
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: repaired-plugin\n')
        queue.push('new generation bypasses cooldown', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(3))
        expect(harness.backends).toHaveLength(3)
        queue.close()
        await done
    })

    it('backs off when the old child cannot close, without interrupting its turns', async () => {
        const { profileDir, queue, session, done } = await launchWithProfile()
        const old = harness.backends[0]
        old.supportsSessionClose.mockReturnValue(false)
        try {
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: update\n')
            queue.push('first turn after the edit', {})
            await vi.waitFor(() => expect(old.prompt).toHaveBeenCalledTimes(1))
            queue.push('second turn on the same generation', {})
            await vi.waitFor(() => expect(old.prompt).toHaveBeenCalledTimes(2))

            expect(old.supportsSessionClose).toHaveBeenCalledTimes(1)
            expect(sessionEventMessages(session).filter(message => message.includes('cannot safely close'))).toHaveLength(1)
            expect(old.closeSessionForHandoff).not.toHaveBeenCalled()
            expect(old.disconnect).not.toHaveBeenCalled()
            expect(harness.backends).toHaveLength(1)
        } finally {
            queue.close()
            await done
        }
    })

    it('does not restore on this or a later generation when the old child exit is unconfirmed', async () => {
        const { profileDir, queue, session, done } = await launchWithProfile()
        const old = harness.backends[0]
        old.closeSessionForHandoff.mockRejectedValue(new Error('close timed out'))
        old.disconnect.mockRejectedValue(new Error('ACP agent exit was not confirmed'))
        try {
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: update\n')
            queue.push('held during the unsafe handoff', {})
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }))
            expect(old.disconnect).toHaveBeenCalledExactlyOnceWith({ waitForTransport: true, requireAgentExit: true })
            expect(harness.backends).toHaveLength(2) // old child and preflight only
            expect(harness.backends[1].disconnect).toHaveBeenCalledOnce()
            expect(sessionEventMessages(session)).not.toContain('DSH connection lost; reconnecting…')

            // A repair bypasses fingerprint cooldown, not strict retirement.
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: another-update\n')
            queue.push('must not bypass the failed retirement', {})
            await vi.waitFor(() => expect(sessionEventMessages(session)).toContain('DSH reconnect failed: ACP agent exit was not confirmed'))
            expect(old.disconnect).toHaveBeenNthCalledWith(2, { waitForTransport: true, requireAgentExit: true })
            expect(harness.backends).toHaveLength(2)
            expect(harness.resumeCalls).toHaveLength(1) // original attach only
            expect(harness.loadCalls).toHaveLength(0)
            expect(harness.newSessionCalls).toHaveLength(0)
            expect(harness.prompts).toHaveLength(0)
            expect(session.sessionId).toBe('dsh-stored-1')
        } finally {
            queue.close()
            await done
        }
    })

    it('uses a bounded single legacy load under replay suppression during handoff', async () => {
        const { profileDir, queue, done } = await launchWithProfile()
        harness.supportsResume = false
        harness.supportsLoad = true
        try {
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: update\n')
            queue.push('continue on the load-only version', {})
            await vi.waitFor(() => expect(harness.promptSessionIds).toEqual(['dsh-stored-1']))
            const [old, replacement] = harness.backends
            expect(replacement.resumeSession).not.toHaveBeenCalled()
            expect(replacement.loadSession).toHaveBeenCalledExactlyOnceWith({
                sessionId: 'dsh-stored-1', cwd: '/tmp/dsh-test', mcpServers: []
            }, { timeoutMs: 120_000, retry: false })
            expect(old.closeSessionForHandoff.mock.invocationCallOrder[0]).toBeLessThan(replacement.loadSession.mock.invocationCallOrder[0]!)
            expect(replacement.suppressUpdatesDuring.mock.invocationCallOrder[0]).toBeLessThan(replacement.loadSession.mock.invocationCallOrder[0]!)
            expect(harness.newSessionCalls).toHaveLength(0)
        } finally {
            queue.close()
            await done
        }
    })

    it('keeps the same session ID without rebuilding twice in one batch after a failed migration', async () => {
        // A new DSH that cannot read the old session log is a continuity
        // failure of this HAPI row: report it and keep retrying the SAME id —
        // never answer it with a blank conversation.
        const { profileDir, queue, session, done } = await launchWithProfile()
        try {
            harness.resumeError = new Error('Unsupported session log version')
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
            queue.push('must not run without previous context', {})
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }))
            expect(sessionEventMessages(session)).toContain('DSH reload after a profile change failed: Unsupported session log version. Kept the DSH session ID; a later message can retry that same session.')
            expect(sessionEventMessages(session)).not.toContain('DSH connection lost; reconnecting…')
            expect(harness.newSessionCalls).toHaveLength(0)
            expect(harness.prompts).toEqual([])
            expect(harness.backends).toHaveLength(2)
            expect(harness.resumeCalls).toHaveLength(2) // initial attach and one restore

            queue.push('do not rebuild during cooldown', {})
            await vi.waitFor(() => expect(sessionEventMessages(session)).toContain('DSH reconnect failed: The updated DSH is cooling down after a failed restore; try again shortly'))
            expect(harness.backends).toHaveLength(2)
            expect(harness.resumeCalls).toHaveLength(2)

            harness.resumeError = null
            writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: repaired-plugin\n')
            queue.push('run after repair', {})
            await vi.waitFor(() => expect(harness.promptSessionIds).toEqual(['dsh-stored-1']))
            expect(harness.resumeCalls).toEqual(Array(3).fill(expect.objectContaining({ sessionId: 'dsh-stored-1' })))
            expect(harness.newSessionCalls).toHaveLength(0)
            expect(harness.backends).toHaveLength(3)
        } finally {
            queue.close()
            await done
        }
    })

    it('does not run a message that was held through a reload when a stop lands', async () => {
        // Stopped means stopped: the message never started, so it does not
        // run after the stop. The hub still holds the user's row and offers
        // it again; putting this copy back would race that resend.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)

        await (launcher as unknown as { handleAbort: () => Promise<void> }).handleAbort()
        release()
        await new Promise((resolve) => { setTimeout(resolve, 250) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })

    it('drops a message held during the reload when the session is told to leave', async () => {
        // exit / switch-to-local are terminal: they tear the queue down, so
        // a batch the loop already holds is dropped.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        const release = await reloadInProgress(profileDir, queue)

        await (launcher as unknown as { handleAbort: (leavingRemote: boolean) => Promise<void> }).handleAbort(true)
        release()
        await new Promise((resolve) => { setTimeout(resolve, 250) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })

    it('drops it when the session is killed while the reload is still tearing the old child down', async () => {
        // For that moment the launcher holds no backend, and kill() used to
        // be a no-op then: the message ran on a session that was closing.
        const { profileDir, queue, launcher, done } = await launchWithProfile()
        writeFileSync(join(profileDir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        let releaseDisconnect!: () => void
        harness.disconnectBlocker = new Promise<void>((resolve) => { releaseDisconnect = resolve })
        queue.push('held while reloading', {})
        await vi.waitFor(() => expect(harness.backends[0].disconnect).toHaveBeenCalled())
        expect(harness.prompts).toEqual([])

        await launcher.kill()
        releaseDisconnect()
        await new Promise((resolve) => { setTimeout(resolve, 400) })
        queue.close()
        await done

        expect(harness.prompts).toEqual([])
    })


    it.each(['continue', 'exit'] as const)('keeps queued model selection across Stop teardown before %s', async action => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithBatches([['first', {}]], null, false)
        const launcher = new DshRemoteLauncher(session as never)
        let finishPrompt!: () => void
        let releaseTeardown!: () => void
        const promptGate = new Promise<void>(resolve => { finishPrompt = resolve })
        const teardownGate = new Promise<void>(resolve => { releaseTeardown = resolve })
        const done = launcher.launch()
        let aborted: Promise<unknown> | undefined
        let exited: Promise<unknown> | undefined
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            harness.backend!.prompt.mockImplementationOnce(async (_id, content) => {
                harness.prompts.push(content)
                await promptGate
            })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            session.queue.push('after-stop', { model: PRO }, 'pending-original')
            session.queue.close()
            harness.backend!.cancelPrompt.mockImplementation(async () => { finishPrompt() })
            harness.cancelAll.mockImplementation(async reason => {
                if (reason === 'User aborted') await teardownGate
            })
            const handler = (method: string) => {
                const call = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === method)
                expect(call).toBeTruthy()
                return call![1] as () => Promise<unknown>
            }
            aborted = handler(RPC_METHODS.Abort)()
            await vi.waitFor(() => expect(harness.cancelAll).toHaveBeenCalledWith('User aborted'))
            expect(session.queue.pendingLocalIds()).toEqual(['pending-original'])
            expect(harness.prompts).toHaveLength(1)
            expect(harness.setConfigOptionCalls).toEqual([])
            if (action === 'exit') exited = handler(RPC_METHODS.Switch)()
            releaseTeardown()
            await aborted
            if (exited) await exited
            await done
            expect(session.queue.size()).toBe(0)
            if (action === 'continue') {
                expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'after-stop' }]])
                expect(harness.setConfigOptionCalls.map(c => c.value)).toEqual([PRO])
            } else {
                expect(harness.prompts).toHaveLength(1)
            expect(harness.setConfigOptionCalls).toEqual([])
            }
        } finally {
            session.queue.close()
            finishPrompt?.()
            releaseTeardown?.()
            await Promise.allSettled([done, aborted, exited])
        }
    })

    it('keeps the loop running with its queued input when the native Stop teardown is rejected', async () => {
        const session = createSessionWithBatches([['first', {}]], null, false)
        const launcher = new DshRemoteLauncher(session as never)
        // A loop left on the aborted dequeue signal never yields; trip the spin.
        const realWait = session.queue.waitForMessagesAndGetAsString.bind(session.queue)
        let abortedWaits = 0
        vi.spyOn(session.queue, 'waitForMessagesAndGetAsString').mockImplementation(async (signal?: AbortSignal) => {
            if (signal?.aborted && ++abortedWaits > 200) throw new Error('dequeue loop is spinning on an aborted signal')
            return realWait(signal)
        })
        let finishPrompt!: () => void
        const promptGate = new Promise<void>(resolve => { finishPrompt = resolve })
        const done = launcher.launch()
        let aborted: Promise<unknown> | undefined
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            harness.backend!.prompt.mockImplementationOnce(async (_id, content) => {
                harness.prompts.push(content)
                await promptGate
            })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            session.queue.push('after-stop', {}, 'pending-original')
            harness.backend!.cancelPrompt.mockImplementation(async () => { finishPrompt() })
            harness.cancelAll.mockImplementation(async reason => {
                if (reason === 'User aborted') throw new Error('cancelAll boom')
            })
            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<unknown>
            aborted = abort()
            await expect(aborted).rejects.toThrow('cancelAll boom')
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(harness.prompts[1]).toEqual([{ type: 'text', text: 'after-stop' }])
            expect(abortedWaits).toBeLessThan(5)
        } finally {
            session.queue.close()
            finishPrompt?.()
            await Promise.allSettled([done, aborted])
        }
    })

    it('requeues the hub-ACKed batch when a plain Stop lands while the prompt content is prepared', async () => {
        const session = createSessionWithBatches([['first', {}]], null, false)
        const launcher = new DshRemoteLauncher(session as never)
        // Park the batch inside the pre-prompt preparation (image reads await
        // here in production) before the loop can reach it.
        let releaseContent!: () => void
        harness.promptContentBlocker = new Promise<void>(resolve => { releaseContent = resolve })
        const done = launcher.launch()
        let aborted: Promise<unknown> | undefined
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            await vi.waitFor(() => expect(harness.promptContentInputs).toHaveLength(1))
            expect(harness.prompts).toHaveLength(0)
            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls.find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<unknown>
            aborted = abort()
            // The failed mid-prompt respawn nulled the permission handler, so
            // the Stop's observable tail is the 'Session aborted' event (the
            // generation bump + controller swap happened synchronously before
            // it).
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
                { type: 'message', message: 'Session aborted' }))
            // The batch was already dequeued (and hub-ACKed via the queue's
            // consumed wiring); a plain Stop preserves it.
            releaseContent()
            // RED would leave prompts empty: the batch was dropped.
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'first' }])
            session.queue.close()
            await done
        } finally {
            session.queue.close()
            releaseContent?.()
            await Promise.allSettled([done, aborted])
        }
    })

    it('still tears the pending queue down when the kill cancel rejects', async () => {
        const session = createSessionWithBatches([['first', {}]], null, false)
        const launcher = new DshRemoteLauncher(session as never)
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            harness.backend!.prompt.mockImplementationOnce(async (_id, content) => {
                harness.prompts.push(content)
                await gate
            })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            session.queue.push('must-not-run', {}, 'terminal-pending')
            harness.backend!.cancelPrompt.mockImplementationOnce(async () => { throw new Error('cancel boom') })
            await expect(launcher.kill()).rejects.toThrow('cancel boom')
            // A rejected cancel must not skip the kill teardown's queue reset.
            expect(session.queue.pendingLocalIds()).toEqual([])
            session.queue.close()
            await done
        } finally {
            session.queue.close()
            release()
            await done
        }
    })

    it('does not dispatch queued input when process cleanup kills the launcher', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithBatches([['first', {}]], null, false)
        const launcher = new DshRemoteLauncher(session as never)
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            harness.backend!.prompt.mockImplementationOnce(async (_id, content) => {
                harness.prompts.push(content)
                await gate
            })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            session.queue.push('must-not-run', { model: PRO }, 'terminal-pending')
            session.queue.close()
            harness.backend!.cancelPrompt.mockImplementation(async () => { release() })
            await launcher.kill()
            await new Promise<void>(resolve => { setImmediate(resolve) })
            expect(harness.prompts).toHaveLength(1)
            expect(harness.setConfigOptionCalls).toEqual([])
            expect(session.queue.pendingLocalIds()).toEqual([])
            session.queue.close()
            await done
        } finally {
            session.queue.close()
            release()
            await done
        }
    })

    it('does not consume input arriving while idle process cleanup is pending', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithBatches([], null, false)
        const waitForBatch = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const launcher = new DshRemoteLauncher(session as never)
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        const done = launcher.launch()
        let killed: Promise<void> | undefined
        try {
            await vi.waitFor(() => expect(waitForBatch).toHaveBeenCalledTimes(1))
            harness.backend!.cancelPrompt.mockImplementation(async () => { await gate })
            killed = launcher.kill()
            await vi.waitFor(() => expect(harness.backend!.cancelPrompt).toHaveBeenCalledTimes(1))
            session.queue.push('must-not-run', { model: PRO }, 'arrived-during-exit')
            await new Promise<void>(resolve => { setImmediate(resolve) })
            expect(harness.prompts).toEqual([])
            expect(harness.setConfigOptionCalls).toEqual([])
            expect(session.queue.pendingLocalIds()).toEqual(['arrived-during-exit'])
            release()
            await killed
            expect(session.queue.pendingLocalIds()).toEqual([])
        } finally {
            release()
            session.queue.close()
            await Promise.allSettled([done, killed])
        }
    })

    it('creates a fresh ACP session and forwards text prompts', async () => {
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.backend?.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/dsh-test',
            mcpServers: []
        })
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backend?.disconnect).toHaveBeenCalled()
    })

    it('wires the session permission mode into the ACP permission bridge', async () => {
        // The bridge must consult the live session mode on every permission
        // request — without this wiring, yolo cannot auto-approve and every
        // request escalates to a permission card.
        const session = createSessionWithMode()
        session.getPermissionMode = () => 'yolo'
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.permissionGetMode).not.toBeNull()
        expect(harness.permissionGetMode?.()).toBe('yolo')
    })

    it('reads the permission mode through the session on each request, not a launch-time copy', async () => {
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()
        session.getPermissionMode = () => 'yolo'

        expect(harness.permissionGetMode?.()).toBe('yolo')
    })

    it('reports an unset permission mode to the bridge (card escalation)', async () => {
        const session = createSessionWithMode()
        session.getPermissionMode = () => undefined
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.permissionGetMode?.()).toBeUndefined()
    })

    it('resumes the stored ACP session instead of creating a fresh one', async () => {
        harness.supportsResume = true
        const queue = createQueue()
        queue.push('hello again', {})
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: []
        }])
        expect(harness.newSessionCalls).toHaveLength(0)
        expect(harness.promptSessionIds).toEqual(['dsh-stored-1'])
        // Resumed id unchanged → still re-pinned: the write is an idempotent
        // metadata merge that self-heals rows whose earlier pin was lost.
        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-stored-1')
        expect(session.client.flushMetadata).toHaveBeenCalled()
    })

    it('persists the native id when an explicit resume opens a fresh HAPI row', async () => {
        // `hapi dsh --resume <id>` without --existing-session-id starts from a
        // new row whose metadata has no dshSessionId; the launcher must pin
        // the id even though the resume returns exactly the requested one.
        harness.supportsResume = true
        const queue = createQueue()
        queue.push('continue', {})
        queue.close()
        const session = createSession(queue, 'dsh-explicit-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.resumeCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-explicit-1'])
        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-explicit-1')
        expect(session.client.flushMetadata).toHaveBeenCalled()
    })

    it('surfaces a failed restore instead of silently starting a fresh conversation', async () => {
        // A pinned session that no longer restores is a continuity failure:
        // report it and keep the id so recovery retries the same
        // conversation — never a blank one.
        harness.supportsResume = true
        harness.resumeError = new Error('session not found on disk')
        const queue = createQueue()
        queue.push('hello', {})
        queue.close()
        const session = createSession(queue, 'dsh-stale-1')
        const launcher = new DshRemoteLauncher(session as never)

        await expect(launcher.launch()).rejects.toThrow('session not found on disk')

        expect(harness.resumeCalls).toHaveLength(1)
        expect(harness.newSessionCalls).toHaveLength(0)
        // The pinned id is kept: recovery retries the same conversation.
        expect(session.sessionId).toBe('dsh-stale-1')
    })

    it('surfaces a restore need when the server advertises neither resume nor load', async () => {
        harness.supportsResume = false
        const session = createSessionWithBatches([['first', {}]], 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never)

        await expect(launcher.launch()).rejects.toThrow('This DSH cannot restore the session id of this conversation')

        expect(harness.resumeCalls).toEqual([])
        expect(harness.loadCalls).toEqual([])
        expect(harness.newSessionCalls).toHaveLength(0)
    })

    it('pins dshSessionId metadata for a fresh session before the main loop', async () => {
        const queue = createQueue()
        queue.push('first', {})
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(session.onSessionFound).toHaveBeenCalledWith('dsh-session-1')
        expect(session.client.updateMetadata).toHaveBeenCalledWith(expect.any(Function))
        expect(session.client.flushMetadata).toHaveBeenCalled()
        expect(session.sessionId).toBe('dsh-session-1')
    })

    it('flushes the re-pinned native id after an acpSessionEnded restart', async () => {
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise<void>((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue, 'dsh-session-1')
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            const killPromise = launcher.kill()
            releaseFirstPrompt()
            await killPromise

            // A closed ACP session is detected on the next prompt; the batch
            // after that enters the acpSessionEnded restart branch.
            harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
            queue.push('second', {})
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            queue.push('third', {})
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledTimes(2))

            expect(session.client.flushMetadata).toHaveBeenCalledTimes(2)
            queue.close()
            await done
        } finally {
            releaseFirstPrompt?.()
            queue.close()
            await Promise.allSettled([done])
        }
    })

    it('does not restart the session after a standard session/cancel abort', async () => {
        // The official dsh server keeps the session alive across
        // session/cancel (verified against 0.2.2-rc.1): the next message must
        // run on the SAME session — no resume, no session/new.
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        expect(harness.backend?.cancelPrompt).toHaveBeenCalledWith('dsh-session-1')
        releaseFirstPrompt()
        await killPromise

        queue.push('second', {})
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.resumeCalls).toEqual([])
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
    })

    it('treats a terminal session-gone prompt rejection after a cancel as an implicit session end', async () => {
        // Custom dsh wrappers may CLOSE the ACP session on session/cancel
        // without exiting the process — invisible on the standard-cancel path
        // (no close event exists there). The next prompt's terminal
        // unknown/expired-session rejection is the only observable signal:
        // it must mark the session ended so the following message re-enters
        // the restart branch instead of failing on the dead session forever.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Standard cancel (notification, no session-close event); the
        // wrapper closes the session behind it while the cancelled prompt
        // itself still resolves normally.
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // The next prompt lands on the closed session and is rejected.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        queue.push('third', {})
        queue.close()
        await done

        // 'second' failed with the implicit-end surfaced...
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed (session closed by the earlier cancel; restarting it for the next message): Session not found: dsh-session-1'
        })
        // ...and 'third' re-entered the restart branch: the stored id is
        // resumed and the turn runs on it.
        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-session-1',
            cwd: '/tmp/dsh-test',
            mcpServers: []
        }])
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('keeps the ordinary failure surface when a session-gone rejection arrives without a prior cancel', async () => {
        // Without an armed cancel the same rejection is NOT an implicit
        // session end: attributing it to a cancel that never happened would
        // restart healthy sessions. Ordinary surface-and-continue only.
        harness.supportsResume = true
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        // Distinct modes keep the two messages as separate queue batches (an
        // empty image list is inert here — it only changes the mode hash).
        const session = createSessionWithBatches([
            ['first', {}],
            ['second', { imageAttachments: [] }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed: Session not found: dsh-session-1'
        })
        expect(harness.resumeCalls).toEqual([])
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1'])
    })

    it('arms the implicit-end detector when a permission abort cancels through the backend directly', async () => {
        // A permission denied with decision 'abort' cancels through
        // AcpPermissionHandler → backend.cancelPrompt, bypassing handleAbort.
        // The handler's onCancelIssued hook must arm the implicit-end
        // detector so a session-gone rejection after THAT cancel is
        // attributable and the session restarts for the next message.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // The permission handler's abort path: the hook fires around the
        // direct backend cancellation.
        harness.permissionCancelIssued?.()
        releaseFirstPrompt()

        // The next prompt lands on the (wrapper-)closed session and fails.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        queue.push('third', {})
        queue.close()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed (session closed by the earlier cancel; restarting it for the next message): Session not found: dsh-session-1'
        })
        // 'third' restarted the stored id.
        expect(harness.resumeCalls).toEqual([{
            sessionId: 'dsh-session-1',
            cwd: '/tmp/dsh-test',
            mcpServers: []
        }])
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
    })

    it('re-applies the model and effort preferences when the aborted session is resumed', async () => {
        // The post-abort recovery resumes the closed session; the live model
        // and reasoning-effort preferences must be re-asserted there (what
        // the session persisted may differ) so the next batch does not
        // silently run on the default while the hub picker still shows the
        // user's choice.
        harness.supportsResume = true
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        // Turn 1 carries both preferences: the model switch and the effort
        // switch below record them as the session's live preferences.
        queue.push('first', { model: PRO, modelReasoningEffort: 'high' })
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        // Standard cancel; the wrapper closes the session behind it.
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' lands on the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // 'third' resumes the SAME session id; the persisted config there is
        // rewound (a modelOption currentValue of FLASH, not PRO) so the
        // re-assert path is what carries the preference over.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
        // Turn 1's two switches, then the resume re-assert of both — on the
        // SAME session id.
        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, 'high', PRO, 'high'])
        expect(harness.setConfigOptionCalls[2]).toEqual({
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        })
        expect(harness.setConfigOptionCalls[3]).toEqual({
            sessionId: 'dsh-session-1',
            configId: 'reasoning_effort',
            value: 'high'
        })
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'third' }]
        ])
    })

    it('keeps the id and reports failure when the post-abort resume fails', async () => {
        // The closed session may no longer be restorable (cleaned ~/.dsh,
        // version migration): that is a continuity failure of this HAPI row.
        // Keep the pinned id and say so; a hidden session/new would silently
        // forget the whole conversation.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' lands on the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // The on-disk session vanishes between the abort and the recovery.
        harness.resumeError = new Error('session not found on disk')
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.resumeCalls).toHaveLength(1)
        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sessionId).toBe('dsh-session-1')
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: session not found on disk')
    })

    it('keeps the loop alive and the pinned id when the stored session cannot be restored', async () => {
        // A wrapper dsh that advertises neither session/resume nor
        // session/load cannot restore the pinned id: surface that as a
        // continuity failure of this row, keep the id, and keep the loop
        // alive — never silently start a blank conversation.
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' lands on the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // 'third' enters the recovery, which cannot restore the id.
        queue.push('third', {})
        queue.close()
        await done

        expect(harness.newSessionCalls).toHaveLength(1)
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sessionId).toBe('dsh-session-1')
        expect(sessionEventMessages(session)).toContain('DSH session restart failed: This DSH cannot restore the session id of this conversation')
    })

    it('drops the dequeued message when an abort lands while the closed session is being resumed', async () => {
        // An abort inside the post-abort resume window targets the already
        // closed session id; the generation check must discard the dequeued
        // batch and re-enter the restart branch for the next message.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' lands on the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // 'third' enters the restart branch; park session/resume.
        let releaseResume!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
        queue.push('third', {})
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1))

        // Abort inside the resume window, then let session/resume resolve.
        const secondKill = launcher.kill()
        await secondKill
        releaseResume()

        // The aborted 'third' must be dropped, not executed; 'fourth' resumes
        // the still-stored id cleanly.
        queue.push('fourth', {})
        queue.close()
        await done

        expect(harness.promptSessionIds).toEqual(['dsh-session-1', 'dsh-session-1', 'dsh-session-1'])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }],
            [{ type: 'text', text: 'fourth' }]
        ])
    })

    it('drops the dequeued message when an abort lands during the reconnect before the batch runs', async () => {
        // The mid-prompt respawn fails, so the NEXT message enters the
        // top-of-loop reconnect with no backend. An abort landing inside
        // that respawn window must discard the already-dequeued batch —
        // the same contract as the mid-prompt and recovery windows.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        // Initial establishment + the failed mid-prompt respawn.
        await vi.waitFor(() => expect(harness.backends).toHaveLength(2))

        // 'second' enters the top-of-loop reconnect; park its session/resume.
        let releaseResume!: () => void
        harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1))

        // Abort inside the reconnect window, then let the respawn finish.
        const killPromise = launcher.kill()
        await killPromise
        releaseResume()
        queue.close()
        await done

        // 'second' was dropped after the reconnect completed: only 'first'
        // ever reached prompt, and no retry of it ran either.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
    })

    it('requeues the dequeued batch when a plain Stop lands during a failed reconnect', async () => {
        // The mid-prompt respawn fails, so 'second' enters the top-of-loop
        // reconnect. A plain Stop landing inside a FAILED reconnect must put
        // the already-dequeued batch back (un-ACKed) for the post-stop drain
        // instead of silently dropping it with the !reconnected continue.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        const queue = createQueue()
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        let aborted: Promise<unknown> | undefined
        try {
            // Initial establishment + the failed mid-prompt respawn.
            await vi.waitFor(() => expect(harness.backends).toHaveLength(2))

            // Park the reconnect's session/resume; a plain Stop lands in it.
            let releaseResume!: () => void
            harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
            queue.push('second', {})
            await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1))

            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls
                .find(c => c[0] === RPC_METHODS.Abort)![1] as () => Promise<unknown>
            aborted = abort()
            // The failed mid-prompt respawn nulled the permission handler, so
            // the Stop's observable tail is the 'Session aborted' event (the
            // generation bump + controller swap happened synchronously before
            // it).
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
                { type: 'message', message: 'Session aborted' }))

            // One-shot failure for THIS session/resume call only, so the next
            // attempt succeeds without a test-side race.
            harness.resumeErrorQueue = [deadTransportError('session/resume failed: ACP process exited (code=1)')]
            releaseResume()

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
                { type: 'message', message: expect.stringContaining('DSH reconnect failed') }))
            // The dequeued batch must survive un-ACKed — not dropped, not
            // stamped `invoked` at the hub while it waits for the post-stop
            // drain (the requeued row is instantly re-dequeued for the fresh
            // respawn attempt, so the observable proof is the deferred ACK).
            expect(consumed).not.toHaveBeenCalled()

            // The loop stays alive: the requeued message re-dispatches on the
            // fresh backend.
            await vi.waitFor(() => expect(harness.prompts).toEqual([
                [{ type: 'text', text: 'first' }],
                [{ type: 'text', text: 'second' }]
            ]))
            queue.close()
            await done
        } finally {
            session.queue.close()
            await Promise.allSettled([done, aborted])
        }
    })

    it('a batch resolved while shouldExit flips breaks before reconnect or setup', async () => {
        // Round-7 Minor 2: the dequeue can resolve a real batch right as the
        // terminal teardown flips shouldExit; the loop must break before the
        // model switch instead of mutating ACP state on a closing backend.
        harness.modelOption = { id: 'model', category: 'model', currentValue: 'flash' }
        const queue = createQueue()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        try {
            // The override is installed before launch so the loop's very first
            // wait resolves the synthetic batch; the switch fires lazily once
            // the teardown RPC is wireable.
            let switchFired = false
            session.queue.waitForMessagesAndGetAsString = async () => {
                if (!switchFired) {
                    switchFired = true
                    await vi.waitFor(() => expect(
                        session.client.rpcHandlerManager.registerHandler.mock.calls.some((c: unknown[]) => c[0] === RPC_METHODS.Switch)
                    ).toBe(true))
                    const switchHandler = session.client.rpcHandlerManager.registerHandler.mock.calls
                        .find((c: unknown[]) => c[0] === RPC_METHODS.Switch)![1] as () => Promise<unknown>
                    // requestExit flips shouldExit synchronously before the
                    // teardown's first await.
                    void switchHandler()
                }
                return { message: 'late', mode: { model: 'flash-x' } as DshMode, isolate: false, hash: 'synthetic', items: [{ message: 'late', localId: 'late' }] }
            }
            queue.close()
            await done
            // The closing launcher must not run the batch's model switch or
            // prompt.
            expect(harness.setConfigOptionCalls).toEqual([])
            expect(harness.prompts).toEqual([])
        } finally {
            queue.close()
            await Promise.allSettled([done])
        }
    })

    it('requeues the batch when a plain Stop lands during a failed acpSessionEnded restart', async () => {
        // Round-7 Minor 3: the acpSessionEnded recovery's catch dropped the
        // dequeued batch even when the failure was raced by a plain Stop.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)
        const done = launcher.launch()
        let aborted: Promise<unknown> | undefined
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            // Kill arms the implicit-end detector; 'second' then hits the
            // closed session and sets the acpSessionEnded marker.
            const killPromise = launcher.kill()
            releaseFirstPrompt()
            await killPromise
            harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
            queue.push('second', {})
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            // 'third' enters the acpSessionEnded recovery; park its resume and
            // land a plain Stop inside it.
            let releaseResume!: () => void
            harness.resumeBlocker = new Promise((resolve) => { releaseResume = resolve })
            queue.push('third', {})
            await vi.waitFor(() => expect(harness.resumeCalls).toHaveLength(1))
            const abort = session.client.rpcHandlerManager.registerHandler.mock.calls
                .find((c: unknown[]) => c[0] === RPC_METHODS.Abort)![1] as () => Promise<unknown>
            aborted = abort()
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
                { type: 'message', message: 'Session aborted' }))
            // The restart fails (the backend died inside the recovery window):
            // the dead-transport resume failure is what reaches the recovery
            // catch — and it must be one-shot so the post-Stop respawn for
            // the requeued batch succeeds without a test-side race.
            harness.resumeErrorQueue = [deadTransportError('session/resume failed: ACP process exited (code=1)')]
            releaseResume()
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
                { type: 'message', message: expect.stringContaining('DSH session restart failed') }))
            // The loop stays alive: the requeued message re-dispatches on the
            // rebuilt backend instead of vanishing with the catch's continue.
            await vi.waitFor(() => expect(harness.prompts).toEqual([
                [{ type: 'text', text: 'first' }],
                [{ type: 'text', text: 'second' }],
                [{ type: 'text', text: 'third' }]
            ]))
            queue.close()
            await done
        } finally {
            releaseFirstPrompt?.()
            queue.close()
            await Promise.allSettled([done, aborted])
        }
    })

    it('keeps the loop alive when the backend dies during closed-session recovery', async () => {
        // A child exit inside the post-abort recovery window rejects every
        // RPC on the dead backend; the failure must surface as one error and
        // a reconnect on the next message instead of escaping the loop.
        harness.supportsResume = true
        let releaseFirstPrompt!: () => void
        harness.promptBlocker = new Promise((resolve) => { releaseFirstPrompt = resolve })
        const queue = createQueue()
        queue.push('first', {})
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        const killPromise = launcher.kill()
        releaseFirstPrompt()
        await killPromise

        // 'second' hits the closed session → implicit end.
        harness.promptErrorQueue = [new Error('Session not found: dsh-session-1')]
        queue.push('second', {})
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

        // 'third' enters recovery; the backend dies inside it (the resume
        // rejects as a dead transport).
        harness.resumeError = deadTransportError('session/resume failed: ACP process exited (code=1)')
        queue.push('third', {}, 'third-id')
        await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith(
            { type: 'message', message: expect.stringContaining('DSH session restart failed') }))
        // Dropped batch must clear its in-flight mark while the queue is idle,
        // and a later cancel of the same localId must succeed.
        expect(queue.cancelByLocalId('third-id')).toBe(false)
        queue.push('third-retry', {}, 'third-id')
        expect(queue.cancelByLocalId('third-id')).toBe(true)
        queue.close()
        await done

        // The loop survived: the recovery failure was surfaced as an error
        // event, 'third' never ran, and no unhandled rejection escaped.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH session restart failed: session/resume failed: ACP process exited (code=1)'
        })
    })

    it('discovers the current model from the model config option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never, { onConfigDiscovered })

        await launcher.launch()

        // No override → no set_config_option call, only discovery.
        expect(harness.setConfigOptionCalls).toEqual([])
        expect(onConfigDiscovered).toHaveBeenCalledWith(FLASH)
    })

    it('applies a spawn model override through session/set_config_option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never, { model: PRO, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        }])
        expect(onConfigDiscovered).toHaveBeenCalledWith(PRO)
    })

    it('switches the model per-turn when the queued mode requests a different one', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([{
            sessionId: 'dsh-session-1',
            configId: 'model',
            value: PRO
        }])
        // The prompt still ran after the switch.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('applies reasoning effort through the thought_level config option, mapping Default to empty string', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'high' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls).toEqual([
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: 'high' },
            // null ("Default" in the picker) maps to DSH's '' = Provider default.
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: '' }
        ])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('resets to the model default when DSH rejects the empty effort value', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high' }
        harness.setConfigOptionErrorQueue = [null, Object.assign(new Error('Invalid params: unknown reasoning effort for model: '), { code: -32602 })]
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'max' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: 'max' },
            { sessionId: 'dsh-session-1', configId: 'reasoning_effort', value: '' },
            { sessionId: 'dsh-session-1', configId: 'model', value: FLASH }
        ])
        expect(onEffortRollback).not.toHaveBeenCalled()
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('Failed to switch DSH reasoning effort')
        }))
    })

    it('rolls back to the previous effort if resetting the current model fails', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high' }
        harness.setConfigOptionErrorQueue = [
            null,
            Object.assign(new Error('Invalid params: unknown reasoning effort for model: '), { code: -32602 }),
            new Error('model reset failed')
        ]
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'max' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        expect(onEffortRollback).toHaveBeenCalledWith('max')
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: model reset failed'
        })
    })

    it('does not reselect the model for unrelated default-effort errors', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high' }
        harness.setConfigOptionErrorQueue = [null, Object.assign(new Error('permission denied'), { code: -32602 })]
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { modelReasoningEffort: 'max' }],
            ['second', { modelReasoningEffort: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.configId)).toEqual(['reasoning_effort', 'reasoning_effort'])
        expect(onEffortRollback).toHaveBeenCalledWith('max')
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: permission denied'
        })
    })

    it('skips reasoning effort with a status note when the model exposes no thought_level option', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = null
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'high' }]])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('keeps the previous effort and rolls back the host tracking when a per-turn switch fails', async () => {
        // Same contract as the model switch: a failed set_config_option must
        // not leave the hub picker showing the failed value, and later turns
        // must stop re-requesting it — the rollback reports the live value.
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        const onEffortRollback = vi.fn()
        const queue = createQueue()
        queue.push('first', { modelReasoningEffort: 'high' })
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        const done = launcher.launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        // The second pick fails: the model rejects the effort value.
        harness.configOptionError = new Error('invalid effort value')
        queue.push('second', { modelReasoningEffort: 'max' })
        queue.close()
        await done

        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: invalid effort value'
        })
        // The host is told the LIVE preference ('high' — the last applied
        // value), not the failed 'max'.
        expect(onEffortRollback).toHaveBeenCalledWith('high')
        // Both turns still ran.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('rolls the effort tracking back to unset when no thought_level option exists', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.thoughtLevelOption = null
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([['first', { modelReasoningEffort: 'high' }]])
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        // Nothing was ever applied: the host drops the preference entirely so
        // subsequent turns stop carrying the effort field (and the repeated
        // "no thought levels" note stops).
        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('drops the effort preference when the respawn re-apply fails', async () => {
        // The preference was proven on the dead session, but the resumed
        // session rejects it (e.g. a model switch): the respawn re-apply
        // drops the preference instead of failing the establishment or
        // retrying the stale value on every later respawn, and tells the host.
        harness.supportsResume = true
        harness.modelOption = null
        harness.modelsMetadata = null
        harness.thoughtLevelOption = { id: 'reasoning_effort', category: 'thought_level', currentValue: '' }
        // First apply succeeds, the respawn's re-apply fails.
        harness.setConfigOptionErrorQueue = [null, new Error('unknown effort value')]
        harness.promptErrorQueue = [deadTransportError()]
        const onEffortRollback = vi.fn()
        const session = createSessionWithBatches([['hello', { modelReasoningEffort: 'high' }]], 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never, { onEffortRollback })

        await launcher.launch()

        const effortCalls = harness.setConfigOptionCalls.filter((call) => call.configId === 'reasoning_effort')
        expect(effortCalls.map((call) => call.value)).toEqual(['high', 'high'])
        // The failed re-apply surfaced once and dropped the preference.
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH reasoning effort: unknown effort value'
        })
        expect(onEffortRollback).toHaveBeenCalledWith(undefined)
        // The respawn still delivered the retried batch.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('resets to the server default when Default is requested after a spawn-time override', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const onConfigDiscovered = vi.fn()
        // Production sequence: spawn with an override, user later picks
        // "Default" in the picker, next message carries model: null.
        const session = createSessionWithBatches([['first', { model: null }]])
        const launcher = new DshRemoteLauncher(session as never, { model: PRO, onConfigDiscovered })

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, FLASH])
        expect(onConfigDiscovered).toHaveBeenCalledWith(PRO)
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('resets to the server default when Default is requested after a per-turn switch', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const session = createSessionWithBatches([
            ['first', { model: PRO }],
            ['second', { model: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, FLASH])
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the running model and reports back when Default is requested but no default was discovered', async () => {
        // No model config option and no metadata: the server never reported a
        // default to reset to.
        harness.modelOption = null
        harness.modelsMetadata = null
        const onModelRollback = vi.fn()
        const session = createSessionWithBatches([
            ['first', { model: PRO }],
            ['second', { model: null }]
        ])
        const launcher = new DshRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toEqual([])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Cannot reset the DSH model: the agent did not report a default model.'
        })
        // Both prompts still ran.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ])
    })

    it('keeps the previous model and rolls back when a per-turn switch fails', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.configOptionError = new Error('unknown model option')
        const onModelRollback = vi.fn()
        const session = createSessionWithMode({ model: PRO })
        const launcher = new DshRemoteLauncher(session as never, { onModelRollback })

        await launcher.launch()

        expect(harness.setConfigOptionCalls).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Failed to switch DSH model: unknown model option'
        })
        expect(onModelRollback).toHaveBeenCalledWith(FLASH)
        // The prompt still ran with the unchanged model.
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('does not treat an ordinary turn without model metadata as a reset request', async () => {
        // No model option and no metadata: the server never reported a model,
        // so a preference-less turn (mode {}) must run as an ordinary prompt
        // without emitting the reset-failure event.
        harness.modelOption = null
        harness.modelsMetadata = null
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const resetFailures = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('Cannot reset'))
        expect(resetFailures).toEqual([])
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('answers ListDshModels once a delayed session/new completes', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        // Park session/new: the picker's catalog query arrives while the ACP
        // session is still being created.
        let releaseNewSession!: () => void
        harness.newSessionBlocker = new Promise((resolve) => { releaseNewSession = resolve })
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
            expect(call).toBeTruthy()
            return call!
        })

        // The handler is registered before initialization; invoking it while
        // session/new is pending must park on readiness, not fail.
        const pending = (registered[1] as () => Promise<unknown>)()
        releaseNewSession()
        await done

        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        })
    })

    it('serves ListDshModels with the live current model', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [
                { modelId: FLASH, name: 'DeepSeek-V41-Flash' },
                { modelId: PRO, name: 'DeepSeek-V4-Pro' }
            ],
            currentModelId: FLASH
        }
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        const registered = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
            .find((call) => call[0] === 'listDshModels')
        expect(registered).toBeTruthy()
        const handler = registered![1] as () => Promise<unknown>
        await expect(handler()).resolves.toEqual({
            success: true,
            availableModels: [
                { modelId: FLASH, name: 'DeepSeek-V41-Flash' },
                { modelId: PRO, name: 'DeepSeek-V4-Pro' }
            ],
            currentModelId: FLASH
        })
    })

    it('parks a ListDshModels query that arrives during the MCP bridge build, then answers it', async () => {
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        // Park the bridge build: the picker's catalog query arrives while the
        // bridge HTTP server is still being created — before the first
        // establishment has run at all.
        const { buildHapiMcpBridge } = await import('@/codex/utils/buildHapiMcpBridge')
        let releaseBridge!: () => void
        const bridgeBlocker = new Promise<void>((resolve) => { releaseBridge = resolve })
        vi.mocked(buildHapiMcpBridge).mockImplementationOnce(async () => {
            await bridgeBlocker
            return {
                server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
                mcpServers: {}
            }
        })
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
            expect(call).toBeTruthy()
            return call!
        })

        // While the bridge build is pending the query must PARK on the
        // seeded placeholder readiness — the pre-fix launcher answered a
        // terminal 'DSH session is not available' error in this window.
        const pending = (registered[1] as () => Promise<unknown>)()
        await expect(settlesQuickly(pending)).resolves.toBe(false)
        releaseBridge()
        await done

        // The first establishment adopts the placeholder and settles it: the
        // parked query now answers with the discovered catalog.
        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        })
    })

    it('parks a ListDshModels query that arrives during respawn teardown, then answers from the replacement', async () => {
        harness.promptErrorQueue = [deadTransportError()]
        harness.supportsResume = true
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        harness.modelsMetadata = {
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        }
        // The first prompt dies with the transport marker; the dead backend's
        // disconnect parks, so the respawn is mid-teardown (readiness already
        // swapped, replacement not yet established) when the query arrives.
        let releaseDisconnect!: () => void
        harness.disconnectBlocker = new Promise<void>((resolve) => { releaseDisconnect = resolve })
        const session = createSessionWithBatches([['hello', {}]], 'dsh-existing-1')
        const launcher = new DshRemoteLauncher(session as never)

        const done = launcher.launch()
        const registered = await vi.waitFor(() => {
            const call = (session.client.rpcHandlerManager.registerHandler as ReturnType<typeof vi.fn>).mock.calls
                .find((c) => c[0] === 'listDshModels')
            expect(call).toBeTruthy()
            return call!
        })
        await vi.waitFor(() => {
            const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
            expect(events.some((call) =>
                String((call[0] as { message?: string } | undefined)?.message ?? '').includes('reconnecting'))).toBe(true)
        })

        // Mid-teardown the query must PARK on the fresh pending handshake
        // armed at the top of the respawn — a stale answer served off the
        // corpse's settled handshake is what this guards against.
        const pending = (registered[1] as () => Promise<unknown>)()
        await expect(settlesQuickly(pending)).resolves.toBe(false)
        releaseDisconnect()
        await done

        await expect(pending).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: FLASH, name: 'DeepSeek-V41-Flash' }],
            currentModelId: FLASH
        })
        // The answer was served from the REPLACEMENT backend's metadata,
        // never from the corpse.
        expect(harness.backends[1].getSessionModelsMetadata).toHaveBeenCalledWith('dsh-existing-1')
        expect(harness.backends[0].getSessionModelsMetadata).not.toHaveBeenCalled()
    })

    it('respawns the ACP backend and retries the same batch when the child process dies', async () => {
        // The dsh child died mid-prompt: session/prompt rejects with the
        // transport's typed dead-marker. The launcher must disconnect the
        // corpse, respawn a fresh child, resume the PINNED durable
        // dshSessionId (same cwd — dsh compares resume cwds by realpath),
        // and retry the SAME batch exactly once.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        const queue = createQueue()
        queue.push('hello', {})
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // The dead backend was disconnected and a fresh one created + initialized.
        expect(harness.backends).toHaveLength(2)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].initialize).toHaveBeenCalled()
        // The respawn resumes the pinned durable id with the SAME cwd used
        // originally — dsh rejects mismatched resume cwds terminally.
        expect(harness.backends[1].resumeSession).toHaveBeenCalledWith({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: []
        })
        // The SAME batch ran against the dead transport and again on the
        // replacement — and the retry's answer reached the hub.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
        expect(session.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'answer'
        })
        // Exactly one reconnect status line for the whole respawn.
        const events = (session.sendSessionEvent as ReturnType<typeof vi.fn>).mock.calls
        const reconnectLines = events.filter((call) =>
            String((call[0] as { message?: string } | undefined)?.message ?? '').includes('reconnecting'))
        expect(reconnectLines).toHaveLength(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH connection lost; reconnecting…'
        })
        expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
    })

    it('re-applies the live model on the respawned backend before the retried batch', async () => {
        // The fresh child starts from whatever the server persisted; the
        // respawn must re-apply the session's live model so the retry does
        // not silently run on the server default.
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        harness.modelOption = { id: 'model', category: 'model', currentValue: FLASH }
        const queue = createQueue()
        queue.push('hello', { model: PRO })
        queue.close()
        const session = createSession(queue, 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // Discovery default, the batch's switch to PRO on the first backend,
        // then the respawn's restore of PRO on the replacement.
        expect(harness.setConfigOptionCalls.map((call) => call.value)).toEqual([PRO, PRO])
        expect(harness.setConfigOptionCalls[1].sessionId).toBe('dsh-stored-1')
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'hello' }],
            [{ type: 'text', text: 'hello' }]
        ])
    })

    it('surfaces the error and keeps the loop alive when the respawn also fails', async () => {
        harness.supportsResume = true
        harness.promptErrorQueue = [deadTransportError()]
        // First initialize succeeds (initial establishment), the respawn's
        // initialize fails (dsh binary gone); the next message's fresh
        // respawn attempt succeeds again.
        harness.initializeErrorQueue = [null, new Error('Failed to spawn dsh: not found')]
        // Distinct modes so the queue keeps the two messages as separate
        // batches instead of merging them into one turn.
        const session = createSessionWithBatches([
            ['a', {}],
            ['b', { model: PRO }]
        ], 'dsh-stored-1')
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // Initial backend, the failed respawn's partial backend (dropped and
        // disconnected), and the successful respawn for the later message.
        expect(harness.backends).toHaveLength(3)
        expect(harness.backends[0].disconnect).toHaveBeenCalled()
        expect(harness.backends[1].disconnect).toHaveBeenCalled()
        // 'a' ran once against the dead transport (no retry — the respawn
        // failed); the error was surfaced and the loop continued into 'b',
        // which respawned fresh and ran on the new backend.
        expect(harness.prompts).toEqual([
            [{ type: 'text', text: 'a' }],
            [{ type: 'text', text: 'b' }]
        ])
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH reconnect failed: Failed to spawn dsh: not found'
        })
        expect(harness.backends[2].resumeSession).toHaveBeenCalledWith({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp/dsh-test',
            mcpServers: []
        })
    })

    it('does not respawn when the prompt fails with a regular agent error', async () => {
        harness.promptErrorQueue = [new Error('some agent-side failure')]
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        // A JSON-RPC rejection is not a dead transport: old behavior only.
        expect(harness.backends).toHaveLength(1)
        expect(harness.backends[0].disconnect).toHaveBeenCalledTimes(1)
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'DSH prompt failed: some agent-side failure'
        })
        expect(harness.prompts).toEqual([[{ type: 'text', text: 'first' }]])
    })

    it('reports a distinct truncation line for a max_tokens turn', async () => {
        // dsh reports stopReason end_turn|max_tokens|cancelled; a turn cut
        // short by the context limit must not read as a normal completion.
        // (Captured via the buffer listener: finalizeTerminal clears the
        // buffer before launch() resolves.)
        harness.promptStopReason = 'max_tokens'
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        expect([...lines]).toContain('Turn truncated: context limit reached')
        expect([...lines]).not.toContain('Turn complete')
        // Remote clients read the session event channel, not the local
        // buffer: the truncation must be published there too.
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Turn truncated: the model hit its output limit before finishing (max_tokens).'
        })
    })

    it('reports the normal completion line for an end_turn turn', async () => {
        harness.promptStopReason = 'end_turn'
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        expect([...lines]).toContain('Turn complete')
        expect([...lines]).not.toContain('Turn truncated: context limit reached')
    })

    it('mounts the hapi MCP bridge servers on the ACP session', async () => {
        const { buildHapiMcpBridge } = await import('@/codex/utils/buildHapiMcpBridge')
        const stop = vi.fn()
        vi.mocked(buildHapiMcpBridge).mockResolvedValueOnce({
            server: { url: 'http://127.0.0.1:9/mcp', stop },
            mcpServers: {
                hapi: { command: '/usr/local/bin/hapi', args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'], tools: {} }
            }
        } as never)
        const session = createSessionWithMode()
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(buildHapiMcpBridge).toHaveBeenCalledWith(session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: '/tmp/dsh-test', flavor: 'dsh' }
        })
        expect(harness.newSessionCalls[0]).toEqual({
            cwd: '/tmp/dsh-test',
            mcpServers: [{
                name: 'hapi',
                command: '/usr/local/bin/hapi',
                args: ['mcp', '--url', 'http://127.0.0.1:9/mcp'],
                env: []
            }]
        })
        // The bridge server is torn down with the launcher.
        expect(stop).toHaveBeenCalled()
    })

    it('threads the spawn-time permission mode into createDshBackend', async () => {
        // The env overlay itself (read-only → DSH_PERMISSION_MODE=read-only,
        // yolo → danger-full-access, default/safe-yolo unset) is unit-tested
        // against the real createDshBackend in dshBackend.test.ts; this pins
        // the launcher-side threading of the spawn-time mode.
        const session = createSessionWithMode()
        await new DshRemoteLauncher(session as never, { permissionMode: 'read-only' }).launch()

        expect(harness.createCalls).toHaveLength(1)
        expect(harness.createCalls[0].opts?.permissionMode).toBe('read-only')
    })

    it('upgrades image attachments to ACP image blocks when the backend advertises image prompts', async () => {
        harness.supportsImages = true
        const images = [{ path: '/uploads/screenshot.png', mimeType: 'image/png', filename: 'screenshot.png' }]
        const queue = createQueue()
        queue.push('look at this', { imageAttachments: images })
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.promptContentInputs).toEqual([{ text: 'look at this', images }])
        expect(harness.prompts).toEqual([[
            { type: 'text', text: 'look at this' },
            { type: 'image', data: 'b64:/uploads/screenshot.png', mimeType: 'image/png' }
        ]])
    })

    it('keeps an image turn prompt text-only when the backend does not advertise image prompts', async () => {
        // Older dsh / pinned community wrappers without
        // promptCapabilities.image: the fallback @path form is produced by
        // buildDshPromptContent itself; here the gate must simply keep the
        // turn text-only rather than sending rejected image blocks.
        harness.supportsImages = false
        const queue = createQueue()
        queue.push('look at this', {
            imageAttachments: [{ path: '/uploads/screenshot.png', mimeType: 'image/png' }]
        })
        queue.close()
        const session = createSession(queue)
        const launcher = new DshRemoteLauncher(session as never)

        await launcher.launch()

        expect(harness.prompts).toEqual([[{ type: 'text', text: 'look at this' }]])
    })
})
