import type { DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useTranslation } from '@/lib/use-translation'
import { formatScheduledTime } from '@/lib/scheduledTime'
import { getQueuedMessagePreview } from '@/lib/queuedMessageRules'
import {
    CANCEL_BUTTON_CLASS,
    ClockIcon,
    CrossIcon,
    EditIcon,
    ROW_BUTTON_CLASS,
    ROW_BUTTON_GROUP_CLASS,
} from '@/components/AssistantChat/queuedRowParts'

/**
 * One message scheduled for a time still ahead: a row of the pending panel. It has not been sent,
 * and can be taken back or dropped until its time comes. Then it is a message waiting for the
 * agent like any other, and is drawn in the thread.
 *
 * Edit takes its text and its schedule back to the composer, cancel drops it; both are the actions
 * the session shares with the thread's waiting rows (QueuedMessageActionsProvider). Outside a
 * session there are none, and the row only shows the message.
 */
export function ScheduledSendRow(props: { msg: DecryptedMessage; actions: QueuedRowActions | undefined }) {
    const { t } = useTranslation()
    const { msg, actions } = props
    const { text, attachmentNames } = getQueuedMessagePreview(msg)
    const cancelLabel = actions?.sending ? t('queuedMessages.cancelSending') : t('queuedMessages.cancel')
    return (
        <li
            data-testid="pending-panel-row"
            className="flex items-start gap-2 min-w-0 rounded-lg bg-[var(--app-secondary-bg)] px-3 py-2 shadow-sm"
        >
            <div className="flex-1 min-w-0">
                {text ? (
                    <span className="line-clamp-3 whitespace-pre-wrap break-words text-[var(--app-fg)]">
                        {text}
                    </span>
                ) : null}
                {attachmentNames.length > 0 ? (
                    <div className={text ? 'mt-1 flex flex-wrap gap-1' : 'flex flex-wrap gap-1'}>
                        {attachmentNames.map((name, index) => (
                            <span
                                key={`${name}-${index}`}
                                className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--app-bg)] px-2 py-0.5 text-xs text-[var(--app-hint)]"
                                title={name}
                            >
                                <span aria-hidden="true">📎</span>
                                <span className="truncate">{name}</span>
                            </span>
                        ))}
                    </div>
                ) : null}
                <div className="mt-1 flex items-center gap-1 text-xs text-[var(--app-hint)]">
                    <ClockIcon />
                    <span>{t('queuedMessages.scheduledFor', { time: formatScheduledTime(msg.scheduledAt ?? 0) })}</span>
                </div>
            </div>
            <div className={ROW_BUTTON_GROUP_CLASS}>
                <button
                    type="button"
                    aria-label={t('queuedMessages.edit')}
                    title={t('queuedMessages.edit')}
                    disabled={!actions?.canEdit}
                    onClick={() => actions?.edit()}
                    onMouseDown={(e) => e.preventDefault()}
                    className={ROW_BUTTON_CLASS}
                >
                    <EditIcon />
                </button>
                <button
                    type="button"
                    aria-label={cancelLabel}
                    title={cancelLabel}
                    disabled={!actions?.canCancel}
                    onClick={() => actions?.cancel()}
                    onMouseDown={(e) => e.preventDefault()}
                    className={CANCEL_BUTTON_CLASS}
                >
                    <CrossIcon />
                </button>
            </div>
        </li>
    )
}
