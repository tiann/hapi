import { getMuseaiOperatingModeOptions, type MuseaiOperatingMode } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import type { AgentType } from './types'

export function MuseaiModeSelector(props: {
    agent: AgentType
    /** undefined = untouched; the spawn payload omits museaiMode so the
     * runner's own default applies. Falls back to 'cloud_muse' for display
     * only — selecting it still fires onChange and marks the field explicit. */
    value: MuseaiOperatingMode | undefined
    isDisabled: boolean
    onChange: (value: MuseaiOperatingMode) => void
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
                value={props.value ?? 'cloud_muse'}
                onChange={(event) => props.onChange(event.target.value as MuseaiOperatingMode)}
                disabled={props.isDisabled}
                className="w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50"
            >
                {getMuseaiOperatingModeOptions().map((option) => (
                    <option key={option.mode} value={option.mode}>
                        {option.label}
                    </option>
                ))}
            </select>
        </div>
    )
}
