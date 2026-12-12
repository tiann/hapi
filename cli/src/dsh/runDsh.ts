import { hashObject } from '@/utils/deterministicJson'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import { createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { logger } from '@/ui/logger'
import type { AgentState, SessionPermissionMode } from '@/api/types'
import { DshRemoteLauncher } from './dshRemoteLauncher'
import { DshSession } from './session'
import { dshModeForPreference, type DshMode } from './types'
import { dshImageAttachmentsFor, formatDshUserMessage } from './utils/dshPromptContent'

export async function runDsh(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'remote'
    existingSessionId?: string
    resumeSessionId?: string
    /** Fresh machine-spawn stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string
    /** Spawn-time model override (opaque ACP config-option value). */
    model?: string
    /** Spawn-time permission mode — pinned into the child env as
     * DSH_PERMISSION_MODE (read-only / danger-full-access); dsh reads it only
     * at spawn and has no runtime mode RPC. */
    permissionMode?: string
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode = 'remote' as const
    const initialState: AgentState = {
        controlledByUser: false,
        startingMode
    }

    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'dsh',
            startedBy,
            workingDirectory,
            requireMetadataFlush: (prior) => prior?.dshConfirmedNativeId !== undefined
        })
        : await bootstrapSession({
            flavor: 'dsh',
            startedBy,
            workingDirectory,
            agentState: initialState,
            reservedSessionId: opts.reservedSessionId,
            model: opts.model
        })
    const { api, session, sessionInfo } = bootstrap
    if (opts.existingSessionId && session.getMetadata()?.dshConfirmedNativeId !== undefined) {
        throw new Error('Existing DSH session retained native-id confirmation after bootstrap')
    }
    setControlledByUser(session, startingMode)

    // Read only the frozen pre-reopen snapshot. Live metadata may already have
    // been restamped by bootstrap, which intentionally dropped the marker.
    const priorMetadata = opts.existingSessionId ? sessionInfo.metadata : null
    const priorEligibleForExisting = !opts.existingSessionId || (
        priorMetadata !== null
        && priorMetadata !== undefined
        && priorMetadata.flavor === 'dsh'
        && typeof priorMetadata.machineId === 'string'
        && priorMetadata.machineId.length > 0
        && priorMetadata.machineId === bootstrap.machineId
    )
    let boundNativeId: string | null = opts.existingSessionId
        ? (priorMetadata?.dshSessionId ?? null)
        : null
    const canConfirmNativeId = (confirmedId: string): boolean => {
        if (!priorEligibleForExisting) return false
        if (opts.existingSessionId && priorMetadata?.dshSessionId) {
            return priorMetadata.dshConfirmedNativeId?.machineId === bootstrap.machineId
                && priorMetadata.dshConfirmedNativeId?.sessionId === confirmedId
        }
        if (boundNativeId === null) {
            boundNativeId = confirmedId
            return true
        }
        return boundNativeId === confirmedId
    }

    const queue = new MessageQueue2<DshMode>((mode) => hashObject(mode))
    const sessionRef: { current: DshSession | null } = { current: null }
    const launcherRef: { current: DshRemoteLauncher | null } = { current: null }
    // Three-state preference: undefined = nothing requested yet (ordinary
    // turns carry no model field), null = the picker's explicit "Default"
    // reset, string = a concrete model. Only the config RPC ever sets null.
    let currentModel: string | null | undefined = opts.model
    // Reasoning-effort preference (undefined until the picker is used; null =
    // the "Default" reset, mapped to DSH's '' = Provider default).
    let currentReasoningEffort: string | null | undefined = undefined

    const syncSessionMode = () => {
        const active = sessionRef.current
        if (!active) return
        active.setModel(currentModel ?? null)
        // Mirror the reasoning-effort tracking into the keepalive runtime so
        // the hub picker always shows the live preference (in particular the
        // corrected value after a rollback below).
        active.setModelReasoningEffort(currentReasoningEffort)
        active.pushKeepAlive()
    }

    session.onUserMessage((message, localId) => {
        queue.push(
            // Non-image attachments keep the @path text form; inline-capable
            // images ride the mode and become ACP image content blocks at
            // prompt time (utils/dshPromptContent).
            formatDshUserMessage(message.content.text, message.content.attachments),
            {
                ...dshModeForPreference(currentModel),
                ...(currentReasoningEffort !== undefined ? { modelReasoningEffort: currentReasoningEffort } : {}),
                ...dshImageAttachmentsFor(message.content.attachments)
            },
            localId
        )
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))

    registerSessionConfigRpc({
        rpcHandlerManager: session.rpcHandlerManager,
        flavor: 'dsh',
        modelMode: 'nullable',
        modelReasoningEffortMode: 'nullable',
        effortMode: 'ignore',
        onApply: (config) => {
            if (config.model !== undefined) currentModel = config.model
            if (config.modelReasoningEffort !== undefined) currentReasoningEffort = config.modelReasoningEffort
        },
        onAfterApply: syncSessionMode
    })

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'dsh',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: () => launcherRef.current?.kill()
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    // A native fork already has an exact transcript. Unlike an ordinary DSH
    // reopen, it must never attach that HAPI row to a fresh native session.
    const metadata = sessionInfo.metadata
    const strictResume = Boolean(metadata?.dshForkPending || (metadata?.forkedFrom && !metadata.conversationBranch))
    const dshSession = new DshSession({
        api,
        client: session,
        path: workingDirectory,
        logPath: logger.getLogPath(),
        model: opts.model,
        permissionMode: opts.permissionMode as SessionPermissionMode | undefined,
        sessionId: opts.resumeSessionId ?? metadata?.dshForkPending ?? metadata?.dshSessionId,
        messageQueue: queue,
        onModeChange: () => {},
        startedBy,
        machineId: bootstrap.machineId,
        canConfirmNativeId
    })
    const launcher = new DshRemoteLauncher(dshSession, {
        model: opts.model,
        ...(strictResume ? {
            strictResume: {
                nativeSessionId: priorEligibleForExisting ? metadata?.dshForkPending ?? metadata?.dshSessionId : undefined
            },
            onReady: () => session.emitSessionReady()
        } : {}),
        // Spawn-time sandbox preset only: read-only pins
        // DSH_PERMISSION_MODE=read-only and yolo danger-full-access on the
        // child env; default/safe-yolo leave it unset (server default
        // workspace-write). Mid-session switches stay HAPI-side auto-approval
        // — dsh exposes no runtime mode RPC.
        permissionMode: opts.permissionMode,
        onModelRollback: (model) => {
            currentModel = model ?? undefined
            syncSessionMode()
        },
        onEffortRollback: (effort) => {
            // A failed effort switch never took on the dsh side: reset the
            // tracking to the launcher's live value and re-sync so the hub
            // picker drops the failed pick and later turns stop carrying it
            // (mirror of the model rollback path above). A dropped
            // preference arrives as undefined; normalize it to null — the
            // explicit "Default" spelling — so the keepalive overwrite
            // clears the picker instead of leaving the last value in place
            // (undefined is skipped by the merge), and later turns carry an
            // explicit '' reset rather than no opinion.
            currentReasoningEffort = effort ?? null
            syncSessionMode()
        },
        onConfigDiscovered: (model) => {
            // Discovery reporting no model leaves the preference unset — an
            // ordinary turn must not turn into a "Default" reset request.
            currentModel = model ?? undefined
            syncSessionMode()
        }
    })
    sessionRef.current = dshSession
    launcherRef.current = launcher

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
