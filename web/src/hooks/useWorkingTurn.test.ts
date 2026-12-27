import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useWorkingTurn } from './useWorkingTurn'

afterEach(() => { vi.useRealTimers() })

function renderTurn(thinking: boolean, startedAt: number | null) {
    return renderHook((props: { thinking: boolean; startedAt: number | null }) => useWorkingTurn(props.thinking, props.startedAt), {
        initialProps: { thinking, startedAt }
    })
}

describe('useWorkingTurn', () => {
    it('counts a turn typed in the terminal from when the page saw it begin', () => {
        vi.useFakeTimers({ now: 5_000 })
        const { result, rerender } = renderTurn(false, null)
        rerender({ thinking: true, startedAt: null })
        expect(result.current).toEqual({ startedAt: 5_000, wordSeed: 5_000 })
        vi.setSystemTime(9_000)
        rerender({ thinking: false, startedAt: null })
        expect(result.current.startedAt).toBeNull()
        rerender({ thinking: true, startedAt: null })
        expect(result.current).toEqual({ startedAt: 9_000, wordSeed: 9_000 })
    })

    it('uses the hub start, and keeps the word when that start moves', () => {
        const { result, rerender } = renderTurn(false, null)
        rerender({ thinking: true, startedAt: 100 })
        rerender({ thinking: true, startedAt: 300 })
        expect(result.current).toEqual({ startedAt: 300, wordSeed: 100 })
    })

    it('has no start for a terminal turn that was already running', () => {
        expect(renderTurn(true, null).result.current.startedAt).toBeNull()
    })
})
