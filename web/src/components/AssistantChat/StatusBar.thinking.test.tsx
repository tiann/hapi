import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { HubClock } from '@/lib/hubClock'
import { StatusBar } from './StatusBar'

const hub = vi.hoisted(() => ({ clock: undefined as HubClock | undefined }))
vi.mock('@/lib/app-context', async (original) => ({ ...await original<object>(), useHubClock: () => hub.clock }))

afterEach(() => {
    cleanup()
    vi.useRealTimers()
    hub.clock = undefined
})

function renderBar(workingLabel: string | null) {
    return render(
        <I18nProvider>
            <StatusBar active thinking agentState={null} workingLabel={workingLabel} activeTurnStartedAt={1_000} />
        </I18nProvider>
    ).container
}

describe('StatusBar working label', () => {
    it('counts the turn up where the label asks for elapsed time', () => {
        vi.useFakeTimers({ now: 10_000 })
        const bar = renderBar('Working ({elapsed})')
        expect(bar.textContent).toBe('Working (9s)')
        act(() => { vi.advanceTimersByTime(56_000) })
        expect(bar.textContent).toBe('Working (1m 5s)')
    })

    it('keeps both parentheses with the timer outside the truncating title', () => {
        vi.useFakeTimers({ now: 10_000 })
        const bar = renderBar('Checking {elapsed} formatting ({elapsed})')
        const title = bar.querySelector('[title="Checking {elapsed} formatting"]')
        expect(title?.textContent).toBe('Checking {elapsed} formatting')
        expect(title?.nextElementSibling?.textContent).toBe(' (9s)')
    })

    it('counts on the hub clock when the phone clock is behind', () => {
        vi.useFakeTimers({ now: 0 })
        hub.clock = new HubClock()
        hub.clock.observe(13_000)
        expect(renderBar('Working ({elapsed})').textContent).toBe('Working (12s)')
    })

    it('runs no timer when the label has no elapsed time', () => {
        vi.useFakeTimers({ now: 10_000 })
        expect(renderBar('Working').textContent).toBe('Working')
        expect(vi.getTimerCount()).toBe(0)
    })
})
