import { describe, expect, it } from 'vitest'
import { dshQuestionOutcomeFromAnswer } from './dshQuestionAnswers'

const input = {
    questions: [
        { id: 'route', options: [{ label: ' Stable ' }, { label: 'Canary' }] },
        { id: 'extras', options: [{ label: 'Logs' }, { label: 'Diff' }], multiSelect: true }
    ]
}

describe('dshQuestionOutcomeFromAnswer', () => {
    it('maps an index-keyed answer to the original option label and native ids', () => {
        expect(dshQuestionOutcomeFromAnswer(input, { decision: 'approved', answers: { '0': ['Stable'] } })).toEqual({
            status: 'answered',
            answers: [{ id: 'route', selected: [' Stable '] }, { id: 'extras', selected: [] }]
        })
    })

    it('uses Other instead of a single choice and alongside multiple choices', () => {
        expect(dshQuestionOutcomeFromAnswer(input, {
            decision: 'approved',
            answers: { '0': ['Canary', 'Private preview'], '1': ['Logs', 'Diff', 'Logs', 'Also the changelog'] }
        })).toEqual({
            status: 'answered',
            answers: [
                { id: 'route', selected: [], custom: 'Private preview' },
                { id: 'extras', selected: ['Logs', 'Diff'], custom: 'Also the changelog' }
            ]
        })
    })

    it('keeps a decline separate from transport cancellation', () => {
        expect(dshQuestionOutcomeFromAnswer(input, { decision: 'denied' })).toEqual({ status: 'denied' })
        expect(dshQuestionOutcomeFromAnswer(input, { decision: 'abort' })).toEqual({ status: 'canceled' })
    })
})
