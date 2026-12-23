import { MACHINE_CAPABILITIES, cliBinaryUpdatedOnDisk } from './runnerCapabilities'
import type { MachineMetadata, Metadata } from './schemas'

/** Why a session on another build than its runner has not been restarted yet. */
export type SessionBuildWaitReason =
    | 'thinking'
    | 'background-tasks'
    /** The hub restarted and this older CLI does not say again what it runs in the background. */
    | 'background-unknown'
    | 'request'
    | 'waiting'
    | 'job'
    | 'tool-work'
    | 'queued-message'
    | 'peer-reply'
    | 'terminal'
    | 'upload'
    | 'settling'
    /** Its process hosts other live sessions too. */
    | 'shared-process'
    /** The hub could not bring it back after stopping it. */
    | 'not-resumable'
    /** Another session on this machine is restarting, or failed to come back. */
    | 'other-restarting'
    | 'other-failed'
    | 'automatic-off'

/** Reasons a manual restart cannot override. */
export const HARD_BUILD_WAIT_REASONS: readonly string[] = ['shared-process', 'not-resumable'] satisfies SessionBuildWaitReason[]

/**
 * Whether a session process runs another build than its runner. Null when that
 * cannot be told: an older runner, or one about to be replaced itself, whose
 * children already come from the newer binary.
 *
 * Mtimes rather than versions, because a rebuild can keep the version. Any
 * difference counts, so a rollback is followed as well. A session that never
 * reported one is from before builds were reported, and so outdated.
 */
export function isSessionBuildOutdated(
    session: Pick<Metadata, 'startedCliMtimeMs'> | null | undefined,
    runner: MachineMetadata | null | undefined
): boolean | null {
    if (!session || !runner?.capabilities?.includes(MACHINE_CAPABILITIES.SessionBuildReport)) return null
    if (typeof runner.startedCliMtimeMs !== 'number' || cliBinaryUpdatedOnDisk(runner)) return null
    return session.startedCliMtimeMs !== runner.startedCliMtimeMs
}

/** Prompts are stored but not handed out, because the process that would take them may be going away. */
export function holdsPromptsForBuildRestart(metadata: Pick<Metadata, 'buildRestart'> | null | undefined): boolean {
    const record = metadata?.buildRestart
    // Also after a stop that could not be confirmed: the old process may still end any time.
    return record?.state === 'stopping' || (record?.state === 'failed' && record.stopRequested === true)
}

/** The hub stopped, or is about to stop, this session and will start it again. */
export function isBuildRestartInProgress(metadata: Pick<Metadata, 'buildRestart'> | null | undefined): boolean {
    const state = metadata?.buildRestart?.state
    return state === 'stopping' || state === 'starting'
}
