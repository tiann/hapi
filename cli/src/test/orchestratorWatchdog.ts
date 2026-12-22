// Postmortem 2026-12-01: a vitest worker outlived its orchestrator and kept
// running. Detect orchestrator loss via the fork IPC channel rather than
// process.ppid === 1: PID 1 can be a live container orchestrator, and a
// child subreaper can adopt an orphan so its parent PID stays above 1.
export type OrchestratorWatchdogTarget = {
    pid: number
    connected?: boolean
    on: (event: 'disconnect', listener: () => void) => unknown
    kill: (pid: number, signal: NodeJS.Signals) => unknown
}

const installedTargets = new WeakSet<OrchestratorWatchdogTarget>()

export function installOrchestratorWatchdog(
    target: OrchestratorWatchdogTarget = process
): void {
    // Threads / non-fork processes have no IPC channel; do not treat that
    // as orchestrator loss.
    if (target.connected === undefined) {
        return
    }

    // setupFiles reruns for each test file when Vitest reuses a fork
    // (--no-isolate). Installing twice must not stack disconnect listeners.
    if (installedTargets.has(target)) {
        return
    }
    installedTargets.add(target)

    const terminate = () => {
        try {
            target.kill(target.pid, 'SIGKILL')
        } catch {
            // Already exiting, or kill is unavailable.
        }
    }

    if (target.connected === false) {
        terminate()
        return
    }

    target.on('disconnect', terminate)
}
