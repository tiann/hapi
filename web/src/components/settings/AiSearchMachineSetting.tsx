import type { AiSearchAgentSetting, AiSearchAgentsResponse } from '@hapi/protocol'
import { getDistinctMachineLabel } from '@/hooks/useMachineLabels'
import { useTranslation } from '@/lib/use-translation'

/**
 * Which machine's CLI ranks AI search. Hidden while the hub provider ranks,
 * unless a machine is chosen: that choice also limits the agents on offer, so
 * it must stay visible and undoable.
 */
export function AiSearchMachineSetting(props: {
    configuredAgent: AiSearchAgentSetting
    discovery: AiSearchAgentsResponse
    configuredMachineId: string | null
    machineLabelsById: Record<string, string>
    disabled: boolean
    onChange: (machineId: string | null) => void
}) {
    const { t } = useTranslation()
    const { configuredAgent, configuredMachineId, discovery } = props
    const usesProvider = configuredAgent === 'provider'
        || (configuredAgent === 'auto' && discovery.resolvedAgent === 'provider')
    const machines = discovery.machines ?? []
    if (!configuredMachineId && (usesProvider || machines.length === 0)) return null

    const options = machines
        .filter((machine) => machine.machineId === configuredMachineId
            || configuredAgent === 'auto'
            || configuredAgent === 'provider'
            || machine.agents.includes(configuredAgent))
        .map((machine) => ({
            value: machine.machineId,
            label: getDistinctMachineLabel(machine.machineId, props.machineLabelsById)
        }))
        .sort((a, b) => a.label.localeCompare(b.label))
    // Keep an offline choice visible, so it is clear why search is unavailable.
    if (configuredMachineId && !options.some((option) => option.value === configuredMachineId)) {
        options.push({
            value: configuredMachineId,
            label: t('settings.general.aiSearch.machine.unavailable', {
                machine: getDistinctMachineLabel(configuredMachineId, props.machineLabelsById)
            })
        })
    }
    // With Auto, say which machine that currently means.
    const resolvedMachineId = discovery.agents.find((entry) => entry.agent === discovery.resolvedAgent)?.machineId

    return (
        <div className="flex flex-col gap-1.5 border-t border-[var(--app-border)] px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <div className="min-w-0">
                <div className="text-sm font-medium text-[var(--app-fg)]">
                    {t('settings.general.aiSearch.machine.label')}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    {t('settings.general.aiSearch.machine.desc')}
                </div>
            </div>
            <div className="flex shrink-0 items-center gap-2 sm:w-64">
                <select
                    aria-label={t('settings.general.aiSearch.machine.label')}
                    data-testid="ai-search-machine"
                    value={configuredMachineId ?? ''}
                    disabled={props.disabled}
                    onChange={(event) => props.onChange(event.target.value || null)}
                    className="w-full min-w-0 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-50"
                >
                    <option value="">
                        {!configuredMachineId && resolvedMachineId
                            ? t('settings.general.aiSearch.machine.autoResolved', {
                                machine: getDistinctMachineLabel(resolvedMachineId, props.machineLabelsById)
                            })
                            : t('settings.general.aiSearch.machine.auto')}
                    </option>
                    {options.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                </select>
            </div>
        </div>
    )
}
