import { describe, expect, it } from 'vitest'
import {
    computeSchedulePickerPlacement,
    nextLimitResetAt,
    validateSpecificDatetime
} from './ScheduleTimePicker'

describe('nextLimitResetAt', () => {
    const now = 1_700_000_000_000
    const bucket = (remainingPercent: number, resetsAt: number | null) => ({
        id: 'b', label: 'b', usedPercent: 100 - remainingPercent, remainingPercent, resetsAt,
    })

    it.each([
        ['none used up: the next reset', [bucket(40, now + 10), bucket(60, now + 90)], now + 10],
        ['one used up: that one', [bucket(40, now + 10), bucket(0, now + 90)], now + 90],
        ['both used up: the later reset', [bucket(0, now + 10), bucket(0, now + 90)], now + 90],
        ['used up with an unknown reset: unknown', [bucket(0, null), bucket(60, now + 90)], null],
        ['a reset already passed: ignored', [bucket(0, now - 1), bucket(60, now + 90)], now + 90],
        ['no quota data: unknown', [], null],
    ])('%s', (_name, buckets, expected) => {
        expect(nextLimitResetAt(buckets, now)).toBe(expected)
    })
})

describe('validateSpecificDatetime', () => {
    it('returns null for a future datetime within 7 days', () => {
        const now = Date.now()
        const future = now + 60 * 60 * 1000 // 1 hour from now
        expect(validateSpecificDatetime(future, now)).toBeNull()
    })

    it('returns error key for a past datetime', () => {
        const now = Date.now()
        const past = now - 60 * 1000
        expect(validateSpecificDatetime(past, now)).toBe('scheduleErrorPast')
    })

    it('returns error key for a datetime beyond 7 days', () => {
        const now = Date.now()
        const tooFar = now + 8 * 24 * 60 * 60 * 1000
        expect(validateSpecificDatetime(tooFar, now)).toBe('scheduleErrorTooFar')
    })

    it('returns null for datetime exactly at now + 1s (boundary)', () => {
        const now = Date.now()
        const boundary = now + 1000
        expect(validateSpecificDatetime(boundary, now)).toBeNull()
    })

    // #9: 30-second grace period — datetime-local minute resolution means the
    // selected minute can become "in the past" by the time the user clicks.
    it('#9 grace period: returns null for datetime up to 30s in the past (click delay)', () => {
        const now = Date.now()
        const slightlyPast = now - 29_000 // 29 seconds ago — within grace
        expect(validateSpecificDatetime(slightlyPast, now)).toBeNull()
    })

    it('#9 grace period: returns error for datetime more than 30s in the past', () => {
        const now = Date.now()
        const tooOld = now - 31_000 // 31 seconds ago — beyond grace
        expect(validateSpecificDatetime(tooOld, now)).toBe('scheduleErrorPast')
    })
})

describe('computeSchedulePickerPlacement', () => {
    const panel = { panelWidth: 288, panelHeight: 180 }

    it('clamps left edge when the anchor is near the mobile viewport right side', () => {
        const placement = computeSchedulePickerPlacement({
            anchor: { top: 500, right: 368, bottom: 532, left: 336 },
            ...panel,
            viewport: { width: 375, height: 667 },
        })

        expect(placement.left).toBe(79)
        expect(placement.left + panel.panelWidth).toBeLessThanOrEqual(375 - 8)
    })

    it('opens above the anchor when there is enough room above', () => {
        const placement = computeSchedulePickerPlacement({
            anchor: { top: 500, right: 132, bottom: 532, left: 100 },
            ...panel,
            viewport: { width: 390, height: 700 },
        })

        expect(placement.placement).toBe('above')
        expect(placement.top).toBe(312)
        expect(placement.maxHeight).toBe(panel.panelHeight)
    })

    it('opens below the anchor when only below has enough room', () => {
        const placement = computeSchedulePickerPlacement({
            anchor: { top: 80, right: 132, bottom: 112, left: 100 },
            ...panel,
            viewport: { width: 390, height: 700 },
        })

        expect(placement.placement).toBe('below')
        expect(placement.top).toBe(120)
        expect(placement.maxHeight).toBe(panel.panelHeight)
    })

    it('uses the larger side with a constrained maxHeight when neither side fully fits', () => {
        const placement = computeSchedulePickerPlacement({
            anchor: { top: 140, right: 132, bottom: 172, left: 100 },
            panelWidth: 288,
            panelHeight: 260,
            viewport: { width: 390, height: 300 },
        })

        expect(placement.placement).toBe('above')
        expect(placement.top).toBe(8)
        expect(placement.maxHeight).toBe(124)
    })

    it('keeps placement inside an offset visual viewport', () => {
        const placement = computeSchedulePickerPlacement({
            anchor: { top: 260, right: 372, bottom: 292, left: 340 },
            ...panel,
            viewport: { width: 375, height: 500, offsetTop: 100, offsetLeft: 10 },
        })

        expect(placement.left).toBe(89)
        expect(placement.top).toBeGreaterThanOrEqual(108)
        expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(600 - 8)
    })
})
