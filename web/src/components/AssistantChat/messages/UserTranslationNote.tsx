import { useTranslation } from '@/lib/use-translation'

const NOTE_CLASS = 'mt-1 inline-flex items-center gap-1 text-[10px] leading-none text-[var(--app-hint)]'

/**
 * Under the text of a user message: what input translation did to it, or that it is still at work.
 *
 * A prompt that was translated shows what the user typed; the text that actually reached the agent is one tap
 * away (`showSentText` is the row's, since the row also chooses the text it shows by it). A prompt whose
 * translation failed says so: the original went to the agent. A prompt still being sent, in a session with input
 * translation on, says that it is being translated.
 *
 * Shared by the message in the thread and the row of a message on its way to the agent (PendingUserMessages),
 * since a send is drawn by the latter until the agent takes it.
 */
export function UserTranslationNote(props: {
    /** The text that was sent to the hub. */
    text: string
    /** What the user typed, when the hub translated the prompt. */
    translatedFrom: string | undefined
    translationFailed: boolean
    /** The message's request is still out. */
    sending: boolean
    inputTranslationEnabled: boolean | undefined
    showSentText: boolean
    onToggleSentText: () => void
}) {
    const { t } = useTranslation()
    if (typeof props.translatedFrom === 'string') {
        return (
            <button
                type="button"
                aria-pressed={props.showSentText}
                onClick={props.onToggleSentText}
                className={`${NOTE_CLASS} hover:underline`}
            >
                <span>{t('chat.translated.label')}</span>
                <span aria-hidden="true">·</span>
                <span>{t(props.showSentText ? 'chat.translated.showOriginal' : 'chat.translated.showSent')}</span>
            </button>
        )
    }
    if (props.translationFailed) {
        return (
            <span title={t('chat.translated.failedTitle')} className={NOTE_CLASS}>
                {t('chat.translated.failed')}
            </span>
        )
    }
    if (props.sending && props.inputTranslationEnabled && !props.text.trimStart().startsWith('/')) {
        return (
            <span role="status" className={NOTE_CLASS}>
                {t('chat.translated.pending')}
            </span>
        )
    }
    return null
}
