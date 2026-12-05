import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { ForceStopResponse } from '@hapi/protocol/schemas'
import { FORCE_STOP_DEADLINE_MS, STOP_FORCE_AFTER_MS, stopIsOver, useStopSession, type UseStopSessionInput } from './useStopSession'

type Toast = { key?: string; title: string; body: string; action?: { label: string; onClick: () => void }; durationMs: number | null }

const mocks = vi.hoisted(() => ({
    addToast: vi.fn(),
    dismissToast: vi.fn(),
    toasts: [] as Toast[],
    /** The key translated, with what was put into it. */
    translate: vi.fn((key: string, params?: Record<string, string | number>) => (
        params ? `${key}:${JSON.stringify(params)}` : key
    )),
}))

vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: mocks.translate }) }))
vi.mock('@/lib/toast-context', () => ({
    useOptionalToast: () => ({ toasts: mocks.toasts, addToast: mocks.addToast, dismissToast: mocks.dismissToast }),
}))

const abortFailsWith = (status: number, code: string) => {
    const api = { abortSession: vi.fn(), forceStopSession: vi.fn() } as unknown as ApiClient
    vi.mocked(api.abortSession).mockRejectedValue(new ApiError(`HTTP ${status}`, status, code))
    return api
}
const stopped: ForceStopResponse = { ok: true, outcome: 'aborted' }

/** What the hub says of the session as the test goes on: `running` is its word for whether the turn is on. */
function setup(overrides: Partial<UseStopSessionInput> = {}, apiOverride?: ApiClient) {
    const api = apiOverride ?? {
        abortSession: vi.fn().mockResolvedValue(undefined),
        forceStopSession: vi.fn().mockResolvedValue(stopped),
    } as unknown as ApiClient
    const sendParked = vi.fn().mockResolvedValue(undefined)
    const onAborted = vi.fn()
    const view = renderHook((props: Partial<UseStopSessionInput>) => useStopSession({
        api,
        sessionId: 'session-1',
        running: true,
        canKill: true,
        parkedCount: 0,
        sendParked,
        onAborted,
        ...props,
    }), { initialProps: overrides })
    /** The session as the hub reports it next; what the test began with stays. */
    const rerender = (props: Partial<UseStopSessionInput>) => act(() => { view.rerender({ ...overrides, ...props }) })
    /** Let the hub's answers land. */
    const settled = async () => { await act(async () => {}) }
    /** Let time pass, with what it sets off. */
    const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
    return { ...view, api, sendParked, onAborted, rerender, settled, pass }
}

/** The notice as last put up. */
const notice = (): Toast | undefined => mocks.addToast.mock.calls.at(-1)?.[0] as Toast | undefined
const noticesFor = () => mocks.addToast.mock.calls.map((call) => (call[0] as Toast).title)

describe('useStopSession', () => {
    beforeEach(() => {
        mocks.addToast.mockReset()
        mocks.dismissToast.mockReset()
        mocks.toasts = []
        vi.useFakeTimers()
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('the notice is up at once, before the hub has answered, and says Stop again does nothing', async () => {
        let answer!: () => void
        const api = { abortSession: vi.fn(() => new Promise<void>((resolve) => { answer = resolve })), forceStopSession: vi.fn() } as unknown as ApiClient
        const h = setup({}, api)
        expect(h.result.current.phase).toBeNull()
        expect(mocks.addToast).not.toHaveBeenCalled()

        act(() => { h.result.current.stop() })
        expect(h.result.current.phase).toBe('stopping')
        expect(h.result.current.busy).toBe(true)
        expect(notice()).toMatchObject({
            key: 'stop:session-1',
            title: 'stopNotice.stopping',
            body: 'stopNotice.stoppingBody',
            action: { label: 'stopNotice.force' },
            durationMs: null,
        })
        act(() => { h.result.current.stop() })
        expect(api.abortSession).toHaveBeenCalledTimes(1)

        // The hub took the abort. That alone does not make the session stopped.
        await act(async () => { answer() })
        expect(h.onAborted).toHaveBeenCalledTimes(1)
        expect(h.result.current.phase).toBe('stopping')
        expect(api.forceStopSession).not.toHaveBeenCalled()
    })

    it('is stopped when the hub says the turn is over, and the notice goes by itself', async () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
        expect(h.result.current.busy).toBe(false)
        expect(h.result.current.parkedAtOnce).toBe(true)
        expect(notice()).toMatchObject({ title: 'stopNotice.stopped', body: '', durationMs: 2_000 })
        expect(vi.mocked(h.api.forceStopSession)).not.toHaveBeenCalled()
    })

    it('five seconds on, an agent still running is made to stop', async () => {
        let answer!: (response: ForceStopResponse) => void
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>((resolve) => { answer = resolve })),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS - 1)
        expect(h.result.current.phase).toBe('stopping')
        await h.pass(1)
        expect(h.result.current.phase).toBe('forcing')
        expect(notice()).toMatchObject({ title: 'stopNotice.forcing', durationMs: null })
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledWith('session-1', { kill: true })
        expect(h.result.current.busy).toBe(true)

        await act(async () => { answer({ ok: true, outcome: 'killed' }) })
        await h.settled()
        expect(h.result.current.phase).toBe('forced')
        expect(notice()).toMatchObject({
            title: 'stopNotice.forced',
            body: 'stopNotice.forcedBody',
            durationMs: 8_000,
        })
    })

    it('the process is ended only on the word that the session can be resumed', async () => {
        const h = setup({ canKill: false })
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledWith('session-1', { kill: false })
    })

    it('an abort nothing took has the hub end the process at once, without the five seconds', async () => {
        for (const [status, code] of [[503, 'rpc_target_missing'], [503, 'engine_unresponsive']] as const) {
            const api = abortFailsWith(status, code)
            vi.mocked(api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'killed' })
            const h = setup({}, api)
            act(() => { h.result.current.stop() })
            await h.settled()
            expect(h.result.current.phase).toBe('forced')
            expect(api.forceStopSession).toHaveBeenCalledTimes(1)
            h.unmount()
        }
    })

    it('a session the hub already calls inactive is stopped', async () => {
        const api = abortFailsWith(409, 'session_inactive')
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('stopped')
        expect(api.forceStopSession).not.toHaveBeenCalled()
    })

    it('the notice\'s "force" ends the process now', () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        act(() => { h.result.current.force() })
        expect(h.result.current.phase).toBe('forcing')
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
        // …once, however many times it is pressed
        act(() => { h.result.current.force() })
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['already-idle', 'stopped', 2_000], ['aborted', 'stopped', 2_000], ['killed', 'forced', 8_000], ['detached', 'detached', 8_000],
    ] as const)('the hub\'s "%s" is shown as %s', async (outcome, phase, durationMs) => {
        const h = setup()
        vi.mocked(h.api.forceStopSession).mockResolvedValue({ ok: true, outcome })
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe(phase)
        expect(notice()).toMatchObject({ title: `stopNotice.${phase}`, body: expect.any(String), durationMs })
        expect(stopIsOver(phase)).toBe(true)
        expect(h.result.current.parkedAtOnce).toBe(true)
        expect(h.result.current.busy).toBe(false)
    })

    it.each([
        ['already-idle', 'stopped'], ['aborted', 'stopped'], ['killed', 'forced'], ['detached', 'detached'],
    ] as const)('the hub\'s "%s" is shown as %s, with what is parked in the queue', async (outcome, phase) => {
        const h = setup({ parkedCount: 2 })
        vi.mocked(h.api.forceStopSession).mockResolvedValue({ ok: true, outcome })
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe(phase)
        expect(notice()).toMatchObject({
            title: `stopNotice.${phase}`,
            body: expect.stringContaining('stopNotice.stoppedParked:{"count":2}'),
            action: { label: 'stopNotice.send' },
            durationMs: null,
        })
        expect(h.result.current.parkedAtOnce).toBe(true)
    })

    it('"send" sends what is parked and closes the notice', async () => {
        const h = setup({ parkedCount: 1 })
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(notice()?.action?.label).toBe('stopNotice.send')
        act(() => { notice()?.action?.onClick() })
        expect(h.sendParked).toHaveBeenCalledTimes(1)
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })

    it('an answer the hub should not give is a stop that failed, not a stop left hanging', async () => {
        const h = setup()
        vi.mocked(h.api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'nonsense' } as unknown as ForceStopResponse)
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
    })

    it('keeps the notice when its own Force stop is pressed, though a toast takes itself down as its button is pressed', async () => {
        let answer!: (response: ForceStopResponse) => void
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>((resolve) => { answer = resolve })),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        // The notice is up.
        mocks.toasts = [{ key: 'stop:session-1', title: 'stopNotice.stopping', body: '', durationMs: null }]
        h.rerender({})
        await act(async () => {
            // What the toast does around its button: down first, then the press.
            mocks.toasts = []
            h.result.current.force()
        })
        expect(h.result.current.phase).toBe('forcing')
        expect(notice()?.title).toBe('stopNotice.forcing')
        await act(async () => { answer({ ok: true, outcome: 'killed' }) })
        expect(h.result.current.phase).toBe('forced')
        expect(notice()?.title).toBe('stopNotice.forced')
    })

    it('a stop the hub could not make is said, and can be asked for again', async () => {
        const h = setup()
        vi.mocked(h.api.forceStopSession).mockRejectedValueOnce(new Error('hub gone'))
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(h.result.current.busy).toBe(false)
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', action: { label: 'stopNotice.retry' }, durationMs: null })
        expect(h.result.current.parkedAtOnce).toBe(false)

        act(() => { h.result.current.retry() })
        expect(h.result.current.phase).toBe('forcing')
        await h.settled()
        expect(h.result.current.phase).toBe('stopped')
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(2)
    })

    it('a hub that does not answer in time is a failed stop', async () => {
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>(() => {})),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.pass(FORCE_STOP_DEADLINE_MS - 1)
        expect(h.result.current.phase).toBe('forcing')
        await h.pass(1)
        expect(h.result.current.phase).toBe('failed')
    })

    it('a session that stopped after all is not left as one that could not be stopped', async () => {
        const api = abortFailsWith(503, 'rpc_target_missing')
        vi.mocked(api.forceStopSession).mockRejectedValue(new Error('hub gone'))
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
    })

    it('a stop that could only be marked here keeps its notice when the turn comes back, and stops parking rows', async () => {
        const api = abortFailsWith(503, 'rpc_target_missing')
        vi.mocked(api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'detached' })
        const h = setup({ parkedCount: 1 }, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('detached')
        expect(h.result.current.parkedAtOnce).toBe(true)
        mocks.dismissToast.mockClear()
        // The machine answered with the turn still on, and the hub showed the session stopped for a moment.
        h.rerender({ running: false })
        h.rerender({ running: true })
        expect(h.result.current.phase).toBe('detached')
        expect(h.result.current.parkedAtOnce).toBe(false)
        expect(h.result.current.busy).toBe(false)
        expect(mocks.dismissToast).not.toHaveBeenCalled()
        // The user tries again: a new stop, and its notice.
        act(() => { h.result.current.stop() })
        expect(h.result.current.phase).toBe('stopping')
        expect(notice()?.title).toBe('stopNotice.stopping')
    })

    it('the notice of a stopped session is over once the agent works again', async () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
        mocks.dismissToast.mockClear()
        h.rerender({ running: true })
        expect(h.result.current.phase).toBeNull()
        expect(h.result.current.parkedAtOnce).toBe(false)
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })

    it('a notice closed from the toast stays closed for the rest of that stop', async () => {
        const h = setup({ parkedCount: 1 })
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(noticesFor()).toContain('stopNotice.stopped')
        // Up, and closed by the user
        mocks.toasts = [{ key: 'stop:session-1', title: 'stopNotice.stopped', body: '', durationMs: null }]
        h.rerender({ running: false })
        mocks.toasts = []
        mocks.addToast.mockClear()
        h.rerender({ parkedCount: 3 })
        expect(mocks.addToast).not.toHaveBeenCalled()

        // The next stop is a new notice
        mocks.toasts = []
        h.rerender({ running: true })
        act(() => { h.result.current.stop() })
        expect(notice()?.title).toBe('stopNotice.stopping')
        h.unmount()
    })

    it('but a stop that fails after its notice was closed is still said', async () => {
        let answer!: () => void
        const api = {
            abortSession: vi.fn(() => new Promise<void>((resolve, reject) => { answer = () => reject(new ApiError('HTTP 503', 503, 'rpc_target_missing')) })),
            forceStopSession: vi.fn().mockRejectedValue(new Error('hub gone')),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        // The notice is up, and the user closes it while the abort is still out.
        mocks.toasts = [{ key: 'stop:session-1', title: 'stopNotice.stopping', body: '', durationMs: null }]
        h.rerender({})
        mocks.toasts = []
        mocks.addToast.mockClear()
        h.rerender({})
        expect(mocks.addToast).not.toHaveBeenCalled()
        // The abort is refused and the forced stop fails: that is said, with the way to try again.
        await act(async () => { answer() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', action: { label: 'stopNotice.retry' } })
    })

    it('with nothing to ask, the stop is failed at once', async () => {
        const h = setup({ api: null })
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(notice()?.title).toBe('stopNotice.failed')
    })

    it('the notice goes with the view; the stop itself is not held up by that', () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        h.unmount()
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })
})
