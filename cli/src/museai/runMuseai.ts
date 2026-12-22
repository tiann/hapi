import { hashObject } from '@/utils/deterministicJson'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import { createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { normalizeMuseaiOperatingMode } from '@hapi/protocol'
import { resolveSessionConfigPermissionMode } from '@/agent/sessionConfigRpc'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { logger } from '@/ui/logger'
import type { AgentState, SessionPermissionMode } from '@/api/types'
import { MuseaiRemoteLauncher } from './museaiRemoteLauncher'
import { MuseaiSession } from './session'
import { museaiModeForPreference, type MuseaiMode } from './types'
import { museaiImageAttachmentsFor, formatMuseaiUserMessage } from './utils/museaiPromptContent'

export async function runMuseai(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'remote'
    existingSessionId?: string
    resumeSessionId?: string
    /** Fresh machine-spawn stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string
    /** Spawn-time model override (opaque ACP config-option value). */
    model?: string
    /** Spawn-time permission mode — pinned into the child env as
     * MUSEAI_APPROVAL_MODE (read-only / danger-full-access); dsh reads it only
     * at spawn and has no runtime mode RPC. */
    permissionMode?: string
    museaiMode?: string
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode = 'remote' as const
    const initialState: AgentState = {
        controlledByUser: false,
        startingMode
    }

    // Without existingSessionId this always bootstraps a NEW HAPI session
    // row, and museai's nativeIdDedupPolicy is null by design (no hub
    // dedup resolver exists for this flavor) — so a resumeSessionId here
    // would otherwise bind a native conversation some other HAPI row
    // already owns to a second, fresh row, splitting the transcript (the
    // one reachable caller is `hapi museai --resume <id>` without
    // `--existing-session-id`; `hapi resume` and runner respawns always
    // supply existingSessionId). Reject it instead of guessing; `hapi
    // resume` is the supported path to reopen a tracked conversation.
    if (!opts.existingSessionId && opts.resumeSessionId) {
        throw new Error('Use "hapi resume <session-id>" to reopen a Muse.ai conversation; --resume without --existing-session-id is not supported.')
    }
    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'museai',
            startedBy,
            workingDirectory,
            requireMetadataFlush: (prior) => prior?.museaiConfirmedNativeId !== undefined
        })
        : await bootstrapSession({
            flavor: 'museai',
            startedBy,
            workingDirectory,
            agentState: initialState,
            reservedSessionId: opts.reservedSessionId,
            model: opts.model
        })
    const { api, session, sessionInfo } = bootstrap
    if (opts.existingSessionId && session.getMetadata()?.museaiConfirmedNativeId !== undefined) {
        throw new Error('Existing Muse.ai session retained native-id confirmation after bootstrap')
    }
    setControlledByUser(session, startingMode)

    // Read only the frozen pre-reopen snapshot. Live metadata may already have
    // been restamped by bootstrap, which intentionally dropped the marker.
    const priorMetadata = opts.existingSessionId ? sessionInfo.metadata : null
    const priorEligibleForExisting = !opts.existingSessionId || (
        priorMetadata !== null
        && priorMetadata !== undefined
        && priorMetadata.flavor === 'museai'
        && typeof priorMetadata.machineId === 'string'
        && priorMetadata.machineId.length > 0
        && priorMetadata.machineId === bootstrap.machineId
    )
    let boundNativeId: string | null = opts.existingSessionId
        ? (priorMetadata?.museaiSessionId ?? null)
        : null
    // The existing row is the authority for which native conversation it
    // owns, read before bootstrap's metadata rewrite could touch it
    // (boundNativeId above, captured from the frozen pre-reopen snapshot).
    // A caller-supplied resumeSessionId that disagrees would otherwise win
    // (MuseaiSession's sessionId below prefers it over the row's own
    // museaiSessionId), attempting to load one conversation's native ID
    // while appending its turns to a different row's transcript — the same
    // split-conversation risk as the bare native-ID case above, reachable
    // here by supplying both --resume and --existing-session-id for
    // unrelated conversations. Reject rather than letting the supplied ID
    // override a row that already knows which conversation it owns.
    if (boundNativeId !== null && opts.resumeSessionId !== undefined && opts.resumeSessionId !== boundNativeId) {
        throw new Error('Supplied --resume ID does not match this Muse.ai session\'s own conversation; use "hapi resume <session-id>" to reopen it, or omit --resume.')
    }
    const canConfirmNativeId = (confirmedId: string): boolean => {
        if (!priorEligibleForExisting) return false
        if (opts.existingSessionId && priorMetadata?.museaiSessionId) {
            return priorMetadata.museaiConfirmedNativeId?.machineId === bootstrap.machineId
                && priorMetadata.museaiConfirmedNativeId?.sessionId === confirmedId
        }
        if (boundNativeId === null) {
            boundNativeId = confirmedId
            return true
        }
        return boundNativeId === confirmedId
    }

    const queue = new MessageQueue2<MuseaiMode>((mode) => hashObject(mode))
    const sessionRef: { current: MuseaiSession | null } = { current: null }
    const launcherRef: { current: MuseaiRemoteLauncher | null } = { current: null }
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
            // prompt time (utils/museaiPromptContent).
            formatMuseaiUserMessage(message.content.text, message.content.attachments),
            {
                ...museaiModeForPreference(currentModel),
                ...(currentReasoningEffort !== undefined ? { modelReasoningEffort: currentReasoningEffort } : {}),
                ...museaiImageAttachmentsFor(message.content.attachments)
            },
            localId
        )
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))

    session.rpcHandlerManager.registerHandler('set-session-config', async (payload: unknown) => {
        if (!payload || typeof payload !== 'object') {
            throw new Error('Invalid session config payload')
        }
        const config = payload as {
            permissionMode?: unknown
            model?: unknown
            modelReasoningEffort?: unknown
            museaiMode?: unknown
        }
        const applied: Record<string, unknown> = {}
        if (config.permissionMode !== undefined) {
            const nextPermissionMode = resolveSessionConfigPermissionMode(config.permissionMode, 'museai')
            const active = sessionRef.current
            if (!active) {
                throw new Error('Muse.ai session is not ready for permission switching')
            }
            active.setPermissionMode(nextPermissionMode)
            applied.permissionMode = nextPermissionMode
        }
        if (config.model !== undefined) {
            if (config.model !== null && (typeof config.model !== 'string' || config.model.trim().length === 0)) {
                throw new Error('Invalid model')
            }
            currentModel = config.model === null ? null : String(config.model).trim()
            applied.model = currentModel
        }
        if (config.modelReasoningEffort !== undefined) {
            if (config.modelReasoningEffort !== null && (typeof config.modelReasoningEffort !== 'string' || config.modelReasoningEffort.trim().length === 0)) {
                throw new Error('Invalid model reasoning effort')
            }
            currentReasoningEffort = config.modelReasoningEffort === null ? null : String(config.modelReasoningEffort).trim()
            applied.modelReasoningEffort = currentReasoningEffort
        }
        if (config.museaiMode !== undefined) {
            if (config.museaiMode !== 'cloud_muse' && config.museaiMode !== 'local_coding') {
                throw new Error('Invalid Muse.ai mode')
            }
            const launcher = launcherRef.current
            if (!launcher) {
                throw new Error('Muse.ai session is not ready for mode switching')
            }
            await launcher.applyOperatingMode(config.museaiMode)
            applied.museaiMode = config.museaiMode
        }
        syncSessionMode()
        return { applied }
    })

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'museai',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: () => launcherRef.current?.kill()
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    const museaiSession = new MuseaiSession({
        api,
        client: session,
        path: workingDirectory,
        logPath: logger.getLogPath(),
        model: opts.model,
        permissionMode: opts.permissionMode as SessionPermissionMode | undefined,
        sessionId: opts.resumeSessionId ?? sessionInfo.metadata?.museaiSessionId,
        messageQueue: queue,
        onModeChange: () => {},
        startedBy,
        machineId: bootstrap.machineId,
        canConfirmNativeId
    })
    // Docs: "New sessions start in cloud_muse unless MUSEAI_MODE or
    // --museai-mode chooses local_coding." Both feed preferredMode, the
    // fresh-session default. Only --museai-mode (opts.museaiMode) is a
    // deliberate choice for THIS invocation that should win even on
    // reopen, over the adapter's own reported mode — MUSEAI_MODE is an
    // ambient, persistent runner setting, not a one-shot instruction, so
    // treating it the same way reapplied a stale/fleet-default mode on
    // every ordinary reopen (no flag, just a runner restart) rather than
    // trusting the session's own actual state.
    const preferredMode = normalizeMuseaiOperatingMode(
        opts.museaiMode
        ?? session.getMetadata()?.preferredMuseaiMode
        ?? process.env.MUSEAI_MODE
        ?? 'cloud_muse'
    )
    museaiSession.setOperatingMode(preferredMode)
    const launcher = new MuseaiRemoteLauncher(museaiSession, {
        model: opts.model,
        explicitOperatingMode: opts.museaiMode ? preferredMode : undefined,
        operatingMode: preferredMode,
        // Spawn-time permission mode is the starting HAPI approval mode.
        // Mid-session switches stay HAPI-side auto-approval and update the
        // running session, including Yolo.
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
    sessionRef.current = museaiSession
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
