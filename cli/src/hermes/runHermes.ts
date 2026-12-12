import { hashObject } from '@/utils/deterministicJson'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import { createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { logger } from '@/ui/logger'
import type { AgentState } from '@/api/types'
import { HermesRemoteLauncher } from './hermesRemoteLauncher'
import { HermesSession } from './session'
import { hermesModeForPreference, type HermesMode, type HermesPermissionMode } from './types'
import { formatHermesUserMessage, hermesImageAttachmentsFor } from './utils/hermesPromptContent'

export async function runHermes(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'remote'
    existingSessionId?: string
    resumeSessionId?: string
    reservedSessionId?: string
    model?: string
    permissionMode?: HermesPermissionMode
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode = 'remote' as const
    const initialPermissionMode: HermesPermissionMode = opts.permissionMode ?? 'default'
    const initialState: AgentState = {
        controlledByUser: false,
        startingMode
    }

    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'hermes',
            startedBy,
            workingDirectory
        })
        : await bootstrapSession({
            flavor: 'hermes',
            startedBy,
            workingDirectory,
            agentState: initialState,
            reservedSessionId: opts.reservedSessionId,
            model: opts.model
        })
    const { api, session, sessionInfo } = bootstrap
    setControlledByUser(session, startingMode)

    const queue = new MessageQueue2<HermesMode>((mode) => hashObject(mode))
    const sessionRef: { current: HermesSession | null } = { current: null }
    let currentPermissionMode: HermesPermissionMode = initialPermissionMode
    let currentModel: string | null | undefined = opts.model
    let modelRevision = 0

    const syncSessionMode = () => {
        const active = sessionRef.current
        if (!active) return
        active.setModel(currentModel ?? null)
        active.pushKeepAlive()
    }

    session.onUserMessage((message, localId) => {
        const text = formatHermesUserMessage(message.content.text, message.content.attachments)
        const mode = {
            ...hermesModeForPreference(currentPermissionMode, currentModel),
            modelRevision,
            ...hermesImageAttachmentsFor(message.content.attachments)
        }
        if (text.trimStart().startsWith('/')) {
            queue.pushIsolated(text, mode, localId)
        } else {
            queue.push(text, mode, localId)
        }
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))

    registerSessionConfigRpc<HermesPermissionMode>({
        rpcHandlerManager: session.rpcHandlerManager,
        flavor: 'hermes',
        modelMode: 'nullable',
        modelReasoningEffortMode: 'ignore',
        effortMode: 'ignore',
        onApply: async (config) => {
            if (config.permissionMode !== undefined) {
                await launcher.applyPermissionMode(config.permissionMode)
                currentPermissionMode = config.permissionMode
            }
            if (config.model !== undefined) {
                currentModel = config.model
                modelRevision++
            }
        },
        onAfterApply: syncSessionMode
    })

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'hermes',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: () => sessionRef.current?.kill()
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    const hermesSession = new HermesSession({
        api,
        client: session,
        path: workingDirectory,
        logPath: logger.getLogPath(),
        model: opts.model,
        permissionMode: initialPermissionMode,
        sessionId: opts.resumeSessionId ?? sessionInfo.metadata?.hermesSessionId,
        messageQueue: queue,
        onModeChange: () => {},
        startedBy
    })
    const launcher = new HermesRemoteLauncher(hermesSession, {
        model: opts.model,
        onModelRollback: (model, revision) => {
            if (modelRevision !== revision) return
            currentModel = model ?? undefined
            syncSessionMode()
        },
        onConfigDiscovered: (model) => {
            if (modelRevision !== 0) return
            currentModel = model ?? undefined
            syncSessionMode()
        }
    })
    sessionRef.current = hermesSession

    let crashed = false
    try {
        await launcher.launch()
    } catch (error) {
        crashed = true
        lifecycle.markCrash(error)
    } finally {
        if (!crashed) lifecycle.setSessionEndReason('completed')
        await lifecycle.cleanupAndExit()
    }
}
