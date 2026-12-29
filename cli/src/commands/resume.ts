import chalk from 'chalk'
import { existsSync } from 'node:fs'
import type { LocalResumeTarget, ResumableSession } from '@hapi/protocol'
import type { AgentFlavor, PermissionMode } from '@hapi/protocol/types'
import { Flavors, type LaunchPermissionTraits } from '@hapi/protocol/modes'
import { ApiClient } from '@/api/api'
import type { ReasoningEffort } from '@/codex/appServerTypes'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { getResumeSessionName } from '@/ui/ink/resumeSessionPickerState'
import type { CommandDefinition } from './types'

function formatSessionLine(session: ResumableSession, index: number): string {
    const name = getResumeSessionName(session)
    const state = session.active
        ? session.controlledByUser ? 'local' : 'remote'
        : 'inactive'
    return `${index + 1}. ${session.flavor.padEnd(8)} ${state.padEnd(8)} ${name}  ${session.directory}  ${session.sessionId}`
}

export async function selectResumableSession(sessions: ResumableSession[]): Promise<string> {
    const [{ default: React }, { render }, { ResumeSessionPicker }] = await Promise.all([
        import('react'), import('ink'), import('@/ui/ink/ResumeSessionPicker')
    ])
    return await new Promise<string>((resolve, reject) => {
        let settled = false
        const complete = (callback: () => void) => {
            if (settled) return
            settled = true
            instance.unmount()
            callback()
        }
        const instance = render(React.createElement(ResumeSessionPicker, {
            sessions,
            onSelect: (sessionId: string) => complete(() => resolve(sessionId)),
            onCancel: () => complete(() => reject(new Error('Selection cancelled')))
        }), {
            patchConsole: false,
            exitOnCtrlC: false
        })
    })
}

function assertTargetMachine(target: LocalResumeTarget, machineId: string): void {
    if (!target.machineId) {
        throw new Error('Session metadata missing machine id')
    }
    if (target.machineId !== machineId) {
        throw new Error(`Session belongs to another machine (${target.machineId})`)
    }
}

function assertDirectoryExists(target: LocalResumeTarget): void {
    if (!existsSync(target.directory)) {
        throw new Error(`Session directory does not exist: ${target.directory}`)
    }
}

type BaseResumeFields = {
    existingSessionId: string
    workingDirectory: string
    resumeSessionId: string | undefined
    startedBy: 'terminal'
}

function baseFields(target: LocalResumeTarget): BaseResumeFields {
    return {
        existingSessionId: target.sessionId,
        workingDirectory: target.directory,
        resumeSessionId: target.agentSessionId,
        startedBy: 'terminal'
    }
}

/**
 * The stored mode a resume may pass to the flavor's launcher. A session without
 * a stored mode keeps the launcher's own default. A stored mode the flavor does
 * not offer resumes in its explicit `default` mode where it has one, because
 * passing nothing lets some agents (Codex) keep their native, possibly looser,
 * approval and sandbox settings.
 */
export function storedMode<TMode extends PermissionMode>(
    declaration: LaunchPermissionTraits<TMode> & { readonly label: string },
    mode: PermissionMode | undefined
): TMode | undefined {
    if (mode === undefined) return undefined
    if (declaration.allowsLaunchPermissionMode(mode)) return mode
    console.warn(`Ignoring stored permission mode '${mode}' for ${declaration.label}; resuming with the default mode.`)
    const fallback = 'default'
    return declaration.allowsLaunchPermissionMode(fallback) ? fallback : undefined
}

function storedReasoningEffort(value: LocalResumeTarget['modelReasoningEffort']): ReasoningEffort | undefined {
    return value ?? undefined
}

type ResumeHandler = {
    launch(target: LocalResumeTarget, mode: PermissionMode | undefined): Promise<void>
}

type ResumePolicy =
    | { readonly kind: 'reject'; readonly message: string }
    | { readonly kind: 'skipHandoff' }
    | { readonly kind: 'rejectIfActive'; readonly message: string }
    | { readonly kind: 'handoff' }

const GEMINI_RESUME_ERROR = 'Gemini CLI is no longer supported and cannot be resumed (Google sunset the consumer Gemini CLI on 2026-06-18). The session history remains viewable in the web UI.'
const AGY_ACTIVE_ERROR = 'Antigravity is active. Stop it before resuming.'
const HANDOFF: ResumePolicy = { kind: 'handoff' }

// One entry per flavor: how resume treats it before a handoff (`policy`) and
// how the local launcher reopens it (`launch`).
type ResumeFlavor = {
    policy: ResumePolicy
    launch: ResumeHandler['launch']
}

const RESUME_FLAVORS = {
    claude: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runClaude } = await import('@/claude/runClaude')
            await runClaude({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.claude, mode),
                startingMode: 'local',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined
            })
        }
    },
    codex: {
        // Shared Codex sessions support concurrent clients; no ownership handoff.
        policy: { kind: 'skipHandoff' },
        launch: async (target, mode) => {
            const { runCodex } = await import('@/codex/runCodex')
            await runCodex({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.codex, mode),
                model: target.model ?? undefined,
                modelReasoningEffort: storedReasoningEffort(target.modelReasoningEffort),
                collaborationMode: target.collaborationMode
            })
        }
    },
    gemini: {
        // Reject BEFORE the handoff below so an active Gemini session is left
        // running/readable rather than being stopped by handoffSessionToLocal
        // and then failing locally.
        policy: { kind: 'reject', message: GEMINI_RESUME_ERROR },
        launch: async () => {
            throw new Error(GEMINI_RESUME_ERROR)
        }
    },
    dsh: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runDsh } = await import('@/dsh/runDsh')
            await runDsh({
                ...baseFields(target),
                startingMode: 'remote',
                // Spawn-time sandbox preset only (dsh has no runtime mode RPC):
                // read-only/yolo pin DSH_PERMISSION_MODE on the respawned child.
                permissionMode: storedMode(Flavors.dsh, mode)
            })
        }
    },
    museai: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runMuseai } = await import('@/museai/runMuseai')
            // target.museaiMode is a carried value (hub's session.museaiMode,
            // itself seeded from the stored preferredMuseaiMode) — not a
            // per-invocation choice. runMuseai treats a present museaiMode as
            // explicitOperatingMode, which overrides the adapter's own
            // observed state on first establishment. Omit it so reopen falls
            // through to the resumed session's own metadata preference
            // without forcing an override (same shape as the hub respawn fix
            // in syncEngine.ts's resumeSessionUnlocked).
            await runMuseai({
                ...baseFields(target),
                startingMode: 'remote',
                permissionMode: storedMode(Flavors.museai, mode)
            })
        }
    },
    opencode: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runOpencode } = await import('@/opencode/runOpencode')
            await runOpencode({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.opencode, mode),
                startingMode: 'local',
                model: target.model ?? undefined
            })
        }
    },
    grok: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runGrok } = await import('@/grok/runGrok')
            await runGrok({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.grok, mode),
                startingMode: 'local',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined
            })
        }
    },
    kimi: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runKimi } = await import('@/kimi/runKimi')
            await runKimi({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.kimi, mode),
                startingMode: 'local',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined
            })
        }
    },
    agy: {
        // AGY is remote-only with per-turn spawns: an in-flight turn cannot be
        // handed off (the whole-session abort would discard the prompt without
        // the interrupt handler's consume+restore recovery). Reject while ACTIVE,
        // not just thinking: keepalive-delivered thinking is a volatile
        // snapshot, and a turn can start (or its update be missed) between the
        // fetch and handoff.
        policy: { kind: 'rejectIfActive', message: AGY_ACTIVE_ERROR },
        launch: async (target, mode) => {
            const { runAgy } = await import('@/agy/runAgy')
            await runAgy({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.agy, mode),
                startingMode: 'remote',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined
            })
        }
    },
    copilot: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runCopilot } = await import('@/copilot/runCopilot')
            await runCopilot({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.copilot, mode),
                startingMode: 'local',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined,
                copilotAgentMode: target.copilotAgentMode
            })
        }
    },
    pi: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            // Pi runs as `pi --mode rpc` with piped stdio and no local TUI
            // input path, so 'local' would advertise local-control that
            // cannot be used and hide/reject remote-only controls. It offers no
            // launch modes either, so a stored one is dropped with a warning
            // like every other flavor.
            storedMode(Flavors.pi, mode)
            const { runPi } = await import('@/pi/runPi')
            await runPi({
                ...baseFields(target),
                startingMode: 'remote',
                model: target.model ?? undefined,
                effort: target.effort ?? undefined
            })
        }
    },
    cursor: {
        policy: HANDOFF,
        launch: async (target, mode) => {
            const { runCursor } = await import('@/cursor/runCursor')
            await runCursor({
                ...baseFields(target),
                permissionMode: storedMode(Flavors.cursor, mode),
                model: target.model ?? undefined
            })
        }
    }
} satisfies Record<AgentFlavor, ResumeFlavor>
async function dispatchLocalResume(target: LocalResumeTarget): Promise<void> {
    await RESUME_FLAVORS[target.flavor].launch(target, target.permissionMode)
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi resume')} - Choose or resume an existing HAPI session

${chalk.bold('Usage:')}
  hapi resume                Choose from this machine's sessions
  hapi resume <session-id>   Resume a specific session
`)
}

async function resolveSessionId(api: ApiClient, machineId: string, args: string[]): Promise<string> {
    const explicit = args[0]
    if (explicit) {
        return explicit
    }

    const sessions = await api.listResumableSessions(machineId)
    if (sessions.length === 0) {
        throw new Error('No resumable sessions found for this machine')
    }

    if (!process.stdin.isTTY) {
        for (const [index, session] of sessions.entries()) {
            console.log(formatSessionLine(session, index))
        }
        throw new Error('Run: hapi resume <session-id>')
    }

    return await selectResumableSession(sessions)
}

/**
 * Checks and control handoff shared by `hapi resume` and `hapi claude --resume`
 * before the local launcher reopens `target.sessionId`. Rejects targets that
 * cannot be reopened here; hands an active remote session over to this
 * terminal so only one process ever drives the conversation.
 */
export async function prepareLocalResume(api: ApiClient, target: LocalResumeTarget, machineId: string): Promise<void> {
    assertTargetMachine(target, machineId)
    assertDirectoryExists(target)

    const policy = RESUME_FLAVORS[target.flavor].policy
    if (policy.kind === 'reject') {
        throw new Error(policy.message)
    }
    if (policy.kind === 'skipHandoff') {
        return
    }

    if (target.active && target.controlledByUser) {
        throw new Error(`Session is already controlled by a local terminal (/sessions/${target.sessionId})`)
    }

    if (policy.kind === 'rejectIfActive' && target.active) {
        throw new Error(policy.message)
    }

    if (target.active) {
        await api.handoffSessionToLocal(target.sessionId)
    } else {
        // An inactive row may carry a hub archive that existing-session
        // bootstrap refuses; the hub clears it for this intentional revive.
        await api.prepareSessionForLocalResume(target.sessionId)
    }
}
export const resumeCommand: CommandDefinition = {
    name: 'resume',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        if (commandArgs.includes('--help') || commandArgs.includes('-h')) {
            showHelp()
            return
        }
        try {
            // A flag is never a session id; sending it to the hub only yields a 404.
            const flag = commandArgs.find((arg) => arg.startsWith('-'))
            if (flag) {
                throw new Error(`Unexpected flag: ${flag}. Run: hapi resume --help`)
            }
            await initializeToken()
            await maybeAutoStartServer()
            const { machineId } = await authAndSetupMachineIfNeeded()
            const api = await ApiClient.create()
            const sessionId = await resolveSessionId(api, machineId, commandArgs)
            const target = await api.getLocalResumeTarget(sessionId)

            await prepareLocalResume(api, target, machineId)
            await dispatchLocalResume(target)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
