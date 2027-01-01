import type { AgentType } from './types'
import { MODEL_OPTIONS } from './types'
import { useTranslation } from '@/lib/use-translation'
import { ModelSelectControl } from './ModelSelectControl'

export function ModelSelector(props: {
    agent: AgentType
    model: string
    label?: string
    searchable?: boolean
    options?: Array<{ value: string; label: string; group?: string }>
    isDisabled: boolean
    isLoading?: boolean
    error?: string | null
    onModelChange: (value: string) => void
}) {
    const { t } = useTranslation()
    const options: Array<{ value: string; label: string; group?: string }> = props.options ?? MODEL_OPTIONS[props.agent]
    if (options.length === 0) {
        return null
    }

    return (
        <div className="flex flex-col gap-1.5 px-3 py-3">
            <label className="text-xs font-medium text-[var(--app-hint)]">
                {props.label ?? t('newSession.model')}
            </label>
            <ModelSelectControl
                key={props.agent}
                label={props.label}
                searchable={props.searchable}
                options={options}
                value={props.model}
                disabled={props.isDisabled || props.isLoading}
                onChange={props.onModelChange}
            />
            {props.error ? (
                <div className="text-xs text-red-600">
                    {props.error}
                </div>
            ) : null}
        </div>
    )
}
