import { describe, expect, it, vi } from 'vitest'
import type { AgentMessage } from '@/agent/types'
import { DshReloadGate, PROFILE_SETTLE_MS, PROFILE_SETTLE_ROUNDS } from './dshReloadGate'

/** A gate over a scripted profile: `reads[i]` answers the i-th read, the last
 * value repeating; the settle wait is a no-op that only counts. */
function gateOver(...reads: Array<string | null>) {
    let call = 0
    const read = vi.fn(async (): Promise<string | null> => {
        const value = reads[Math.min(call, reads.length - 1)]
        call += 1
        return value
    })
    const wait = vi.fn(async () => {})
    return { read, wait, gate: new DshReloadGate({ readFingerprint: read, wait }) }
}

/** Override what the next read answers. */
function nextRead(read: ReturnType<typeof vi.fn>, value: string): void {
    read.mockImplementationOnce(async () => value)
}

function pluginChange(id: string, output: unknown): AgentMessage[] {
    return [
        {
            type: 'tool_call',
            id,
            name: 'plugin_manager',
            input: { action: 'install_bundle', bundle: 'demo' },
            status: 'in_progress'
        },
        { type: 'tool_result', id, output, status: 'completed' }
    ]
}

const applied = JSON.stringify({ application: 'applied', changed: true })
// dsh --profile acp runs with live reload disabled, so a plugin_manager
// change that has to outlive this process answers "restart-required".
const restartRequired = JSON.stringify({
    application: 'restart-required',
    changed: true,
    restartReason: 'no-hmr',
    nextStep: 'Tell the user to restart DSH to apply this change.'
})

describe('DshReloadGate', () => {
    it('asks for a reload when the profile differs from what the child was started with', async () => {
        const { read, wait, gate } = gateOver('profile-v1')

        // Before any child was started there is nothing to compare against.
        expect(await gate.needsReload()).toBe(false)
        expect(read).not.toHaveBeenCalled()

        await gate.armBeforeSpawn()
        expect(await gate.needsReload()).toBe(false) // unchanged

        nextRead(read, 'profile-v2') // a gateway route was edited on disk
        nextRead(read, 'profile-v2') // and it is still there a moment later
        expect(await gate.needsReload()).toBe(true)
    })

    it('stops asking once the replacement child is armed against the changed profile', async () => {
        const { read, wait, gate } = gateOver('profile-v1')

        await gate.armBeforeSpawn()
        nextRead(read, 'profile-v2')
        nextRead(read, 'profile-v2')
        expect(await gate.needsReload()).toBe(true)

        // The launcher replaced the child: arm against what is on disk now.
        await gate.armBeforeSpawn()
        expect(await gate.needsReload()).toBe(false)
        expect(await gate.needsReload()).toBe(false) // and stays quiet
    })

    it('reads the profile at dispatch time, not only around the spawn', async () => {
        const { read, wait, gate } = gateOver('profile-v1')
        await gate.armBeforeSpawn()

        expect(await gate.needsReload()).toBe(false)
        nextRead(read, 'profile-v3') // the profile changes between two messages
        nextRead(read, 'profile-v3')
        expect(await gate.needsReload()).toBe(true)
    })

    it('waits for a profile that is still being written', async () => {
        // A message can arrive while an editor or a package manager is in
        // the middle of writing: the first read sees a half-written state,
        // the next one the finished file.
        const { wait, gate } = gateOver('profile-v1', 'half-written', 'profile-v2', 'profile-v2')
        await gate.armBeforeSpawn()
        expect(await gate.needsReload()).toBe(true)
        expect(wait).toHaveBeenCalledTimes(2)
        expect(wait).toHaveBeenCalledWith(PROFILE_SETTLE_MS)
    })

    it('returns the stable generation, not the first fingerprint seen during a lockless write', async () => {
        const { gate, read, wait } = gateOver('profile-v1', 'partial', 'profile-v2', 'profile-v2', 'later-edit')
        await gate.armBeforeSpawn()
        const candidate = await gate.getCandidate()
        expect(candidate).toBe('profile-v2')
        expect(wait).toHaveBeenCalledTimes(2)
        expect(read).toHaveBeenCalledTimes(4) // no extra read to identify the candidate

        gate.noteSpawned(candidate)
        expect(await gate.getCandidate()).toBe('later-edit')
    })

    it('does not return a candidate when a writer takes the lock during settling', async () => {
        const { gate } = gateOver('profile-v1', 'profile-v2', null)
        await gate.armBeforeSpawn()
        expect(await gate.getCandidate()).toBeNull()
    })

    it('backs off the failed generation, but tries subsequent generations immediately', async () => {
        let now = 0
        let fingerprint = 'profile-v1'
        const wait = vi.fn(async () => {})
        const gate = new DshReloadGate({ readFingerprint: async () => fingerprint, wait, now: () => now })
        await gate.armBeforeSpawn()
        fingerprint = 'profile-v2'
        expect(await gate.getCandidate()).toBe('profile-v2')
        gate.noteCandidateFailure(fingerprint)
        expect(gate.isCandidateCoolingDown(fingerprint)).toBe(true)
        wait.mockClear()
        expect(await gate.needsReload()).toBe(false)
        expect(wait).not.toHaveBeenCalled()

        fingerprint = 'profile-v3'
        expect(gate.isCandidateCoolingDown(fingerprint)).toBe(false)
        expect(await gate.getCandidate()).toBe('profile-v3')
        gate.noteSpawned(fingerprint)
        expect(gate.isCandidateCoolingDown('profile-v2')).toBe(true)
        fingerprint = 'profile-v2'
        now += 4_999
        expect(await gate.getCandidate()).toBeNull()
        now += 1
        expect(await gate.getCandidate()).toBe('profile-v2')
    })

    it('increases repeated failure backoff to a limit, and resets it on a successful spawn', () => {
        let now = 0
        const gate = new DshReloadGate({ now: () => now })
        for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
            gate.noteCandidateFailure('profile-v2')
            now += delay - 1
            expect(gate.isCandidateCoolingDown('profile-v2')).toBe(true)
            now += 1
            expect(gate.isCandidateCoolingDown('profile-v2')).toBe(false)
        }
        gate.noteCandidateFailure('profile-v2')
        gate.noteSpawned('profile-v2')
        expect(gate.isCandidateCoolingDown('profile-v2')).toBe(false)
        gate.noteCandidateFailure('profile-v2')
        now += 5_000
        expect(gate.isCandidateCoolingDown('profile-v2')).toBe(false)
    })

    it('respects a failure recorded by another caller during settling', async () => {
        let fingerprint = 'profile-v1'
        const gate = new DshReloadGate({
            readFingerprint: async () => fingerprint,
            wait: async () => { gate.noteCandidateFailure('profile-v2') },
            now: () => 0,
        })
        await gate.armBeforeSpawn()
        fingerprint = 'profile-v2'
        expect(await gate.getCandidate()).toBeNull()
    })

    it('ignores a profile that only blipped', async () => {
        const { wait, gate } = gateOver('profile-v1', 'half-written', 'profile-v1')
        await gate.armBeforeSpawn()
        expect(await gate.needsReload()).toBe(false)
        // It took two looks to be sure: back to the original, then still there.
        expect(wait).toHaveBeenCalledTimes(2)
    })

    it('defers when the profile never holds still', async () => {
        const { wait, gate } = gateOver('profile-v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8')
        await gate.armBeforeSpawn()
        expect(await gate.needsReload()).toBe(false)
        expect(wait).toHaveBeenCalledTimes(PROFILE_SETTLE_ROUNDS)
    })

    it('defers while the installer owns the profile even after a restart-required result', async () => {
        const { wait, gate } = gateOver('profile-v1', null, 'profile-v2')
        await gate.armBeforeSpawn()
        for (const message of pluginChange('call-1', restartRequired)) gate.observeAgentMessage(message)
        expect(await gate.needsReload()).toBe(false)
        expect(wait).not.toHaveBeenCalled()
        expect(await gate.needsReload()).toBe(true)
    })

    it('does not ask when dsh reports the change as applied to the running process', async () => {
        // Only a dsh with live reload enabled answers "applied" — it already
        // loaded the change, so replacing the child would cost the session
        // its process for nothing.
        const { gate } = gateOver('profile-v1')
        await gate.armBeforeSpawn()
        for (const message of pluginChange('call-1', applied)) gate.observeAgentMessage(message)
        expect(await gate.needsReload()).toBe(false)
    })

    it('does not ask when dsh reports the change as cancelled, failed or overridden', async () => {
        for (const application of ['cancelled', 'failed', 'overridden']) {
            const { gate } = gateOver('profile-v1')
            await gate.armBeforeSpawn()
            for (const message of pluginChange(`call-${application}`, JSON.stringify({ application, changed: false }))) {
                gate.observeAgentMessage(message)
            }
            expect(await gate.needsReload()).toBe(false)
        }
    })

    it('asks once, for the message after a restart-required result', async () => {
        const { gate } = gateOver('profile-v1')
        await gate.armBeforeSpawn()
        for (const message of pluginChange('call-1', restartRequired)) gate.observeAgentMessage(message)

        expect(await gate.needsReload()).toBe(true) // the next message replaces the child first
        gate.noteSpawned() // the launcher did
        expect(await gate.needsReload()).toBe(false)
    })

    it('forgets results the replaced child still had in flight', async () => {
        const { gate } = gateOver('profile-v1')
        await gate.armBeforeSpawn()
        gate.observeAgentMessage(pluginChange('call-1', restartRequired)[0])
        gate.noteSpawned() // the old child died before its result arrived
        for (const message of pluginChange('call-1', restartRequired).slice(1)) gate.observeAgentMessage(message)
        expect(await gate.needsReload()).toBe(false)
    })
})
