export function focusQuestionAnswer(target: HTMLElement, requestId: string): HTMLElement | null {
    const selector = `[data-question-request-id="${CSS.escape(requestId)}"]`
    const form = target.closest<HTMLElement>(selector) ?? target.querySelector<HTMLElement>(selector)
    const answer = form?.querySelector<HTMLElement>('button[role="radio"]:enabled, button[role="checkbox"]:enabled')
        ?? form?.querySelector<HTMLElement>('textarea:enabled, input[type="text"]:enabled')
    if (!answer) return null

    let details = answer.closest<HTMLDetailsElement>('details')
    while (details) {
        details.open = true
        details = details.parentElement?.closest<HTMLDetailsElement>('details') ?? null
    }
    answer.focus({ preventScroll: true })
    return answer.ownerDocument.activeElement === answer ? answer : null
}
