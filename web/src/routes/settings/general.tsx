import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
    CREATABLE_AGENT_FLAVORS,
    getPermissionModesForFlavor,
    getPermissionModeLabel,
    type AgentFlavor,
    type AiSearchAgentSetting,
    type PermissionMode
} from '@hapi/protocol'
import type { UpdateHubSettingsRequest } from '@hapi/protocol/apiTypes'
import type { PeerSpawnDefaults } from '@hapi/protocol/peerSpawnDefaults'
import { useTranslation, type Locale } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { CompanionPairing } from '@/components/settings/CompanionPairing'
import { AiSearchMachineSetting } from '@/components/settings/AiSearchMachineSetting'
import { AiSearchModelSettings } from '@/components/settings/AiSearchModelSettings'
import { PasskeySettings } from '@/components/settings/PasskeySettings'
import { PeerDefaultModels } from '@/components/settings/PeerDefaultModels'
import { PushNotificationsControl } from '@/components/settings/PushNotificationsControl'
import { SettingsChoiceGroup, SettingsPageContent, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { useFeatures, usePatchFeatures } from '@/hooks/queries/useFeatures'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { queryKeys } from '@/lib/query-keys'

const locales: ReadonlyArray<{ value: Locale; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'zh-CN', label: '简体中文' },
    { value: 'ru', label: 'Русский' },
    { value: 'ja', label: '日本語' },
]

function getNamespace(token: string | null): string | null {
    if (!token) return null
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

function isAiSearchPatch(patch: UpdateHubSettingsRequest): boolean {
    return patch.aiSearchAgent !== undefined
        || patch.aiSearchModels !== undefined
        || patch.aiSearchMachineId !== undefined
}

export default function SettingsGeneralPage() {
    const { t, locale, setLocale } = useTranslation()
    const { api, baseUrl, token } = useAppContext()
    const queryClient = useQueryClient()
    const isOwner = getNamespace(token) === 'default'
    const { features, isLoading: featuresLoading } = useFeatures(api)
    const { setGithubPrAwareness, isPending } = usePatchFeatures(api)
    const awareness = features?.githubPrAwareness
    const envPinned = awareness?.source === 'env'
    const [featureError, setFeatureError] = useState<string | null>(null)

    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getHubSettings()
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 30_000,
        retry: false,
    })

    const aiSearchAgentsQuery = useQuery({
        queryKey: queryKeys.aiSearchAgents,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getAiSearchAgents()
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 15_000,
        retry: false,
    })

    const { machines } = useMachines(api, isOwner)
    const machineLabelsById = useMachineLabels(machines)

    const [aiSearchSave, setAiSearchSave] = useState({ failures: 0, failed: false })
    const hubSettingsMutation = useMutation({
        // Each response is a full snapshot, so PUTs run one at a time in edit order.
        scope: { id: 'hub-settings' },
        mutationFn: async (patch: UpdateHubSettingsRequest) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateHubSettings(patch)
        },
        onMutate: (patch) => {
            if (isAiSearchPatch(patch)) setAiSearchSave((state) => ({ ...state, failed: false }))
        },
        onError: (_error, patch) => {
            if (isAiSearchPatch(patch)) setAiSearchSave((state) => ({ failures: state.failures + 1, failed: true }))
        },
        onSuccess: (data) => {
            queryClient.setQueryData(queryKeys.hubSettings, data)
            void queryClient.invalidateQueries({ queryKey: queryKeys.aiSearchAgents })
        },
    })

    const peerDefaults = hubSettingsQuery.data?.peerSpawnDefaults
    const agentOptions = CREATABLE_AGENT_FLAVORS.map((value) => ({ value, label: value }))
    const aiSearchAgents = aiSearchAgentsQuery.data?.agents ?? []
    const aiSearchAvailableAgents = aiSearchAgents.filter((entry) => entry.available)
    const aiSearchResolvedAgent = aiSearchAgentsQuery.data?.resolvedAgent ?? null
    const configuredAiSearchAgent: AiSearchAgentSetting = hubSettingsQuery.data?.aiSearchAgent ?? 'auto'
    const aiSearchChoiceOptions: Array<{ value: AiSearchAgentSetting; label: string }> = [
        {
            value: 'auto',
            label: configuredAiSearchAgent === 'auto' && aiSearchResolvedAgent
                ? t('settings.general.aiSearch.agent.autoResolved', { agent: aiSearchResolvedAgent })
                : t('settings.general.aiSearch.agent.auto')
        },
        ...aiSearchAvailableAgents.map((entry) => ({ value: entry.agent, label: entry.agent }))
    ]
    // Keep a disconnected pin visible, so it is clear why search is unavailable.
    if (!aiSearchChoiceOptions.some((option) => option.value === configuredAiSearchAgent)) {
        aiSearchChoiceOptions.push({
            value: configuredAiSearchAgent,
            label: t('settings.general.aiSearch.agent.unavailable', { agent: configuredAiSearchAgent })
        })
    }
    const configuredAiSearchMachineId = hubSettingsQuery.data?.aiSearchMachineId ?? null
    const aiSearchColumns: 2 | 3 | 4 = aiSearchChoiceOptions.length >= 4
        ? 4
        : aiSearchChoiceOptions.length === 3
            ? 3
            : 2
    const permissionOptions = getPermissionModesForFlavor(peerDefaults?.agent).map((mode) => ({
        value: mode,
        label: getPermissionModeLabel(mode)
    }))

    function updatePeerSpawnDefaults(patch: PeerSpawnDefaults) {
        if (hubSettingsMutation.isPending) return
        hubSettingsMutation.mutate({ peerSpawnDefaults: patch })
    }

    return (
        <SettingsPageContent description={t('settings.general.description')}>
            <SettingsSection title={t('settings.language.label')}>
                <SettingsChoiceGroup hideLabel label={t('settings.language.label')} value={locale} options={locales} onChange={setLocale} />
            </SettingsSection>
            <SettingsSection title={t('settings.notifications.title')}>
                <PushNotificationsControl />
            </SettingsSection>
            {isOwner ? (
                <SettingsSection title={t('settings.general.githubPrAwareness')}>
                    <SettingsSwitch
                        label={t('settings.general.githubPrAwareness')}
                        description={featureError
                            ?? (envPinned
                                ? t('settings.general.githubPrAwareness.envPinned')
                                : t('settings.general.githubPrAwareness.desc'))}
                        checked={Boolean(awareness?.enabled)}
                        disabled={featuresLoading || !awareness || envPinned || isPending}
                        onChange={(checked) => {
                            void setGithubPrAwareness(checked)
                                .then(() => setFeatureError(null))
                                .catch((error) => {
                                    setFeatureError(error instanceof Error ? error.message : t('dialog.error.default'))
                                })
                        }}
                    />
                </SettingsSection>
            ) : null}
            {isOwner && features?.inputTranslation?.available ? (
                <SettingsSection title={t('settings.general.inputTranslation.title')}>
                    <SettingsSwitch
                        label={t('settings.general.inputTranslation.default')}
                        description={hubSettingsMutation.error instanceof Error && hubSettingsMutation.variables?.translateInputByDefault !== undefined
                            ? hubSettingsMutation.error.message
                            : t('settings.general.inputTranslation.default.desc')}
                        checked={hubSettingsQuery.data?.translateInputByDefault === true}
                        disabled={!hubSettingsQuery.data || hubSettingsMutation.isPending}
                        onChange={(checked) => {
                            if (hubSettingsMutation.isPending) return
                            hubSettingsMutation.mutate({ translateInputByDefault: checked })
                        }}
                    />
                </SettingsSection>
            ) : null}
            {isOwner ? (
                <SettingsSection
                    title={t('settings.general.sessionSummary.title')}
                    description={t('settings.general.sessionSummary.description')}
                >
                    {hubSettingsQuery.data ? (
                        <>
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryContract')}
                                description={t('settings.general.sessionSummaryContract.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryContract}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryContract: checked })
                                }}
                            />
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryInChat')}
                                description={t('settings.general.sessionSummaryInChat.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryInChat}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryInChat: checked })
                                }}
                            />
                        </>
                    ) : null}
                </SettingsSection>
            ) : null}
            {isOwner ? (
                <SettingsSection
                    title={t('settings.general.agentTitlePolicy.title')}
                    description={t('settings.general.agentTitlePolicy.description')}
                >
                    {hubSettingsQuery.data ? (
                        <SettingsChoiceGroup
                            hideLabel
                            label={t('settings.general.agentTitlePolicy.title')}
                            description={t('settings.general.agentTitlePolicy.desc')}
                            value={hubSettingsQuery.data.agentTitlePolicy}
                            options={[
                                {
                                    value: 'allow_rename',
                                    label: t('settings.general.agentTitlePolicy.allow_rename')
                                },
                                {
                                    value: 'name_once',
                                    label: t('settings.general.agentTitlePolicy.name_once')
                                }
                            ]}
                            onChange={(policy) => {
                                if (hubSettingsMutation.isPending) return
                                hubSettingsMutation.mutate({
                                    agentTitlePolicy: policy as 'allow_rename' | 'name_once'
                                })
                            }}
                        />
                    ) : null}
                </SettingsSection>
            ) : null}
            {isOwner ? (
                <div id="ai-search">
                    <SettingsSection
                        title={t('settings.general.aiSearch.title')}
                        description={t('settings.general.aiSearch.description')}
                    >
                        {hubSettingsQuery.data ? (
                            aiSearchAgentsQuery.data
                                && (aiSearchChoiceOptions.length > 1 || configuredAiSearchMachineId) ? (
                                <>
                                    <SettingsChoiceGroup
                                        label={t('settings.general.aiSearch.agent.label')}
                                        description={t('settings.general.aiSearch.agent.desc')}
                                        value={configuredAiSearchAgent}
                                        options={aiSearchChoiceOptions}
                                        columns={aiSearchColumns}
                                        onChange={(value) => {
                                            if (hubSettingsMutation.isPending) return
                                            hubSettingsMutation.mutate({
                                                aiSearchAgent: value
                                            })
                                        }}
                                    />
                                    <AiSearchMachineSetting
                                        configuredAgent={configuredAiSearchAgent}
                                        discovery={aiSearchAgentsQuery.data}
                                        configuredMachineId={configuredAiSearchMachineId}
                                        machineLabelsById={machineLabelsById}
                                        disabled={hubSettingsMutation.isPending}
                                        onChange={(machineId) => {
                                            hubSettingsMutation.mutate({ aiSearchMachineId: machineId })
                                        }}
                                    />
                                    <AiSearchModelSettings
                                        // A failed save remounts the field, so it shows the saved model again.
                                        key={aiSearchSave.failures}
                                        api={api}
                                        configuredAgent={configuredAiSearchAgent}
                                        resolvedAgent={aiSearchResolvedAgent}
                                        agents={aiSearchAgents}
                                        models={hubSettingsQuery.data.aiSearchModels ?? {}}
                                        disabled={hubSettingsMutation.isPending}
                                        onChangeModel={(agent, model) => {
                                            hubSettingsMutation.mutate({
                                                aiSearchModels: { [agent]: model }
                                            })
                                        }}
                                    />
                                    {aiSearchSave.failed ? (
                                        <p role="alert" className="px-3 pb-3 text-xs text-[var(--app-danger)]">
                                            {t('settings.general.aiSearch.saveFailed')}
                                        </p>
                                    ) : null}
                                </>
                            ) : (
                                <div className="px-3 py-3 text-sm text-[var(--app-hint)]">
                                    {aiSearchAgentsQuery.isLoading
                                        ? t('settings.general.aiSearch.model.loading')
                                        : t('settings.general.aiSearch.agent.noneAvailable')}
                                </div>
                            )
                        ) : null}
                    </SettingsSection>
                </div>
            ) : null}
            {isOwner ? (
                <SettingsSection
                    title={t('settings.general.agents.title')}
                    description={t('settings.general.agents.description')}
                >
                    {peerDefaults ? (
                        <>
                            <SettingsChoiceGroup
                                hideLabel
                                label={t('settings.general.peerSpawn.agent')}
                                description={t('settings.general.peerSpawn.agent.desc')}
                                value={peerDefaults.agent}
                                options={agentOptions}
                                columns={5}
                                onChange={(agent) => {
                                    updatePeerSpawnDefaults({ agent: agent as AgentFlavor })
                                }}
                            />
                            <SettingsChoiceGroup
                                hideLabel
                                label={t('settings.general.peerSpawn.permissionMode')}
                                description={t('settings.general.peerSpawn.permissionMode.desc')}
                                value={peerDefaults.permissionMode}
                                options={permissionOptions}
                                columns={4}
                                onChange={(permissionMode) => {
                                    updatePeerSpawnDefaults({ permissionMode: permissionMode as PermissionMode })
                                }}
                            />
                        </>
                    ) : null}
                </SettingsSection>
            ) : null}
            {isOwner && peerDefaults ? (
                <SettingsSection
                    title={t('settings.general.peerSpawn.model')}
                >
                    <PeerDefaultModels
                        api={api}
                        models={peerDefaults.models}
                        // Not gated on isPending: each patch merges one flavor, and a
                        // blur dropped mid-save would silently lose that row's edit.
                        onChange={(flavor, model) => {
                            hubSettingsMutation.mutate({ peerSpawnDefaults: { models: { [flavor]: model } } })
                        }}
                    />
                </SettingsSection>
            ) : null}
            <SettingsSection title={t('settings.passkeys.title')}>
                <div className="px-3 py-3">
                    <PasskeySettings />
                </div>
            </SettingsSection>
            <SettingsSection title={t('settings.companion.title')}>
                <div className="px-3 py-3">
                    <CompanionPairing baseUrl={baseUrl} />
                </div>
            </SettingsSection>
        </SettingsPageContent>
    )
}
