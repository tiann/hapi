import { logger } from '@/ui/logger'
import { grokLoop } from './loop'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { hashObject } from '@/utils/deterministicJson'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import type { AgentState } from '@/api/types'
import type { GrokSession } from './session'
import type { GrokMode, PermissionMode } from './types'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import {
    createModeChangeHandler,
    createRunnerLifecycle,
    setControlledByUser
} from '@/agent/runnerLifecycle'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { resolveGrokRuntime, type GrokRuntime } from '@/agent/grokCliRuntime'

export async function runGrok(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'local' | 'remote'
    permissionMode?: PermissionMode
    model?: string
    effort?: string
    resumeSessionId?: string
    existingSessionId?: string
    /** Fresh machine-spawn stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode: 'local' | 'remote' = opts.startingMode
        ?? (startedBy === 'runner' ? 'remote' : 'local')

    logger.debug(`[grok] Starting with options: startedBy=${startedBy}, startingMode=${startingMode}`)

    const selectRuntime = async (resume: boolean, requireUnified = false): Promise<GrokRuntime> => {
        const selected = await resolveGrokRuntime({ resume, requireUnified })
        if (!selected) {
            throw new Error(requireUnified
                ? 'This session requires Grok Build 2.x. Install the unified CLI to reopen it.'
                : 'Grok Build CLI was not found. Install it or put its command on PATH.')
        }
        return selected
    }
    let runtime = opts.existingSessionId ? undefined : await selectRuntime(Boolean(opts.resumeSessionId))
    const initialState: AgentState = { controlledByUser: false }
    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'grok',
            startedBy,
            workingDirectory,
            validateExistingMetadata: async (metadata) => {
                const nativeId = metadata?.grokSessionId
                if (nativeId && opts.resumeSessionId && opts.resumeSessionId !== nativeId) {
                    throw new Error('The requested Grok chat does not match the saved HAPI session.')
                }
                const requiresUnified = metadata?.grokRuntime === 'unified'
                runtime = await selectRuntime(true, requiresUnified)
                if (startingMode === 'local' && nativeId && !requiresUnified && runtime.kind === 'unified') {
                    throw new Error('Open this Grok session from HAPI Web or mobile first so ACP can verify it on the unified CLI.')
                }
            }
        })
        : await bootstrapSession({
            flavor: 'grok',
            startedBy,
            workingDirectory,
            agentState: initialState,
            model: opts.model,
            effort: opts.effort,
            metadataOverrides: { grokRuntime: runtime?.kind },
            reservedSessionId: opts.reservedSessionId
        })
    if (!runtime) throw new Error('Unable to select a Grok Build runtime')
    const { api, session, sessionInfo } = bootstrap
    setControlledByUser(session, startingMode)

    let currentPermissionMode: PermissionMode = opts.permissionMode ?? 'default'
    let currentModel = opts.model ?? null
    let currentEffort = opts.effort ?? null
    const queue = new MessageQueue2<GrokMode>((mode) => hashObject(mode))
    const sessionRef: { current: GrokSession | null } = { current: null }

    let shuttingDown = false
    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'grok',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: () => {
            shuttingDown = true
            return sessionRef.current?.kill().catch((error) => logger.debug('[grok] Launcher kill failed', error))
        }
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    const syncSessionMode = () => {
        const active = sessionRef.current
        if (!active) return
        active.setPermissionMode(currentPermissionMode)
        active.setModel(currentModel)
        active.setEffort(currentEffort)
        active.pushKeepAlive()
    }

    session.onUserMessage((message, localId) => {
        queue.push(
            formatMessageWithAttachments(message.content.text, message.content.attachments),
            {
                permissionMode: currentPermissionMode,
                model: currentModel ?? undefined,
                effort: currentEffort ?? undefined
            },
            localId
        )
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))

    registerSessionConfigRpc<PermissionMode>({
        rpcHandlerManager: session.rpcHandlerManager,
        flavor: 'grok',
        modelMode: 'nullable',
        modelReasoningEffortMode: 'ignore',
        effortMode: 'nullable',
        onApply: (config) => {
            if (config.permissionMode !== undefined) {
                currentPermissionMode = config.permissionMode
            }
            if (config.model !== undefined) currentModel = config.model
            if (config.effort !== undefined) currentEffort = config.effort
        },
        onAfterApply: syncSessionMode,
        appliedFallback: () => ({ permissionMode: currentPermissionMode })
    })

    let crashed = false
    try {
        await grokLoop({
            path: workingDirectory,
            runtime,
            hapiSessionId: sessionInfo.id,
            startingMode,
            startedBy,
            messageQueue: queue,
            session,
            api,
            permissionMode: currentPermissionMode,
            model: opts.model,
            effort: opts.effort,
            resumeSessionId: bootstrap.metadata.grokSessionId ?? opts.resumeSessionId,
            onModelRollback: (model) => {
                currentModel = model
            },
            onEffortRollback: (effort) => {
                currentEffort = effort
            },
            onPermissionModeRollback: (permissionMode) => {
                currentPermissionMode = permissionMode
            },
            onConfigDiscovered: (config) => {
                currentModel = config.model
                currentEffort = config.effort
                syncSessionMode()
            },
            onModeChange: createModeChangeHandler(session),
            onSessionReady: (instance) => {
                sessionRef.current = instance
                syncSessionMode()
            }
        })
    } catch (error) {
        crashed = true
        lifecycle.markCrash(error)
        logger.debug('[grok] Loop error:', error)
    } finally {
        const localFailure = sessionRef.current?.localLaunchFailure
        if (localFailure?.exitReason === 'exit') {
            lifecycle.setExitCode(1)
            lifecycle.setArchiveReason(`Local launch failed: ${localFailure.message.slice(0, 200)}`)
            lifecycle.setSessionEndReason('error')
        } else if (!crashed && !shuttingDown) {
            lifecycle.setSessionEndReason('completed')
        }
        await lifecycle.cleanupAndExit()
    }
}
