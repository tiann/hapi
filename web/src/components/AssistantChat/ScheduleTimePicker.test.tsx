import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ScheduleTimePicker, type ScheduleQuotaSource } from './ScheduleTimePicker'

const getMachineAgentQuotas = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getMachineAgentQuotas } })
}))

function renderPicker(quotaSource?: ScheduleQuotaSource) {
    const onSchedule = vi.fn()
    const onClose = vi.fn()
    const onParentKeyDown = vi.fn()
    render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <div onKeyDown={onParentKeyDown}>
                    <ScheduleTimePicker
                        anchorRef={{ current: document.createElement('button') }}
                        onSchedule={onSchedule}
                        onClose={onClose}
                        quotaSource={quotaSource}
                    />
                </div>
            </I18nProvider>
        </QueryClientProvider>
    )
    return { onSchedule, onClose, onParentKeyDown }
}

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

describe('ScheduleTimePicker interactions', () => {
    it('submits the prefilled custom time when Enter is pressed', () => {
        const { onSchedule, onClose, onParentKeyDown } = renderPicker()
        const input = screen.getByLabelText<HTMLInputElement>('Custom time')

        expect(screen.queryByText('After limit reset')).toBeNull()
        expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
        expect(onParentKeyDown).not.toHaveBeenCalled()

        const { ms } = onSchedule.mock.calls[0]![0]
        expect(ms).toBe(new Date(input.value).getTime())
        expect(Math.abs(ms - Date.now() - 60 * 60_000)).toBeLessThanOrEqual(31 * 60_000)
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it("waits for the reading, then schedules 1 to 5 minutes after the model's own limit resets", async () => {
        const hour = 60 * 60_000
        const resetsAt = Date.now() + 50 * hour
        const bucket = (id: string, window: string, usedPercent: number, reset: number, group: string | null = null) =>
            ({ id: `claude-${id}`, label: id, group, window, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: reset })
        let finishReading = (_reading: unknown) => {}
        getMachineAgentQuotas.mockReturnValue(new Promise((resolve) => { finishReading = resolve }))
        const { onSchedule } = renderPicker({ machineId: 'm1', agentFlavor: 'claude', model: 'claude-opus-5-6' })
        const option = screen.getByRole<HTMLButtonElement>('button', { name: /After limit reset/ })
        expect(option.disabled).toBe(true)

        finishReading({
            fetchedAt: 0,
            accounts: [{
                agent: 'claude',
                available: true,
                status: 'ok',
                updatedAt: 0,
                buckets: [
                    bucket('seven_day_sonnet', 'weekly', 100, resetsAt + 9 * hour, 'sonnet'),
                    bucket('five_hour', '5h', 100, Date.now() + 2 * hour),
                    bucket('seven_day', 'weekly', 60, resetsAt - hour),
                    bucket('seven_day_opus', 'weekly', 100, resetsAt, 'opus'),
                ],
            }],
        })
        await waitFor(() => expect(option.disabled).toBe(false))
        fireEvent.click(option)

        const { ms } = onSchedule.mock.calls[0]![0]
        expect(ms - resetsAt).toBeGreaterThanOrEqual(60_000)
        expect(ms - resetsAt).toBeLessThanOrEqual(5 * 60_000)

        // The panel stayed open until that time passed: nothing is scheduled and the option goes away.
        vi.spyOn(Date, 'now').mockReturnValue(ms + 1000)
        fireEvent.click(option)
        expect(onSchedule).toHaveBeenCalledTimes(1)
        expect(screen.queryByText('After limit reset')).toBeNull()
    })
})
