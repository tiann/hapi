import { useEffect, useMemo, useRef, useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { ChatToolCall } from '@/chat/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { DSH_QUESTION_ANSWERS_KEY, isAskUserQuestionToolName, isDshNativeQuestion, parseAskUserQuestionInput, type AskUserQuestionQuestion } from '@/components/ToolCard/askUserQuestion'
import { isCursorAskQuestionToolName, parseCursorAskQuestionInput } from '@/components/ToolCard/cursorAskQuestion'
import {
    AskUserQuestionOptionRow,
    askUserQuestionNavButtonClassName,
    askUserQuestionQuoteClassName,
    type AskUserQuestionChoiceMode
} from '@/components/ToolCard/askUserQuestionOptionCard'
import {
    askUserQuestionDraftKey,
    clearAskUserQuestionDraft,
    getAskUserQuestionDraft,
    saveAskUserQuestionDraft,
} from '@/lib/ask-user-question-drafts'
import { cn } from '@/lib/utils'
import { usePlatform } from '@/hooks/usePlatform'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

function computeAnswersForQuestion(
    question: AskUserQuestionQuestion,
    selectedOptionIndices: number[],
    otherSelected: boolean,
    otherText: string,
    useStableIds: boolean
): string[] {
    const answers: string[] = []

    for (const idx of selectedOptionIndices) {
        const opt = question.options[idx]
        if (!opt) continue
        if (useStableIds) {
            const optionId = opt.id?.trim() || opt.label.trim()
            if (optionId.length > 0) {
                answers.push(optionId)
            }
            continue
        }
        const label = opt.label.trim()
        if (label.length > 0) {
            answers.push(label)
        }
    }

    const other = otherText.trim()
    if (question.allowFreeText && otherSelected && other.length > 0) {
        answers.push(other)
    }

    return answers
}

export function AskUserQuestionFooter(props: {
    api: ApiClient
    sessionId: string
    tool: ChatToolCall
    disabled: boolean
    onDone: () => void
}) {
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const permission = props.tool.permission
    const dshNative = isDshNativeQuestion(props.tool.input)
    const useStableQuestionIds = isCursorAskQuestionToolName(props.tool.name)
    const parsed = useMemo(() => (
        useStableQuestionIds
            ? parseCursorAskQuestionInput(props.tool.input)
            : parseAskUserQuestionInput(props.tool.input)
    ), [props.tool.name, props.tool.input, useStableQuestionIds])
    const questions = parsed.questions

    const draftKey = askUserQuestionDraftKey(props.sessionId, dshNative && permission ? permission.id : props.tool.id)

    const [step, setStep] = useState(0)
    const [selectedByQuestion, setSelectedByQuestion] = useState<number[][]>([])
    const [otherSelectedByQuestion, setOtherSelectedByQuestion] = useState<boolean[]>([])
    const [otherTextByQuestion, setOtherTextByQuestion] = useState<string[]>([])
    const [skippedByQuestion, setSkippedByQuestion] = useState<boolean[]>([])
    const [fallbackText, setFallbackText] = useState('')

    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)

    // Mirrors the answer-in-progress fields above so the cleanup below can
    // persist the latest values without depending on them (which would tear
    // down and rebuild the draft-restore effect on every keystroke).
    const draftStateRef = useRef({ step, selectedByQuestion, otherSelectedByQuestion, otherTextByQuestion, skippedByQuestion, fallbackText })
    draftStateRef.current = { step, selectedByQuestion, otherSelectedByQuestion, otherTextByQuestion, skippedByQuestion, fallbackText }
    // Set once `run` below submits or denies successfully, so an unmount that
    // follows (e.g. a session switch right after answering) can't resurrect
    // the just-cleared draft via the cleanup's own save.
    const submittedRef = useRef(false)

    useEffect(() => {
        // Restores a session-switch remount's own in-progress answer (SessionChat
        // keys the whole subtree by session.id — see its own comment), and, since
        // draftKey also changes for a genuinely new question, still resets to
        // blank when this instance is reused for a different tool call (hapi#1734).
        submittedRef.current = false
        const draft = getAskUserQuestionDraft(draftKey)
        const restored = {
            step: draft?.step ?? 0,
            selectedByQuestion: draft?.selectedByQuestion ?? questions.map(() => []),
            otherSelectedByQuestion: draft?.otherSelectedByQuestion ?? questions.map(() => false),
            otherTextByQuestion: draft?.otherTextByQuestion ?? questions.map(() => ''),
            skippedByQuestion: questions.map((_, index) => draft?.skippedByQuestion?.[index] === true),
            fallbackText: draft?.fallbackText ?? '',
        }
        // React (StrictMode, dev only) replays this effect as setup → cleanup →
        // setup right on mount, before the setState calls below have flowed
        // through a render. Without this, the cleanup's save would read the
        // ref's still-pre-restore render values and, being blank, delete the
        // draft this same effect just loaded — so the replayed setup restores
        // nothing. Setting the ref here makes the premature cleanup a harmless
        // re-save of exactly what was just loaded.
        draftStateRef.current = restored
        setStep(restored.step)
        setSelectedByQuestion(restored.selectedByQuestion)
        setOtherSelectedByQuestion(restored.otherSelectedByQuestion)
        setOtherTextByQuestion(restored.otherTextByQuestion)
        setSkippedByQuestion(restored.skippedByQuestion)
        setFallbackText(restored.fallbackText)
        setLoading(false)
        setError(null)

        const persistDraft = () => {
            if (!submittedRef.current) saveAskUserQuestionDraft(draftKey, draftStateRef.current)
        }
        window.addEventListener('pagehide', persistDraft)
        return () => {
            window.removeEventListener('pagehide', persistDraft)
            persistDraft()
        }
    }, [draftKey])

    if (!permission || permission.status !== 'pending') return null
    if (!isAskUserQuestionToolName(props.tool.name)) return null

    const run = async (action: () => Promise<void>, hapticType: 'success' | 'error') => {
        if (props.disabled) return
        setError(null)
        try {
            await action()
            submittedRef.current = true
            clearAskUserQuestionDraft(draftKey)
            haptic.notification(hapticType)
            props.onDone()
        } catch (e) {
            haptic.notification('error')
            setError(e instanceof Error ? e.message : t('dialog.error.default'))
        }
    }

    const total = Math.max(1, questions.length)
    const clampedStep = Math.min(Math.max(step, 0), total - 1)

    const mode: AskUserQuestionChoiceMode = questions[clampedStep]?.multiSelect ? 'multi' : 'single'

    const validateQuestion = (idx: number): string[] | null => {
        if (questions.length === 0) {
            if (useStableQuestionIds) return null
            const text = fallbackText.trim()
            return text.length > 0 ? [text] : null
        }

        const question = questions[idx]
        if (!question) return null
        if (dshNative && skippedByQuestion[idx]) return []
        const answers = computeAnswersForQuestion(
            question,
            selectedByQuestion[idx] ?? [],
            otherSelectedByQuestion[idx] ?? false,
            otherTextByQuestion[idx] ?? '',
            useStableQuestionIds
        )
        return answers.length > 0 ? answers : null
    }

    const questionAnswerKey = (question: AskUserQuestionQuestion, index: number): string => (
        useStableQuestionIds && question.id?.trim()
            ? question.id.trim()
            : String(index)
    )

    const submit = async (skipCurrent?: number) => {
        if (loading) return

        const answers: Record<string, string[]> = {}
        if (questions.length === 0) {
            const a0 = validateQuestion(0)
            if (!a0) {
                setError(t('tool.selectOption'))
                return
            }
            answers['0'] = a0
        } else {
            for (let i = 0; i < questions.length; i += 1) {
                const a = i === skipCurrent ? [] : validateQuestion(i)
                if (!a) {
                    setError(t('tool.selectOption'))
                    setStep(i)
                    return
                }
                const q = questions[i]
                if (!q) {
                    continue
                }
                answers[questionAnswerKey(q, i)] = a
            }
        }

        if (dshNative && questions.length > 0) {
            const structured = Object.fromEntries(questions.map((question, i) => {
                if (skippedByQuestion[i] || i === skipCurrent) return [String(i), { selected: [] }]
                const custom = question.allowFreeText && otherSelectedByQuestion[i] ? otherTextByQuestion[i]?.trim() : ''
                const selected = (selectedByQuestion[i] ?? []).flatMap(index => {
                    const option = question.options[index]
                    return option ? [option.label] : []
                })
                return [String(i), { selected, ...(custom ? { custom } : {}) }]
            }))
            answers[DSH_QUESTION_ANSWERS_KEY] = [JSON.stringify(structured)]
        }
        setLoading(true)
        await run(() => props.api.approvePermission(props.sessionId, permission.id, { answers }), 'success')
        setLoading(false)
    }

    // Native DSH uses an explicit empty answer for this one question.
    // Other flavors still dismiss the entire permission through deny.
    const skip = async () => {
        if (loading || props.disabled) return
        if (dshNative && questions.length > 0) {
            setSkippedByQuestion(previous => Object.assign(previous.slice(), { [clampedStep]: true }))
            setSelectedByQuestion(previous => Object.assign(previous.slice(), { [clampedStep]: [] }))
            setOtherSelectedByQuestion(previous => Object.assign(previous.slice(), { [clampedStep]: false }))
            setOtherTextByQuestion(previous => Object.assign(previous.slice(), { [clampedStep]: '' }))
            setError(null)
            if (clampedStep + 1 < questions.length) setStep(clampedStep + 1)
            else await submit(clampedStep)
            return
        }
        setLoading(true)
        await run(() => props.api.denyPermission(props.sessionId, permission.id), 'success')
        setLoading(false)
    }

    const next = () => {
        if (questions.length === 0) return
        const a = validateQuestion(clampedStep)
        if (!a) {
            setError(t('tool.selectOption'))
            return
        }
        setError(null)
        setStep((s) => Math.min(s + 1, questions.length - 1))
    }

    const prev = () => {
        setError(null)
        setStep((s) => Math.max(s - 1, 0))
    }

    const toggleOption = (qIdx: number, optIdx: number) => {
        const q = questions[qIdx]
        if (!q) return
        if (dshNative) setSkippedByQuestion(previous => Object.assign(previous.slice(), { [qIdx]: false }))
        haptic.selection()

        setSelectedByQuestion((prevSelected) => {
            const nextSelected = prevSelected.slice()
            const cur = new Set(nextSelected[qIdx] ?? [])
            if (q.multiSelect) {
                if (cur.has(optIdx)) cur.delete(optIdx)
                else cur.add(optIdx)
                nextSelected[qIdx] = Array.from(cur).sort((a, b) => a - b)
                return nextSelected
            }

            nextSelected[qIdx] = [optIdx]
            return nextSelected
        })

        if (!q.multiSelect) {
            setOtherSelectedByQuestion((prevOther) => {
                const nextOther = prevOther.slice()
                nextOther[qIdx] = false
                return nextOther
            })
        }
    }

    const toggleOther = (qIdx: number) => {
        const q = questions[qIdx]
        if (!q) return
        if (dshNative) setSkippedByQuestion(previous => Object.assign(previous.slice(), { [qIdx]: false }))
        haptic.selection()

        if (!q.multiSelect) {
            setSelectedByQuestion((prevSelected) => {
                const nextSelected = prevSelected.slice()
                nextSelected[qIdx] = []
                return nextSelected
            })
            setOtherSelectedByQuestion((prevOther) => {
                const nextOther = prevOther.slice()
                nextOther[qIdx] = true
                return nextOther
            })
            return
        }

        setOtherSelectedByQuestion((prevOther) => {
            const nextOther = prevOther.slice()
            nextOther[qIdx] = !nextOther[qIdx]
            return nextOther
        })
    }

    const updateOtherText = (qIdx: number, value: string) => {
        if (dshNative) setSkippedByQuestion(previous => Object.assign(previous.slice(), { [qIdx]: false }))
        setOtherTextByQuestion((prevText) => {
            const nextText = prevText.slice()
            nextText[qIdx] = value
            return nextText
        })
        if (value.trim().length > 0) {
            setOtherSelectedByQuestion((prevOther) => {
                const nextOther = prevOther.slice()
                nextOther[qIdx] = true
                return nextOther
            })
        }
    }

    return (
        <div
            className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3"
            onKeyDown={(e) => {
                if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing) return
                e.preventDefault()
                // Esc in a text field only leaves it, so typed text isn't discarded.
                const target = e.target
                if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
                    target.blur()
                    return
                }
                void skip()
            }}
        >
            <div className="mb-2 text-xs text-[var(--app-hint)]">
                {t('tool.waitingForReply')}
            </div>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <Badge variant="default">
                            {t('tool.question')}
                        </Badge>
                        <span className="rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-0.5 font-mono text-[11px] text-[var(--app-hint)]">
                            [{clampedStep + 1}/{total}]
                        </span>
                    </div>
                </div>
            </div>

            {error ? (
                <div className="mt-2 text-xs text-red-600">
                    {error}
                </div>
            ) : null}

            {questions.length === 0 ? (useStableQuestionIds ? null :
                <div className="mt-3">
                    <div className="text-sm text-[var(--app-hint)]">
                        {t('tool.askUserQuestion.fallback')}
                    </div>
                    <textarea
                        value={fallbackText}
                        onChange={(e) => setFallbackText(e.target.value)}
                        disabled={props.disabled || loading}
                        placeholder={t('tool.askUserQuestion.placeholder')}
                        className="mt-2 min-h-[88px] w-full resize-y rounded-xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] px-3 py-2 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-transparent focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] disabled:opacity-50"
                    />
                </div>
            ) : (
                <div className="mt-3">
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                            {questions.length > 1 && questions[clampedStep]?.header ? (
                                <div className="flex items-center gap-2">
                                    <Badge variant="default">
                                        {questions[clampedStep].header}
                                    </Badge>
                                </div>
                            ) : null}
                            {questions[clampedStep]?.question ? (
                                <div className={cn(
                                    askUserQuestionQuoteClassName,
                                    questions[clampedStep]?.header ? 'mt-2' : ''
                                )}>
                                    <MarkdownRenderer content={questions[clampedStep].question} />
                                </div>
                            ) : null}
                        </div>
                    </div>

                    {dshNative && skippedByQuestion[clampedStep] ? (
                        <p className="mt-2 text-xs text-[var(--app-hint)]">{t('tool.questionSkipped')}</p>
                    ) : null}
                    <div className="mt-3 flex flex-col gap-1.5">
                        {questions[clampedStep].options.map((opt, optIdx) => {
                            const selected = (selectedByQuestion[clampedStep] ?? []).includes(optIdx)
                            return (
                                <AskUserQuestionOptionRow
                                    key={optIdx}
                                    checked={selected}
                                    mode={mode}
                                    disabled={props.disabled || loading}
                                    title={opt.label}
                                    description={opt.description}
                                    onClick={() => toggleOption(clampedStep, optIdx)}
                                />
                            )
                        })}

                        {questions[clampedStep].allowFreeText ? (
                            <AskUserQuestionOptionRow
                                checked={otherSelectedByQuestion[clampedStep] ?? false}
                                mode={mode}
                                disabled={props.disabled || loading}
                                title={t('tool.other')}
                                description={t('tool.otherDescription')}
                                onClick={() => toggleOther(clampedStep)}
                            />
                        ) : null}

                        {questions[clampedStep].allowFreeText && (otherSelectedByQuestion[clampedStep] ?? false) ? (
                            <textarea
                                value={otherTextByQuestion[clampedStep] ?? ''}
                                onChange={(e) => updateOtherText(clampedStep, e.target.value)}
                                disabled={props.disabled || loading}
                                placeholder={t('tool.askUserQuestion.otherPlaceholder')}
                                className="mt-2 min-h-[88px] w-full resize-y rounded-xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] px-3 py-2 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-transparent focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] disabled:opacity-50"
                            />
                        ) : null}
                    </div>
                </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--app-border)] pt-3">
                <div className="flex items-center gap-2">
                    {questions.length > 1 ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.disabled || loading || clampedStep === 0}
                            onClick={prev}
                            className={askUserQuestionNavButtonClassName}
                        >
                            {t('tool.prev')}
                        </Button>
                    ) : null}
                </div>

                <div className="flex items-center gap-2">
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={props.disabled || loading}
                        onClick={skip}
                        className={askUserQuestionNavButtonClassName}
                    >
                        {t('tool.skip')}
                    </Button>
                    {questions.length > 1 && clampedStep < questions.length - 1 ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.disabled || loading}
                            onClick={next}
                            className={askUserQuestionNavButtonClassName}
                        >
                            {t('tool.next')}
                        </Button>
                    ) : (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.disabled || loading}
                            onClick={() => { void submit() }}
                            aria-busy={loading}
                            className={cn(askUserQuestionNavButtonClassName, 'gap-2')}
                        >
                            {loading ? (
                                <Spinner size="sm" label={null} className="text-[var(--app-fg)]" />
                            ) : null}
                            {/* Keep the label element stable if browser translation replaces its text node. */}
                            <span>{loading ? t('tool.submitting') : t('tool.submit')}</span>
                        </Button>
                    )}
                </div>
            </div>
        </div>
    )
}
