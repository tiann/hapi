import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { MuseaiMode } from './types'

const harness = vi.hoisted(() => ({
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    createCalls: [] as Array<{ opts?: { operatingMode?: string; onModeUpdate?: (sessionId: string, modeId: string) => void } }>,
    setModeCalls: [] as Array<{ sessionId: string; mode: string }>,
    setModeError: null as Error | null,
    modeOption: null as { currentValue?: string } | null,
    modeState: null as { availableModeIds: string[]; currentModeId: string | null } | null,
    supportsLoad: false,
    permissionOptions: null as Record<string, unknown> | null
}))

vi.mock('./utils/museaiAcpBackend', () => ({
    createMuseaiBackend: vi.fn((_env?: unknown, opts?: { operatingMode?: string }) => {
        harness.createCalls.push({ opts })
        const backend = {
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async () => 'museai-session-1'),
            loadSession: vi.fn(async () => 'museai-session-1'),
            resumeSession: vi.fn(async () => { throw new Error('not used in this test') }),
            supportsLoadSession: vi.fn(() => harness.supportsLoad),
            supportsSessionResume: vi.fn(() => false),
            suppressUpdatesDuring: vi.fn(async (fn: () => Promise<unknown>) => fn()),
            setMode: vi.fn(async (sessionId: string, mode: string) => {
                harness.setModeCalls.push({ sessionId, mode })
                if (harness.setModeError) throw harness.setModeError
            }),
            getConfigOptionByCategory: vi.fn((_sessionId: string, category: string) =>
                category === 'mode' ? harness.modeOption : null),
            getSessionModeState: vi.fn(() => harness.modeState),
            getSessionModelsMetadata: vi.fn(() => null),
            setConfigOption: vi.fn(async () => ({})),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            prompt: vi.fn(async () => {}),
            cancelPrompt: vi.fn(async () => {}),
            supportsImagePrompts: vi.fn(() => false),
            disconnect: vi.fn(async () => {})
        }
        harness.backend = backend
        return backend
    })
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({
        server: { url: 'http://127.0.0.1:0/mcp', stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        constructor(_client: unknown, _backend: unknown, _getMode: unknown, options?: Record<string, unknown>) {
            harness.permissionOptions = options ?? null
        }
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { MuseaiRemoteLauncher } from './museaiRemoteLauncher'

function createSession(sessionId: string | null = null, closeQueue = true) {
    const queue = new MessageQueue2<MuseaiMode>((mode) => JSON.stringify(mode))
    if (closeQueue) queue.close()
    const session = {
        path: '/tmp/museai-test',
        logPath: '/tmp/museai-test/hapi.log',
        client: {
            rpcHandlerManager: { registerHandler: vi.fn() },
            updateMetadata: vi.fn((fn: (metadata: unknown) => unknown) => fn({})),
            flushMetadata: vi.fn(async () => true)
        },
        queue,
        sessionId: sessionId as string | null,
        onSessionFound: vi.fn(),
        getPermissionMode: vi.fn((): string | undefined => 'default'),
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        setOperatingMode: vi.fn(),
        pushKeepAlive: vi.fn()
    }
    return session
}

describe('MuseaiRemoteLauncher', () => {
    afterEach(() => {
        harness.backend = null
        harness.createCalls = []
        harness.setModeCalls = []
        harness.setModeError = null
        harness.modeOption = null
        harness.modeState = null
        harness.supportsLoad = false
        harness.permissionOptions = null
    })

    it('publishes the explicitly-requested mode, not a hardcoded cloud_muse, when setMode fails on a fresh local_coding launch', async () => {
        // Regression: a fresh launch with an explicit local_coding request
        // passes MUSEAI_MODE=local_coding to the spawned child (see
        // museaiAcpBackend.ts), so the adapter's actual starting mode for
        // THIS launch is local_coding, not the universal cloud_muse default.
        // If the confirming setMode RPC then fails, the launcher must not
        // overwrite that with a hardcoded cloud_muse it never observed.
        harness.setModeError = new Error('RPC timeout')
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {
            operatingMode: 'local_coding',
            explicitOperatingMode: 'local_coding'
        })
        await launcher.launch()
        expect(harness.setModeCalls).toEqual([{ sessionId: 'museai-session-1', mode: 'local_coding' }])
        expect(session.setOperatingMode).toHaveBeenCalledWith('local_coding')
        expect(session.setOperatingMode).not.toHaveBeenCalledWith('cloud_muse')
    })

    it('publishes cloud_muse with no RPC when no explicit mode is requested on a fresh launch', async () => {
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        await launcher.launch()
        expect(harness.setModeCalls).toEqual([])
        expect(session.setOperatingMode).toHaveBeenCalledWith('cloud_muse')
    })

    it('confirms via RPC rather than trusting the default when a reused warm thread reports a different mode', async () => {
        // Regression: a process-level warm pool (MUSEAI_WARM_POOL_SIZE) can
        // hand a "fresh" (!resumed) session/new call a thread already
        // running in local_coding from an earlier conversation. session/new
        // itself reports the real starting mode through the same modes
        // block captured by getSessionModeState — trusting the universal
        // cloud_muse default without checking it let the mismatch through.
        harness.modeState = { availableModeIds: ['cloud_muse', 'local_coding'], currentModeId: 'local_coding' }
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        await launcher.launch()
        expect(harness.setModeCalls).toEqual([{ sessionId: 'museai-session-1', mode: 'cloud_muse' }])
        expect(session.setOperatingMode).toHaveBeenCalledWith('cloud_muse')
    })

    it('publishes the mode session/new actually reported, not the requested one, when the corrective switch is rejected', async () => {
        // Regression: when the previous test's corrective setMode fails,
        // the mismatch that triggered it is still the truth — the adapter
        // never left local_coding. Publishing the requested cloud_muse
        // anyway would show a mode the adapter neither started in nor
        // ever applied.
        harness.modeState = { availableModeIds: ['cloud_muse', 'local_coding'], currentModeId: 'local_coding' }
        harness.setModeError = new Error('adapter rejected the switch')
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        await launcher.launch()
        expect(harness.setModeCalls).toEqual([{ sessionId: 'museai-session-1', mode: 'cloud_muse' }])
        expect(session.setOperatingMode).toHaveBeenCalledWith('local_coding')
        expect(session.setOperatingMode).not.toHaveBeenCalledWith('cloud_muse')
    })

    it('tells the chat when an explicit startup mode choice is rejected, not just the runner log', async () => {
        // Regression: the previous test's correction is silent to the web
        // user — only logger.warn sees the rejection, so a user who
        // explicitly asked for Cloud Muse sees the launch "succeed" into
        // Local coding with no explanation anywhere they'd look.
        harness.modeState = { availableModeIds: ['cloud_muse', 'local_coding'], currentModeId: 'local_coding' }
        harness.setModeError = new Error('adapter rejected the switch')
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {
            operatingMode: 'cloud_muse',
            explicitOperatingMode: 'cloud_muse'
        })
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        // RemoteLauncherBase renders messageBuffer locally; a remote (web)
        // client only ever sees sendSessionEvent. Round 15's fix only did
        // the former, so the web user it was meant to inform still saw
        // nothing.
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Muse.ai could not switch to Cloud Muse; running in Local coding instead.'
        })
        expect([...lines]).toContain('Muse.ai could not switch to Cloud Muse; running in Local coding instead.')
    })

    it('stays silent when the mismatch comes from the universal default, not an explicit choice', async () => {
        // The earlier "confirms via RPC" test covers this exact mismatch
        // with no explicit mode requested — it must not also start
        // narrating every ordinary default-vs-observed reconciliation.
        harness.modeState = { availableModeIds: ['cloud_muse', 'local_coding'], currentModeId: 'local_coding' }
        harness.setModeError = new Error('adapter rejected the switch')
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        const lines = new Set<string>()
        ;(launcher as unknown as {
            messageBuffer: { onUpdate: (listener: (messages: Array<{ content: string }>) => void) => void }
        }).messageBuffer.onUpdate((messages) => {
            for (const message of messages) lines.add(message.content)
        })

        await launcher.launch()

        expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
            type: 'message',
            message: 'Muse.ai could not switch to Cloud Muse; running in Local coding instead.'
        })
        expect([...lines]).not.toContain('Muse.ai could not switch to Cloud Muse; running in Local coding instead.')
    })

    it('preserves the mode observed through the modes block on reopen, not the stale stored preference', async () => {
        // Regression: museai-acp v0.2.1 reports its current mode exclusively
        // through the ACP-standard top-level `modes` block
        // (modes.currentModeId) — it has no 'mode' config option at all
        // (confirmed against acp_server.py: config_options only ever
        // contains "Approval"). Reading getConfigOptionByCategory(...,
        // 'mode') for this adapter always returns undefined, so the resumed
        // branch fell through to the stale stored preference and sent it
        // back to the adapter, undoing a switch the user made via /mode.
        harness.supportsLoad = true
        harness.modeOption = null
        harness.modeState = { availableModeIds: ['cloud_muse', 'local_coding'], currentModeId: 'local_coding' }
        const session = createSession('existing-row-id')
        const launcher = new MuseaiRemoteLauncher(session as never, { operatingMode: 'cloud_muse' })
        await launcher.launch()
        expect(harness.setModeCalls).toEqual([])
        expect(session.setOperatingMode).toHaveBeenCalledWith('local_coding')
        expect(session.setOperatingMode).not.toHaveBeenCalledWith('cloud_muse')
    })

    it('wires autoApproveOnce so a YOLO grant does not survive a permission downgrade', async () => {
        // Regression: museai-acp remembers an allow_always grant server-side
        // and skips later permission requests for that tool even after HAPI
        // switches from yolo to default — the same adapter-side grant-memory
        // risk the shared bridge's autoApproveOnce flag exists to close
        // (already wired for agy; dsh's own adapter doesn't have this risk,
        // so it correctly omits the flag).
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        await launcher.launch()
        expect(harness.permissionOptions?.autoApproveOnce).toBe(true)
    })

    it('requires manual approval for execute/edit/unclassified requests in Read Only, not just title-text matches', async () => {
        // Regression: museai-acp's run_shell request titles the request
        // "Run: <raw command>" (kind: 'execute') with no write-related word
        // in the title at all — the shared bridge's Read Only heuristic
        // only inspects title text for hints like "write"/"edit"/"create",
        // so a destructive shell command auto-approved silently. Force
        // manual approval by kind instead of trusting the title for the
        // request shapes this adapter can't title safely.
        const session = createSession()
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        await launcher.launch()
        const requiresUser = harness.permissionOptions?.requiresUser as
            ((request: { kind?: string }) => boolean) | undefined
        expect(requiresUser).toBeTypeOf('function')

        vi.mocked(session.getPermissionMode).mockReturnValue('read-only')
        expect(requiresUser!({ kind: 'execute' })).toBe(true)
        expect(requiresUser!({ kind: 'edit' })).toBe(true)
        expect(requiresUser!({ kind: 'other' })).toBe(true)
        expect(requiresUser!({ kind: 'read' })).toBe(false)
        expect(requiresUser!({ kind: 'search' })).toBe(false)
        expect(requiresUser!({ kind: 'fetch' })).toBe(false)

        vi.mocked(session.getPermissionMode).mockReturnValue('yolo')
        expect(requiresUser!({ kind: 'execute' })).toBe(false)
    })

    it('publishes a mode pushed through onModeUpdate for the active session only', async () => {
        // museai-acp pushes CurrentModeUpdate after a successful in-chat
        // /mode command — closing #3065 for this flavor via push rather
        // than the per-turn re-poll that issue declined for lack of one.
        // Queue stays open so the backend/session are still live (not torn
        // down by cleanup()) when the push arrives, same as a real session.
        const session = createSession(null, false)
        const launcher = new MuseaiRemoteLauncher(session as never, {})
        const done = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            const onModeUpdate = harness.createCalls.at(-1)?.opts?.onModeUpdate
            expect(onModeUpdate).toBeTypeOf('function')

            onModeUpdate!('museai-session-1', 'local_coding')
            expect(session.setOperatingMode).toHaveBeenCalledWith('local_coding')

            vi.mocked(session.setOperatingMode).mockClear()
            onModeUpdate!('a-different-stale-session', 'cloud_muse')
            expect(session.setOperatingMode).not.toHaveBeenCalled()
        } finally {
            session.queue.close()
            await done
        }
    })
})
