import { isObject } from '@hapi/protocol'
import type { UserAnswer } from '@/modules/common/permission/AcpPermissionHandler'

type QuestionAnswer = { selected: string[]; custom?: string }
type DshQuestionAnswer = { id: string } & QuestionAnswer

export type DshQuestionOutcome =
    | { status: 'answered'; answers: DshQuestionAnswer[] }
    | { status: 'denied' }
    | { status: 'canceled' }

// Match the Web footer. The Hub already accepts string arrays, so a versioned
// sidecar can carry intent without breaking clients that only know index keys.
const DSH_QUESTION_ANSWERS_KEY = '__hapi_dsh_ask_user_v1'

function readAnswer(answers: UserAnswer['answers'], key: string): string[] | undefined {
    if (!answers || !Object.hasOwn(answers, key)) return undefined
    const value = answers[key]
    if (Array.isArray(value)) return value
    return isObject(value) && Array.isArray(value.answers) ? value.answers : undefined
}

function readStructuredAnswers(answers: UserAnswer['answers']): Record<string, unknown> | undefined {
    if (!answers || !Object.hasOwn(answers, DSH_QUESTION_ANSWERS_KEY)) return undefined
    const envelope = readAnswer(answers, DSH_QUESTION_ANSWERS_KEY)
    if (envelope?.length === 1) {
        try {
            const value: unknown = JSON.parse(envelope[0])
            if (isObject(value) && !Array.isArray(value)) return value
        } catch {
            // A malformed explicit answer must not be guessed from flat labels.
        }
    }
    return {}
}

function parseLegacyAnswer(values: string[], labels: Set<string>): QuestionAnswer {
    const selected: string[] = []
    const custom: string[] = []
    const trimmedLabels = new Map<string, string | null>()
    for (const label of labels) {
        const trimmed = label.trim()
        trimmedLabels.set(trimmed, trimmedLabels.has(trimmed) ? null : label)
    }
    for (const value of values) {
        if (typeof value !== 'string' || !value.trim()) continue
        // Older clients may trim labels. Prefer an exact match; only recover a
        // trimmed match when there was exactly one possible original label.
        const label = labels.has(value) ? value : trimmedLabels.get(value.trim())
        if (label != null) selected.push(label)
        else custom.push(value.trim())
    }
    return { selected, ...(custom.length > 0 ? { custom: custom.join(' ') } : {}) }
}

function mapDshAnswers(input: { questions: unknown[] }, webAnswers: UserAnswer['answers']): DshQuestionAnswer[] {
    const structured = readStructuredAnswers(webAnswers)
    return input.questions.map((question, index) => {
        if (!isObject(question) || typeof question.id !== 'string') throw new Error('Invalid DSH question')
        const labels = new Set<string>()
        for (const option of Array.isArray(question.options) ? question.options : []) {
            if (isObject(option) && typeof option.label === 'string' && option.label.trim()) labels.add(option.label)
        }

        const key = String(index)
        let selected: string[] = []
        let custom: string | undefined
        if (structured !== undefined) {
            const entry = structured[key]
            if (isObject(entry)) {
                if (Array.isArray(entry.selected)) {
                    selected = entry.selected.filter((value): value is string => typeof value === 'string' && labels.has(value))
                }
                if (typeof entry.custom === 'string') custom = entry.custom.trim()
            }
        } else {
            const legacy = parseLegacyAnswer(readAnswer(webAnswers, key)
                ?? (question.id !== DSH_QUESTION_ANSWERS_KEY ? readAnswer(webAnswers, question.id) : undefined) ?? [], labels)
            selected = legacy.selected
            custom = legacy.custom
        }
        if (question.allowFreeText === false) custom = undefined
        selected = [...new Set(selected)]
        const multiSelect = question.multiSelect ?? question.multi_select
        if (multiSelect !== true) selected = custom ? [] : selected.slice(0, 1)
        return { id: question.id, selected, ...(custom ? { custom } : {}) }
    })
}

export function dshQuestionOutcomeFromAnswer(input: { questions: unknown[] }, answer: UserAnswer): DshQuestionOutcome {
    if (answer.decision === 'abort') return { status: 'canceled' }
    if (answer.decision === 'denied') return { status: 'denied' }
    return { status: 'answered', answers: mapDshAnswers(input, answer.answers) }
}

/** Store only the choices the native tool received, retaining flat arrays for
 * old history readers and explicit skips/custom text for the versioned Web UI. */
export function formatDshQuestionHistory(input: unknown, answer: UserAnswer): Record<string, string[]> | undefined {
    if (!isObject(input) || !Array.isArray(input.questions)
        || input.questions.some(question => !isObject(question) || typeof question.id !== 'string')) return undefined
    const outcome = dshQuestionOutcomeFromAnswer({ questions: input.questions }, answer)
    if (outcome.status !== 'answered') return undefined

    const history: Record<string, string[]> = {}
    const structured: Record<string, QuestionAnswer> = {}
    for (const [index, { selected, custom }] of outcome.answers.entries()) {
        history[String(index)] = custom ? [...selected, custom] : selected
        structured[String(index)] = { selected, ...(custom ? { custom } : {}) }
    }
    history[DSH_QUESTION_ANSWERS_KEY] = [JSON.stringify(structured)]
    return history
}
