import { describe, it, expect } from 'bun:test'
import { TerminalRegistry } from './terminalRegistry'

describe('TerminalRegistry onRemove', () => {
    it('fires onRemove when a terminal is removed', () => {
        const removed: string[] = []
        const reg = new TerminalRegistry({ idleTimeoutMs: 0, onRemove: (e) => removed.push(e.terminalId) })
        reg.register('t1', 's1', 'sock1', 'cli1')
        reg.remove('t1')
        expect(removed).toEqual(['t1'])
    })

    it('does NOT fire onRemove on a same-id reconnect re-register', () => {
        const removed: string[] = []
        const reg = new TerminalRegistry({ idleTimeoutMs: 0, onRemove: (e) => removed.push(e.terminalId) })
        reg.register('t1', 's1', 'sockA', 'cli1')
        // Reconnect: same terminalId + session, different web socket → the stale
        // entry is re-registered silently so the client keeps its scrollback.
        reg.register('t1', 's1', 'sockB', 'cli1')
        expect(removed).toEqual([])
    })

    it('detaches terminals on web disconnect without releasing their resources', () => {
        const removed: string[] = []
        const reg = new TerminalRegistry({ idleTimeoutMs: 0, onRemove: (e) => removed.push(e.terminalId) })
        reg.register('t1', 's1', 'sock1', 'cli1')
        reg.register('t2', 's1', 'sock1', 'cli1')
        reg.detachBySocket('sock1')
        expect(removed).toEqual([])
        expect(reg.countForSocket('sock1')).toBe(0)
        expect(reg.get('t1')).not.toBeNull()
        expect(reg.get('t2')).not.toBeNull()
    })

    it('fires onRemove for every terminal dropped on CLI disconnect', () => {
        const removed: string[] = []
        const reg = new TerminalRegistry({ idleTimeoutMs: 0, onRemove: (e) => removed.push(e.terminalId) })
        reg.register('t1', 's1', 'sock1', 'cli1')
        reg.removeByCliSocket('cli1')
        expect(removed).toEqual(['t1'])
    })

    it('fires onRemove when a terminal is reaped for inactivity', async () => {
        const removed: string[] = []
        const reg = new TerminalRegistry({ idleTimeoutMs: 10, onRemove: (e) => removed.push(e.terminalId) })
        reg.register('t1', 's1', 'sock1', 'cli1')
        await new Promise((r) => setTimeout(r, 40))
        expect(removed).toEqual(['t1'])
    })

    it('keeps terminals alive across CLI disconnect grace period and reattaches surviving terminals', async () => {
        const removed: string[] = []
        const graceExpired: string[] = []
        const reg = new TerminalRegistry({
            idleTimeoutMs: 0,
            cliGraceTimeoutMs: 50,
            onRemove: (e) => removed.push(e.terminalId),
            onCliGraceExpired: (e) => graceExpired.push(e.terminalId)
        })
        reg.register('t1', 's1', 'sock1', 'cli1')
        reg.register('t2', 's1', 'sock1', 'cli1')

        reg.detachByCliSocket('cli1')
        expect(removed).toEqual([])
        expect(reg.get('t1')?.cliDetached).toBe(true)
        expect(reg.get('t2')?.cliDetached).toBe(true)

        // CLI reconnects before grace period expires with t1 still alive, t2 gone.
        const { reattached, expired } = reg.reattachBySession('s1', 'cli2', new Set(['t1']))
        expect(reattached.map((e) => e.terminalId)).toEqual(['t1'])
        expect(expired.map((e) => e.terminalId)).toEqual(['t2'])
        expect(reg.get('t1')?.cliSocketId).toBe('cli2')
        expect(reg.get('t1')?.cliDetached).toBe(false)
        expect(reg.get('t2')).toBeNull()
        expect(removed).toEqual(['t2'])

        // Wait past original grace window: reattached t1 must stay alive.
        await new Promise((r) => setTimeout(r, 80))
        expect(reg.get('t1')).not.toBeNull()
        expect(graceExpired).toEqual([])

        // Detach again and let grace expire without reconnect.
        reg.detachByCliSocket('cli2')
        await new Promise((r) => setTimeout(r, 80))
        expect(reg.get('t1')).toBeNull()
        expect(graceExpired).toEqual(['t1'])
        expect(removed).toEqual(['t2', 't1'])
    })
})
