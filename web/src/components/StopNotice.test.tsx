import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StopPhase } from '@/hooks/useStopSession'
import { stopNoticeFor } from './StopNotice'

const t = (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key)
const actions = { force: vi.fn(), retry: vi.fn(), send: vi.fn() }
const view = (phase: StopPhase, parkedCount = 0) => stopNoticeFor({ phase, parkedCount }, actions, t)

describe('the notice of a stop', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each([
        ['stopping', 'stopNotice.stopping', 'stopNotice.stoppingBody', 'stopNotice.force', 'force', null],
        ['forcing', 'stopNotice.forcing', '', undefined, undefined, null],
        ['failed', 'stopNotice.failed', '', 'stopNotice.retry', 'retry', null],
    ] as const)('while the session is %s it says so, stays up, and offers what there is to do', (phase, title, body, label, handler, durationMs) => {
        const notice = view(phase)
        expect(notice.title).toBe(title)
        expect(notice.body).toBe(body)
        expect(notice.durationMs).toBe(durationMs)
        if (label === undefined) {
            expect(notice.action).toBeUndefined()
            return
        }
        expect(notice.action?.label).toBe(label)
        notice.action?.onClick()
        expect(actions[handler]).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['stopped', 'stopNotice.stopped', '', 2_000],
        ['forced', 'stopNotice.forced', 'stopNotice.forcedBody', 8_000],
        ['detached', 'stopNotice.detached', 'stopNotice.detachedBody', 8_000],
    ] as const)('once the session is %s it says so and goes by itself when nothing is left to send', (phase, title, body, durationMs) => {
        expect(view(phase)).toEqual({ title, body, durationMs })
    })

    it.each(['stopped', 'forced', 'detached'] as const)('after a %s with messages parked in the queue it says how many, offers to send them, and stays', (phase) => {
        const notice = view(phase, 2)
        expect(notice.title).toBe(`stopNotice.${phase}`)
        expect(notice.body).toContain('stopNotice.stoppedParked:{"count":2}')
        expect(notice.action?.label).toBe('stopNotice.send')
        expect(notice.durationMs).toBeNull()
        notice.action?.onClick()
        expect(actions.send).toHaveBeenCalledTimes(1)
    })

    it('does not offer to send while the stop is under way, however many are parked', () => {
        expect(view('stopping', 3).action?.label).toBe('stopNotice.force')
        expect(view('forcing', 3).action).toBeUndefined()
        expect(view('failed', 3).action?.label).toBe('stopNotice.retry')
    })
})
