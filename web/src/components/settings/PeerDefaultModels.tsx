import { useState } from 'react'
import { CREATABLE_AGENT_FLAVORS, type AgentFlavor } from '@hapi/protocol'
import { STOCK_PEER_SPAWN_DEFAULTS, type PeerSpawnModels } from '@hapi/protocol/peerSpawnDefaults'
import type { ApiClient } from '@/api/client'
import { getClaudeLaunchModelOptions } from '@/components/AssistantChat/modelOptions'
import { groupModelsByProvider } from '@/components/AssistantChat/piModelGroups'
import { buildNewSessionCursorModelCatalog } from '@/components/NewSession/newSessionCursorModels'
import { SettingsRow } from '@/components/settings/SettingsPrimitives'
import { SelectControl } from '@/components/ui/select-control'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCopilotModelsForCwd } from '@/hooks/queries/useCopilotModelsForCwd'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useDshModelsForMachine } from '@/hooks/queries/useDshModels'
import { useGrokModelsForCwd } from '@/hooks/queries/useGrokModelsForCwd'
import { useKimiModelsForCwd } from '@/hooks/queries/useKimiModelsForCwd'
import { useMachines } from '@/hooks/queries/useMachines'
import { useOpencodeModelsForCwd } from '@/hooks/queries/useOpencodeModelsForCwd'
import { usePiModelsForMachine } from '@/hooks/queries/usePiModelsForMachine'
import { useRecentPaths } from '@/hooks/useRecentPaths'
import {
    formatCursorModelPickerLabel,
    isCursorAcpWireModelId,
    resolveCursorVariantOptions
} from '@/lib/cursorModelOptions'
import { useTranslation } from '@/lib/use-translation'

type Option = { value: string; label: string; group?: string }

const CONTROL_CLASS = 'rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)]'

const fromSummaries = (models: ReadonlyArray<{ modelId: string; name?: string }>): Option[] =>
    models.map((model) => ({ value: model.modelId, label: model.name ?? model.modelId }))

/** One default-model row per creatable agent; each change patches only its flavor. */
export function PeerDefaultModels(props: {
    api: ApiClient | null
    models: PeerSpawnModels
    onChange: (flavor: AgentFlavor, model: string) => void
}) {
    const { t } = useTranslation()
    const { api } = props
    // A catalog arriving mid-typing must not swap the input out and drop the draft.
    const [editing, setEditing] = useState<AgentFlavor | null>(null)
    const { machines } = useMachines(api, true)
    const lastMachineId = useRecentPaths().getLastUsedMachineId()
    // Hub defaults are machine-independent but catalogs are not: list the models
    // of the machine New Session last used, else the first online one.
    const machine = machines.find((entry) => entry.id === lastMachineId) ?? machines[0]
    const machineId = machine?.id ?? null
    const target = { api, machineId, enabled: Boolean(machineId) }
    // opencode/grok/copilot/kimi discover models per directory; home is always there.
    const homeTarget = { ...target, cwd: machine?.metadata?.homeDir }

    const claude = useClaudeModels(target)
    const codex = useCodexModels(target)
    const cursor = useCursorModelsForMachine(target)
    const agy = useAgyModels(target)
    const dsh = useDshModelsForMachine(target)
    const pi = usePiModelsForMachine(target)
    const opencode = useOpencodeModelsForCwd(homeTarget)
    const grok = useGrokModelsForCwd(homeTarget)
    const copilot = useCopilotModelsForCwd(homeTarget)
    const kimi = useKimiModelsForCwd(homeTarget)

    const cursorCatalog = buildNewSessionCursorModelCatalog(cursor.availableModels, 'auto', cursor.cliModelSkus)
    const catalogs: Partial<Record<AgentFlavor, Option[]>> = {
        // Built-in presets alone would hide the text input needed for a custom id.
        claude: claude.availableModels.length > 0 ? getClaudeLaunchModelOptions(
            claude.availableModels,
            props.models.claude ?? 'auto',
            t('newSession.claudeModel.notListed'),
            t('misc.otherModels')
        ).filter((option) => option.value !== 'auto') : [],
        codex: codex.models.map((model) => ({ value: model.id, label: model.displayName })),
        cursor: cursorCatalog.baseOptions.flatMap((base) =>
            resolveCursorVariantOptions(base.value, cursorCatalog).map((variant) => ({
                value: variant.wireId,
                // Raw wire labels (`effort=high`) lose the model name in a closed select.
                label: isCursorAcpWireModelId(variant.wireId)
                    ? formatCursorModelPickerLabel(variant.wireId)
                    : variant.label,
                group: base.label
            }))
        ),
        agy: fromSummaries(agy.availableModels),
        dsh: fromSummaries(dsh.availableModels),
        pi: groupModelsByProvider(pi.availableModels).flatMap((group) => group.models.map((model) => ({
            value: `${model.provider || 'unknown'}/${model.modelId}`,
            label: model.name ?? model.modelId,
            group: group.label
        }))),
        opencode: fromSummaries(opencode.availableModels),
        grok: fromSummaries(grok.availableModels),
        copilot: fromSummaries(copilot.availableModels),
        kimi: fromSummaries(kimi.availableModels)
    }

    return CREATABLE_AGENT_FLAVORS.map((flavor) => {
        const value = props.models[flavor] ?? ''
        const catalog = catalogs[flavor] ?? []
        const label = `${t('settings.general.peerSpawn.model')}: ${flavor}`
        return (
            <SettingsRow
                key={flavor}
                label={flavor}
                trailing={catalog.length > 0 && editing !== flavor ? (
                    <ModelSelect
                        label={label}
                        value={value}
                        options={catalog}
                        // A flavor with a stock model cannot be cleared: the hub fills it back in.
                        defaultLabel={STOCK_PEER_SPAWN_DEFAULTS.models[flavor] ? null : t('newSession.model.default')}
                        notListed={t('newSession.claudeModel.notListed')}
                        onChange={(model) => props.onChange(flavor, model)}
                    />
                ) : (
                    <input
                        key={value}
                        type="text"
                        aria-label={label}
                        placeholder={t('newSession.model.default')}
                        defaultValue={value}
                        onFocus={() => setEditing(flavor)}
                        onBlur={(event) => {
                            setEditing(null)
                            const model = event.target.value.trim()
                            // Empty string is the clear sentinel for this flavor override.
                            if (model !== value) props.onChange(flavor, model)
                        }}
                        className={`w-52 sm:w-72 ${CONTROL_CLASS}`}
                    />
                )}
            />
        )
    })
}

function ModelSelect(props: {
    label: string
    value: string
    options: Option[]
    defaultLabel: string | null
    notListed: string
    onChange: (value: string) => void
}) {
    // A stored model this machine does not list must stay visible, not fall back to Default.
    const options = !props.value || props.options.some((option) => option.value === props.value)
        ? props.options
        : [{
            value: props.value,
            // `auto` is a mode, not a catalog entry that went missing.
            label: props.value === 'auto' ? props.value : `${props.value} (${props.notListed})`
        }, ...props.options]
    const groups = [...new Set(options.map((option) => option.group))]
    const render = (option: Option) => <option key={option.value} value={option.value}>{option.label}</option>

    return (
        <SelectControl
            aria-label={props.label}
            value={props.value}
            onChange={(event) => props.onChange(event.target.value)}
            containerClassName="w-52 sm:w-72"
            className={CONTROL_CLASS}
        >
            {props.defaultLabel !== null ? <option value="">{props.defaultLabel}</option> : null}
            {groups.map((group) => {
                const grouped = options.filter((option) => option.group === group)
                return group
                    ? <optgroup key={group} label={group}>{grouped.map(render)}</optgroup>
                    : grouped.map(render)
            })}
        </SelectControl>
    )
}
