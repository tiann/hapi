import { isObject } from '@hapi/protocol'

export type AskUserQuestionOption = {
    /** Stable option id from agent protocol (Cursor ACP); falls back to label in UI submit. */
    id?: string
    label: string
    description: string | null
}

export type AskUserQuestionQuestion = {
    /** Stable question id from agent protocol (Cursor ACP); falls back to index in UI submit. */
    id?: string
    header: string | null
    question: string
    options: AskUserQuestionOption[]
    multiSelect: boolean
    /** False when the agent's form takes no typed answer; absent (older messages) means allowed. */
    allowFreeText: boolean
}

export type AskUserQuestionQuestionInfo = {
    header: string | null
    question: string | null
}

export function isAskUserQuestionToolName(toolName: string): boolean {
    return toolName === 'AskUserQuestion'
        || toolName === 'ask_user_question'
        || toolName === 'CursorAskQuestion'
}

export const DSH_QUESTION_ANSWERS_KEY = '__hapi_dsh_ask_user_v1'

export function isDshNativeQuestion(input: unknown): boolean {
    return isObject(input) && input.hapiDshQuestionVersion === 1
}

export function parseAskUserQuestionInput(input: unknown): { questions: AskUserQuestionQuestion[] } {
    if (!isObject(input)) return { questions: [] }

    const dshNative = isDshNativeQuestion(input)
    const rawQuestions = input.questions
    if (!Array.isArray(rawQuestions)) return { questions: [] }

    const questions: AskUserQuestionQuestion[] = []
    for (const raw of rawQuestions) {
        if (!isObject(raw)) continue

        const question = typeof raw.question === 'string' ? raw.question.trim() : ''
        const header = typeof raw.header === 'string' ? raw.header.trim() : ''
        const multiSelect = typeof raw.multiSelect === 'boolean' ? raw.multiSelect : dshNative && raw.multi_select === true

        const rawOptions = Array.isArray(raw.options) ? raw.options : []
        const options: AskUserQuestionOption[] = []
        for (const opt of rawOptions) {
            if (!isObject(opt)) continue
            const rawLabel = typeof opt.label === 'string' ? opt.label : ''
            if (!rawLabel.trim()) continue
            const label = dshNative ? rawLabel : rawLabel.trim()
            const description = typeof opt.description === 'string' ? opt.description.trim() : null
            options.push({ label, description })
        }

        if (!question && options.length === 0) continue

        questions.push({
            header: header.length > 0 ? header : null,
            question,
            options,
            multiSelect,
            allowFreeText: raw.allowFreeText !== false
        })
    }

    return { questions }
}

export function extractAskUserQuestionQuestionsInfo(input: unknown): AskUserQuestionQuestionInfo[] | null {
    if (!isObject(input)) return null
    const raw = input.questions
    if (!Array.isArray(raw)) return null

    const questions: AskUserQuestionQuestionInfo[] = []
    for (const q of raw) {
        if (!isObject(q)) continue
        const header = typeof q.header === 'string' ? q.header.trim() : null
        const question = typeof q.question === 'string' ? q.question.trim() : null
        questions.push({
            header: header && header.length > 0 ? header : null,
            question: question && question.length > 0 ? question : null
        })
    }
    return questions
}
