import { getMuseaiOperatingModeOptions, type MuseaiOperatingMode } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import type { AgentType } from './types'

/** <select> has no `undefined` value; this sentinel represents "untouched"
 * (the Runner default option) in the raw DOM control. */
const RUNNER_DEFAULT_VALUE = ''

export function MuseaiModeSelector(props: {
    agent: AgentType
    /** undefined = untouched (Runner default); the spawn payload omits
     * museaiMode so the runner's own MUSEAI_MODE default applies. A concrete
     * value means the user explicitly picked it, even when it happens to
     * equal the runner's actual default — the Runner default option is a
     * genuinely distinct choice from "explicitly cloud_muse" or "explicitly
     * local_coding", not a stand-in for either. */
    value: MuseaiOperatingMode | undefined
    isDisabled: boolean
    onChange: (value: MuseaiOperatingMode | undefined) => void
}) {
    const { t } = useTranslation()

    if (props.agent !== 'museai') {
        return null
    }

    return (
        <div className="flex flex-col gap-1.5 px-3 py-3">
            <label className="text-xs font-medium text-[var(--app-hint)]">
                {t('newSession.museaiMode')}
            </label>
            <select
                aria-label={t('newSession.museaiMode')}
                value={props.value ?? RUNNER_DEFAULT_VALUE}
                onChange={(event) => {
                    const next = event.target.value
                    props.onChange(next === RUNNER_DEFAULT_VALUE ? undefined : next as MuseaiOperatingMode)
                }}
                disabled={props.isDisabled}
                className="w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50"
            >
                <option value={RUNNER_DEFAULT_VALUE}>{t('newSession.museaiMode.runnerDefault')}</option>
                {getMuseaiOperatingModeOptions().map((option) => (
                    <option key={option.mode} value={option.mode}>
                        {option.label}
                    </option>
                ))}
            </select>
        </div>
    )
}
