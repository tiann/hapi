import { ApiClient, ApiSessionClient } from '@/lib'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { AgentSessionBase } from '@/agent/sessionBase'
import type { Metadata, SessionModelReasoningEffort, SessionPermissionMode } from '@/api/types'
import type { PermissionMode } from '@hapi/protocol/types'
import type { MuseaiOperatingMode } from '@hapi/protocol'
import type { MuseaiMode } from './types'

/** Remote-only HAPI session wrapper for the museai-acp ACP server. */
export class MuseaiSession extends AgentSessionBase<MuseaiMode> {
    readonly startedBy: 'runner' | 'terminal'
    private operatingMode: MuseaiOperatingMode = 'cloud_muse'

    constructor(opts: {
        api: ApiClient
        client: ApiSessionClient
        path: string
        logPath: string
        /** Spawn-time model override (opaque ACP config-option value). */
        model?: string
        /** Spawn-time permission mode: pins MUSEAI_APPROVAL_MODE on the child
         *  env (read-only / danger-full-access) and drives the ACP permission
         *  bridge's auto-approval decisions. */
        permissionMode?: SessionPermissionMode
        sessionId?: string | null
        messageQueue: MessageQueue2<MuseaiMode>
        onModeChange: (mode: 'local' | 'remote') => void
        startedBy: 'runner' | 'terminal'
        machineId: string
        canConfirmNativeId: (confirmedId: string) => boolean
    }) {
        super({
            api: opts.api,
            client: opts.client,
            path: opts.path,
            logPath: opts.logPath,
            sessionId: opts.sessionId ?? null,
            model: opts.model,
            permissionMode: opts.permissionMode,
            messageQueue: opts.messageQueue,
            onModeChange: opts.onModeChange,
            mode: 'remote',
            sessionLabel: 'MuseaiSession',
            sessionIdLabel: 'Muse.ai ACP',
            // Current DSH ACP profiles persist sessions and resume them through
            // `session/resume`. Keep the native id separate from the HAPI row id.
            applySessionIdToMetadata: (metadata, sessionId) => {
                const next: Metadata = { ...metadata, museaiSessionId: sessionId }
                // Only an ACP-confirmed id bound to this launch and machine may
                // enter hub dedup; a fallback to another id must leave the row
                // resumable but ineligible.
                delete next.museaiConfirmedNativeId
                if (opts.machineId.length > 0 && opts.canConfirmNativeId(sessionId)) {
                    next.museaiConfirmedNativeId = { machineId: opts.machineId, sessionId }
                }
                return next
            }
        })
        this.startedBy = opts.startedBy
    }

    setPermissionMode(mode: PermissionMode): void {
        this.permissionMode = mode
    }

    setModel = (model: string | null): void => {
        this.model = model;
    };

    setOperatingMode = (mode: MuseaiOperatingMode): void => {
        this.operatingMode = mode
    }

    getOperatingMode = (): MuseaiOperatingMode => this.operatingMode

    protected override getKeepAliveRuntime() {
        return {
            ...(super.getKeepAliveRuntime() ?? {}),
            museaiMode: this.operatingMode
        }
    }

    pushKeepAlive = (): void => {
        this.client.keepAlive(this.thinking, this.mode, {
            ...(this.getKeepAliveRuntime() ?? {}),
            permissionMode: this.getPermissionMode(),
            model: this.getModel(),
            museaiMode: this.operatingMode
        })
    }

    /** Runtime/rollback updates for the reasoning-effort preference: writes
     * the inherited field so the keepalive runtime (which the hub picker
     * mirrors) reports the live value — the launcher's onEffortRollback
     * corrects a failed switch through here, exactly like setModel. */
    setModelReasoningEffort = (effort: SessionModelReasoningEffort | undefined): void => {
        this.modelReasoningEffort = effort;
    };

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message)
    }

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event)
    }
}
