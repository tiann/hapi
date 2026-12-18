export function focusQuestionAnswer(target: HTMLElement, requestId: string): HTMLElement | null {
    const selector = `[data-question-request-id="${CSS.escape(requestId)}"]`
    const form = target.matches(selector) ? target : target.querySelector<HTMLElement>(selector)
    const answer = form?.querySelector<HTMLElement>('textarea:enabled, input[type="text"]:enabled')
        ?? form?.querySelector<HTMLElement>('button[role="radio"]:enabled, button[role="checkbox"]:enabled')
    if (answer) answer.focus({ preventScroll: true })
    else if (target.hasAttribute('tabindex')) target.focus({ preventScroll: true })
    return answer ?? null
}
