import { describe, expect, it } from 'vitest'
import { dshQuestionOutcomeFromAnswer, formatDshQuestionHistory } from './dshQuestionAnswers'
import type { UserAnswer } from '@/modules/common/permission/AcpPermissionHandler'

const key = '__hapi_dsh_ask_user_v1'

function structuredAnswer(explicit: unknown, legacy: Record<string, string[]> = {}): UserAnswer {
    return { decision: 'approved', answers: { ...legacy, [key]: [JSON.stringify(explicit)] } }
}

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

    it('preserves exact labels and keeps custom text matching an offered choice distinct', () => {
        const form = { questions: [
            { id: 'custom', options: [{ label: 'Blue' }] },
            { id: 'skip', options: [{ label: 'Blue' }] },
            { id: 'multi', multi_select: true, options: [{ label: 'Blue' }, { label: ' Blue ' }, { label: 'Green' }] },
            { id: 'no-custom', allowFreeText: false, options: [{ label: 'Red' }] }
        ] }
        const reply = structuredAnswer({
            0: { selected: [], custom: '  Blue  ' },
            2: { selected: [' Blue ', 'Blue', ' Blue ', 'forged'], custom: ' Green ' },
            3: { selected: ['Red'], custom: 'ignore me' }
        }, { 0: ['Blue'], 1: ['Blue'] })
        expect(dshQuestionOutcomeFromAnswer(form, reply)).toEqual({ status: 'answered', answers: [
            { id: 'custom', selected: [], custom: 'Blue' },
            { id: 'skip', selected: [] },
            { id: 'multi', selected: [' Blue ', 'Blue'], custom: 'Green' },
            { id: 'no-custom', selected: ['Red'] }
        ] })
        expect(formatDshQuestionHistory(form, reply)).toEqual({
            0: ['Blue'], 1: [], 2: [' Blue ', 'Blue', 'Green'], 3: ['Red'],
            [key]: [JSON.stringify({
                0: { selected: [], custom: 'Blue' }, 1: { selected: [] },
                2: { selected: [' Blue ', 'Blue'], custom: 'Green' }, 3: { selected: ['Red'] }
            })]
        })
    })

    it('does not reinterpret legacy guesses if the explicit envelope is malformed', () => {
        for (const envelope of [[], ['not-json'], ['[]'], ['{}', '{}']]) {
            const answer: UserAnswer = { decision: 'approved', answers: { 0: ['Canary'], [key]: envelope } }
            expect(dshQuestionOutcomeFromAnswer(input, answer)).toEqual({ status: 'answered', answers: [
                { id: 'route', selected: [] }, { id: 'extras', selected: [] }
            ] })
        }
    })

    it('keeps support for nested legacy arrays keyed by native ID and persists their mapped intent', () => {
        const reply: UserAnswer = { decision: 'approved', answers: { route: { answers: ['Stable'] }, extras: { answers: ['Logs'] } } }
        expect(dshQuestionOutcomeFromAnswer(input, reply)).toEqual({ status: 'answered', answers: [
            { id: 'route', selected: [' Stable '] }, { id: 'extras', selected: ['Logs'] }
        ] })
        expect(formatDshQuestionHistory(input, reply)).toEqual({
            0: [' Stable '], 1: ['Logs'],
            [key]: [JSON.stringify({ 0: { selected: [' Stable '] }, 1: { selected: ['Logs'] } })]
        })
    })

    it('keeps a decline separate from transport cancellation', () => {
        expect(dshQuestionOutcomeFromAnswer(input, { decision: 'denied' })).toEqual({ status: 'denied' })
        expect(dshQuestionOutcomeFromAnswer(input, { decision: 'abort' })).toEqual({ status: 'canceled' })
    })
})
