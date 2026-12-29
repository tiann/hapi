import { ApiClient } from '@/api/api'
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
import { enqueueMuseaiUserMessage } from './museaiUserMessageQueue'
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

    // A bare native-ID resume (no existingSessionId) would otherwise
    // bootstrap a brand new HAPI row before the unified ownership check
    // below could reject it — wasting a row on every rejected attempt.
    // Nothing yet to check an id against in this branch (there is no row),
    // so reject immediately rather than after creating one.
    if (!opts.existingSessionId && opts.resumeSessionId !== undefined) {
        throw new Error('Use "hapi resume <session-id>" to reopen a Muse.ai conversation; --resume is not supported without an existing, already-bound session.')
    }
    // Validate the target row BEFORE calling bootstrapExistingSession: that
    // call restamps path/machine/lifecycle unconditionally and flushes the
    // rewrite synchronously whenever the row already carries a confirmation
    // marker, so checking only after the call (an earlier round's guard)
    // still let a REJECTED attempt mutate the row it was rejecting. A plain
    // read-only fetch here costs one extra round-trip but leaves a rejected
    // row untouched, and runs for EVERY existing-session launch — not only
    // when a native ID is also supplied — so `--existing-session-id <id>`
    // alone can no longer stamp a row of another flavor as museai. Other
    // flavors' runX.ts entry points (dsh, claude, opencode, ...) still have
    // this exposure via the same flavor-blind bootstrapExistingSession; that
    // shared gap is declined and tracked in #3063, not fixed here.
    //
    // KNOWN GAP (tiann/hapi#3088, declined on #3033 after review): this
    // preflight checks flavor and native-id ownership but not machine or
    // handoff — a terminal `--existing-session-id` reopen skips all six of
    // `prepareLocalResume`'s checks (resume.ts:320), which only `hapi
    // resume`/`hapi claude --resume` apply. Shared across every flavor's
    // runX.ts identically; not a museai-only patch.
    if (opts.existingSessionId) {
        const preflightApi = await ApiClient.create()
        const preflightMetadata = (await preflightApi.getSession(opts.existingSessionId)).metadata
        if (preflightMetadata?.flavor !== 'museai') {
            throw new Error(`Session ${opts.existingSessionId} is not a Muse.ai session (flavor: ${preflightMetadata?.flavor ?? 'unknown'}).`)
        }
        const preflightBoundNativeId = preflightMetadata.museaiSessionId ?? null
        if (opts.resumeSessionId !== undefined && opts.resumeSessionId !== preflightBoundNativeId) {
            throw new Error(preflightBoundNativeId === null
                ? 'This Muse.ai session has no bound conversation yet; --resume cannot adopt one directly (no cross-session lookup exists to verify it is not already owned elsewhere).'
                : 'Supplied --resume ID does not match this Muse.ai session\'s own conversation; use "hapi resume <session-id>" to reopen it, or omit --resume.')
        }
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
    // Already validated against the preflight fetch above when supplied;
    // recomputed here (post-bootstrap, from the same frozen pre-reopen
    // metadata) only because canConfirmNativeId below needs it.
    let boundNativeId: string | null = opts.existingSessionId
        ? (priorMetadata?.museaiSessionId ?? null)
        : null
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
        enqueueMuseaiUserMessage(
            queue,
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
