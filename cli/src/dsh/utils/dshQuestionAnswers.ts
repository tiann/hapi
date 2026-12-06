import { isObject } from '@hapi/protocol'
import type { UserAnswer } from '@/modules/common/permission/AcpPermissionHandler'

type DshQuestionAnswer = { id: string; selected: string[]; custom?: string }

export type DshQuestionOutcome =
    | { status: 'answered'; answers: DshQuestionAnswer[] }
    | { status: 'denied' }
    | { status: 'canceled' }

/** Translate the existing AskUserQuestion card's index-keyed option labels
 * and free-form text to a complete DSH answer batch keyed by native ids. */
export function dshQuestionOutcomeFromAnswer(input: { questions: unknown[] }, answer: UserAnswer): DshQuestionOutcome {
    if (answer.decision === 'abort') return { status: 'canceled' }
    if (answer.decision === 'denied') return { status: 'denied' }

    const answers = input.questions.map((question, index): DshQuestionAnswer => {
        if (!isObject(question) || typeof question.id !== 'string') throw new Error('Invalid DSH question')
        const options = Array.isArray(question.options) ? question.options : []
        const labels = new Map<string, string>()
        for (const option of options) {
            if (!isObject(option) || typeof option.label !== 'string' || !option.label.trim()) continue
            // Clients trim labels when submitting them; return the label as
            // originally offered to the model.
            const displayLabel = option.label.trim()
            if (!labels.has(displayLabel)) labels.set(displayLabel, option.label)
        }

        const values = answer.answers?.[String(index)]
        const selected = new Set<string>()
        const other: string[] = []
        for (const value of Array.isArray(values) ? values : []) {
            if (typeof value !== 'string' || !value.trim()) continue
            const text = value.trim()
            const label = labels.get(text)
            if (label !== undefined) selected.add(label)
            else other.push(text)
        }
        const custom = other.join(' ')
        // DSH lets Other replace a single choice, but complement multiple
        // choices. No selected option and no Other are an explicit skip.
        return {
            id: question.id,
            selected: question.multiSelect === true ? [...selected] : custom ? [] : [...selected].slice(0, 1),
            ...(custom ? { custom } : {})
        }
    })
    return { status: 'answered', answers }
}
