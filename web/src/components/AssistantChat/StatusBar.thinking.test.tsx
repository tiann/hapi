import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { StatusBar } from './StatusBar'

afterEach(() => {
    cleanup()
    vi.useRealTimers()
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

    it('runs no timer when the label has no elapsed time', () => {
        vi.useFakeTimers({ now: 10_000 })
        expect(renderBar('Working').textContent).toBe('Working')
        expect(vi.getTimerCount()).toBe(0)
    })
})
