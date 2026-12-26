import { normalizeAiSearchModel } from '@hapi/protocol'
import type {
    AiSearchAgent,
    AiSearchAgentSetting,
    AiSearchAgentStatus,
    AiSearchModels
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { usePiModelsForMachine } from '@/hooks/queries/usePiModelsForMachine'
import { useTranslation } from '@/lib/use-translation'

type ModelOption = { value: string; label: string }

export function AiSearchModelSettings(props: {
    api: ApiClient | null
    configuredAgent: AiSearchAgentSetting
    resolvedAgent: AiSearchAgent | null
    agents: readonly AiSearchAgentStatus[]
    models: AiSearchModels
    disabled: boolean
    onChangeModel: (agent: AiSearchAgent, model: string) => void
}) {
    const { t } = useTranslation()

    const activeAgent: AiSearchAgent | null = props.configuredAgent === 'auto'
        ? props.resolvedAgent
        : props.configuredAgent
    const activeStatus = activeAgent
        ? props.agents.find((entry) => entry.agent === activeAgent)
        : undefined
    const machineId = activeStatus?.available ? (activeStatus.machineId ?? null) : null

    const claudeModels = useClaudeModels({
        api: props.api,
        machineId,
        enabled: Boolean(activeAgent === 'claude' && machineId)
    })
    const piModels = usePiModelsForMachine({
        api: props.api,
        machineId,
        enabled: Boolean(activeAgent === 'pi' && machineId),
        isolated: true
    })
    const codexModels = useCodexModels({
        api: props.api,
        machineId,
        enabled: Boolean(activeAgent === 'codex' && machineId),
        isolated: true
    })
    const agyModels = useAgyModels({
        api: props.api,
        machineId,
        enabled: Boolean(activeAgent === 'agy' && machineId)
    })

    if (!activeAgent) {
        return null
    }

    if (activeAgent === 'provider') {
        const override = props.models.provider ?? ''
        return (
            <div
                data-testid="ai-search-model-settings"
                className="flex flex-col gap-1.5 border-t border-[var(--app-border)] px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
            >
                <div className="min-w-0">
                    <div className="text-sm font-medium text-[var(--app-fg)]">
                        {t('settings.general.aiSearch.model.selectLabel', { agent: activeAgent })}
                    </div>
                    <div className="text-xs text-[var(--app-hint)]">
                        {t('settings.general.aiSearch.model.providerHint')}
                    </div>
                </div>
                <input
                    // Remount when the saved override changes.
                    key={override}
                    type="text"
                    aria-label={t('settings.general.aiSearch.model.selectLabel', { agent: activeAgent })}
                    data-testid="ai-search-model-provider"
                    defaultValue={override}
                    placeholder={(!override && activeStatus?.model) || t('settings.general.aiSearch.model.providerDefault')}
                    disabled={props.disabled}
                    maxLength={128}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
                    }}
                    onBlur={(event) => {
                        const next = event.target.value.trim()
                        if (next === override) return
                        // An invalid name would clear the override; keep the saved one.
                        if (next && !normalizeAiSearchModel(next)) {
                            event.target.value = override
                            return
                        }
                        props.onChangeModel('provider', next)
                    }}
                    className="w-full min-w-0 shrink-0 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-50 sm:w-64"
                />
            </div>
        )
    }

    let options: ModelOption[] = []
    let loading = false

    if (activeAgent === 'claude') {
        options = claudeModels.availableModels.map((item) => ({
            value: item.value,
            label: item.displayName ? `${item.displayName} (${item.value})` : item.value
        }))
    } else if (activeAgent === 'pi') {
        options = piModels.availableModels.map((item) => {
            const value = item.provider ? `${item.provider}/${item.modelId}` : item.modelId
            return {
                value,
                label: item.name ? `${item.name} (${value})` : value
            }
        })
        loading = piModels.isLoading
    } else if (activeAgent === 'codex') {
        options = codexModels.models.map((item) => ({ value: item.id, label: item.displayName || item.id }))
        loading = codexModels.isLoading
    } else if (activeAgent === 'agy') {
        options = agyModels.availableModels.map((item) => ({ value: item.modelId, label: item.name ?? item.modelId }))
        loading = agyModels.isLoading
    }

    const value = props.models[activeAgent] ?? ''
    const hasCurrent = !value || options.some((opt) => opt.value === value)
    const selectOptions = hasCurrent
        ? options
        : [{ value, label: value }, ...options]

    return (
        <div
            data-testid="ai-search-model-settings"
            className="flex flex-col gap-1.5 border-t border-[var(--app-border)] px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
        >
            <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-medium text-[var(--app-fg)]">
                    <span>{t('settings.general.aiSearch.model.selectLabel', { agent: activeAgent })}</span>
                    {!activeStatus?.available ? (
                        <span className="rounded bg-[var(--app-subtle-bg)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--app-hint)]">
                            {t('settings.general.aiSearch.model.unavailable')}
                        </span>
                    ) : null}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    {loading
                        ? t('settings.general.aiSearch.model.loading')
                        : options.length > 0
                            ? t('settings.general.aiSearch.model.tip')
                            : t('settings.general.aiSearch.model.defaultOnly')}
                </div>
            </div>
            <div className="flex shrink-0 items-center gap-2 sm:w-64">
                <select
                    aria-label={t('settings.general.aiSearch.model.selectLabel', { agent: activeAgent })}
                    data-testid={`ai-search-model-${activeAgent}`}
                    value={value}
                    disabled={props.disabled}
                    onChange={(event) => props.onChangeModel(activeAgent, event.target.value)}
                    className="w-full min-w-0 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-50"
                >
                    <option value="">{t('settings.general.aiSearch.model.cliDefault')}</option>
                    {selectOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                            {opt.label}
                        </option>
                    ))}
                </select>
            </div>
        </div>
    )
}
