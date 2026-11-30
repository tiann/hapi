import type { DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useTranslation } from '@/lib/use-translation'
import { getQueuedMessagePreview } from '@/lib/queuedMessageRules'
import {
    CANCEL_BUTTON_CLASS,
    ClockIcon,
    CrossIcon,
    EditIcon,
    ROW_BUTTON_CLASS,
    ROW_BUTTON_GROUP_CLASS,
    SteerIcon,
} from '@/components/AssistantChat/queuedRowParts'

/**
 * One message waiting for the agent: a row of the pending panel. It has been sent, and cannot go
 * anywhere until the agent is free; the thread shows it only once it is on its way (see
 * placeWaitingMessages). Until then it is here, saying where it stands in the line.
 *
 * Edit takes its text back to the composer, cancel drops it; both are the actions the session
 * shares with the thread's waiting bubble (QueuedMessageActionsProvider), and so are Steer and the
 * resolution of a delivery that could not be made out. Outside a session there are none, and the
 * row only shows the message.
 */
export function WaitingRow(props: { msg: DecryptedMessage; position: number; actions: QueuedRowActions | undefined }) {
    const { t } = useTranslation()
    const { msg, actions } = props
    const { text, attachmentNames } = getQueuedMessagePreview(msg)
    const cancelLabel = actions?.sending ? t('queuedMessages.cancelSending') : t('queuedMessages.cancel')
    // What is still unsettled about its delivery is said in place of where it stands.
    const unsettled = msg.deliveryState === 'indeterminate'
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
                {actions?.steerPending && !unsettled ? (
                    <div className="mt-1 flex items-center gap-1 text-xs text-[var(--app-hint)]">
                        <svg className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                            <path d="M12 2a10 10 0 0 1 10 10" />
                        </svg>
                        {t('queuedMessages.steerRequesting')}
                    </div>
                ) : null}
                {unsettled ? (
                    <div className={`mt-1 text-xs ${actions?.waitingForCompaction ? 'text-[var(--app-hint)]' : 'text-[var(--app-warning-text)]'}`}>
                        {t(actions?.waitingForCompaction
                            ? 'queuedMessages.compactionPending'
                            : actions?.deliveryPending
                                ? 'queuedMessages.deliveryPending'
                                : 'queuedMessages.steerOutcomeUnknown')}
                    </div>
                ) : (
                    <div className="mt-1 flex items-center gap-1 text-xs text-[var(--app-hint)]">
                        <ClockIcon />
                        <span>
                            {props.position === 1
                                ? t('queuedMessages.waiting')
                                : t('queuedMessages.queuedPosition', { position: props.position })}
                        </span>
                    </div>
                )}
                {attachmentNames.length > 0 ? (
                    <div className={text || unsettled ? 'mt-1 flex flex-wrap gap-1' : 'flex flex-wrap gap-1'}>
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
            </div>
            <div className={ROW_BUTTON_GROUP_CLASS}>
                {actions?.needsResolution && !actions.waitingForCompaction ? (
                    <button
                        type="button"
                        aria-label={t('queuedMessages.retryOutcome')}
                        title={t('queuedMessages.retryOutcome')}
                        disabled={actions.retryPending}
                        onClick={actions.retryOutcome}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <span aria-hidden="true" className="text-sm leading-none font-semibold">↻</span>
                    </button>
                ) : null}
                {actions?.canSteer ? (
                    <button
                        type="button"
                        aria-label={t('queuedMessages.steer')}
                        title={t('queuedMessages.steer')}
                        disabled={actions.steerPending}
                        onClick={actions.steer}
                        onMouseDown={(e) => e.preventDefault()}
                        className={ROW_BUTTON_CLASS}
                    >
                        <SteerIcon />
                    </button>
                ) : null}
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
