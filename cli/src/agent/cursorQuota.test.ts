import { describe, expect, it } from 'vitest'
import { cursorQuotaBuckets } from './cursorQuota'

describe('cursorQuotaBuckets', () => {
    it('maps reported pools and the billing-cycle reset', () => {
        const buckets = cursorQuotaBuckets({
            billingCycleEnd: '1767225600000',
            planUsage: { limit: 2000, totalPercentUsed: 42.5, autoPercentUsed: 0, apiPercentUsed: 130 }
        })
        expect(buckets).toEqual([
            { id: 'included', label: 'Included plan usage', window: 'billing', usedPercent: 42.5, remainingPercent: 57.5, resetsAt: 1767225600000 },
            { id: 'auto', label: 'Auto', usedPercent: 0, remainingPercent: 100, resetsAt: 1767225600000 },
            { id: 'api', label: 'API', usedPercent: 100, remainingPercent: 0, resetsAt: 1767225600000 }
        ])
    })

    it('accepts ISO resets and skips missing pools', () => {
        expect(cursorQuotaBuckets({ billingCycleEnd: '2026-12-01T00:00:00Z', planUsage: { limit: '2000', totalPercentUsed: 1 } }))
            .toEqual([{ id: 'included', label: 'Included plan usage', window: 'billing', usedPercent: 1, remainingPercent: 99, resetsAt: Date.parse('2026-12-01T00:00:00Z') }])
        expect(cursorQuotaBuckets({})).toEqual([])
    })

    it('reports no pools for a plan without an included allowance', () => {
        expect(cursorQuotaBuckets({ planUsage: { totalPercentUsed: 0, autoPercentUsed: 0, apiPercentUsed: 0 } })).toEqual([])
        expect(cursorQuotaBuckets({ planUsage: { limit: 0, totalPercentUsed: 0 } })).toEqual([])
    })

    it('shows 0% for an allowance whose zero usage was omitted', () => {
        expect(cursorQuotaBuckets({ planUsage: { limit: 2000 } }).map(b => [b.id, b.usedPercent])).toEqual([['included', 0]])
    })

    it('derives included usage from spend when the percent is omitted', () => {
        expect(cursorQuotaBuckets({ planUsage: { limit: 2000, includedSpend: 1500 } })[0]?.usedPercent).toBe(75)
    })

    it('keeps reported usage from a unified plan without a limit', () => {
        expect(cursorQuotaBuckets({ planUsage: { totalPercentUsed: 12 } }).map(b => [b.id, b.usedPercent])).toEqual([['included', 12]])
    })
})
