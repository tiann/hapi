import type { AgentFlavor } from '@hapi/protocol'
import type { CopilotAgentMode } from '@hapi/protocol'

export interface SpawnSessionOptions {
    machineId?: string
    directory: string
    sessionId?: string
    // Live hub row id for reopen/resume. Runner stamps `--existing-session-id`.
    existingSessionId?: string
    // Hub-preallocated machine-spawn stub. Runner stamps `--hapi-session-id`
    // (adopt-stub create/getOrCreate) — must NOT take the reopen path.
    reservedSessionId?: string
    resumeSessionId?: string
    approvedNewDirectoryCreation?: boolean
    agent?: AgentFlavor
    model?: string
    effort?: string
    modelReasoningEffort?: string
    yolo?: boolean
    permissionMode?: string
    serviceTier?: string
    collaborationMode?: 'default' | 'plan'
    copilotAgentMode?: CopilotAgentMode
    token?: string
    sessionType?: 'simple' | 'worktree'
    worktreeName?: string
    startingMode?: 'remote' | 'pty'
    /** Claude: spawn with --fork-session after --resume. */
    forkSession?: boolean
    /** Claude: resume truncated to the entry with this uuid (v2.1.223+). */
    resumeSessionAt?: string
    /** Runner-internal post-create containment revalidation. Never serialized. */
    validateDirectory?: (path: string) => Promise<boolean>
}

export type SpawnSessionResult =
    | { type: 'success'; sessionId: string }
    | {
        type: 'requestToApproveDirectoryCreation'
        directory: string
        childStarted: false
        /** True when the request carried existingSessionId/resumeSessionId - the workspace was supposed to already exist, not be freshly created. */
        isResume?: boolean
      }
    | {
        type: 'error'
        errorMessage: string
        code?: 'agent_unavailable' | 'outside_workspace_roots'
        agent?: AgentFlavor
        /**
         * Explicit false = runner rejected before exec (no OS child). Hub may
         * delete a preallocated stub. Omitted/true = child may exist — keep stub
         * until StopSession confirms gone (#1911 B3).
         */
        childStarted?: boolean
        /**
         * True = the runner observed this OS process's own 'exit' event
         * before its startup webhook arrived - a confirmed fact distinct
         * from childStarted:false (the child DID run, then genuinely
         * stopped). A webhook timeout or a ChildProcess 'error' event is
         * NOT confirmation of exit (the process may still be alive) and
         * must never set this.
         */
        childExited?: boolean
    }
