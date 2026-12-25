import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { installOrchestratorWatchdog } from './orchestratorWatchdog'

function fakeWorker(overrides: {
    pid?: number
    ppid?: number
    connected?: boolean
} = {}) {
    const emitter = new EventEmitter()
    const kill = vi.fn()
    return {
        pid: overrides.pid ?? 4242,
        ppid: overrides.ppid ?? 100,
        connected: overrides.connected,
        on: emitter.on.bind(emitter),
        emit: emitter.emit.bind(emitter),
        kill,
    }
}

describe('installOrchestratorWatchdog', () => {
    it('does not kill a healthy fork worker whose parent is PID 1', () => {
        const worker = fakeWorker({ ppid: 1, connected: true })

        installOrchestratorWatchdog(worker)

        expect(worker.kill).not.toHaveBeenCalled()
    })

    it('kills immediately when the worker is already disconnected at setup', () => {
        const worker = fakeWorker({ ppid: 99, connected: false })

        installOrchestratorWatchdog(worker)

        expect(worker.kill).toHaveBeenCalledWith(4242, 'SIGKILL')
    })

    it('kills when the orchestrator IPC connection drops, even if a subreaper adopted the worker', () => {
        const worker = fakeWorker({ ppid: 77, connected: true })

        installOrchestratorWatchdog(worker)
        expect(worker.kill).not.toHaveBeenCalled()

        worker.emit('disconnect')

        expect(worker.kill).toHaveBeenCalledWith(4242, 'SIGKILL')
    })

    it('does nothing in a process that has no orchestrator IPC channel', () => {
        const worker = fakeWorker({ ppid: 1, connected: undefined })

        installOrchestratorWatchdog(worker)

        expect(worker.kill).not.toHaveBeenCalled()
    })

    it('registers one disconnect listener when installed twice on the same worker', () => {
        const worker = fakeWorker({ connected: true })

        installOrchestratorWatchdog(worker)
        installOrchestratorWatchdog(worker)
        worker.emit('disconnect')

        expect(worker.kill).toHaveBeenCalledTimes(1)
    })

    it('does not stack listeners after a module reset on the same reused worker', async () => {
        const worker = fakeWorker({ connected: true })

        const first = await import('./orchestratorWatchdog')
        first.installOrchestratorWatchdog(worker)
        vi.resetModules()
        const second = await import('./orchestratorWatchdog')
        second.installOrchestratorWatchdog(worker)
        worker.emit('disconnect')

        expect(worker.kill).toHaveBeenCalledTimes(1)
    })
})
